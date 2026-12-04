// Démonstration de la réplication : état des Replica Sets, puis comparaison des copies nœud par nœud.
// Usage : docker compose exec mongos mongosh --quiet demo-replication.js
// Chaque nœud est lu directement (sans passer par mongos) et calcule l'empreinte MD5 de ses propres données.

const BASE = process.env.MONGO_DB || 'saas';
const COLLECTIONS = ['companies', 'users', 'projects', 'tasks', 'activities', 'attachments.files', 'attachments.chunks'];

const noeud = (hote, base) =>
  connect(`mongodb://${hote}/${base}?directConnection=true&readPreference=secondaryPreferred&serverSelectionTimeoutMS=3000`);

// Composition du cluster telle que mongos la connaît : { 'rs-shard1': ['shard1-a:27018', ...], ... }
const { config, ...shards } = db.adminCommand({ getShardMap: 1 }).map;
const replicaSets = Object.fromEntries([config, ...Object.values(shards)].map((uri) => {
  const [nom, hotes] = uri.split('/');
  return [nom, hotes.split(',').sort()];
}));
const estShard = (nom) => nom in shards;

function lireNoeud(hote) {
  try {
    const n = noeud(hote, BASE);
    const { md5 } = n.runCommand({ dbHash: 1 });
    const docs = COLLECTIONS.map((c) => n.getCollection(c).countDocuments());
    return { md5, docs };
  } catch (err) {
    return { erreur: err.message };
  }
}

print('1. Replica Sets');
for (const [nom, hotes] of Object.entries(replicaSets)) {
  const { members } = connect(`mongodb://${hotes.join(',')}/admin?replicaSet=${nom}&readPreference=primaryPreferred`)
    .adminCommand({ replSetGetStatus: 1 });
  print(`  ${nom.padEnd(10)} ${members.map((m) => `${m.name.split(':')[0]}=${m.stateStr}`).sort().join('  ')}`);
}

print(`\n2. Copies de la base ${BASE}, lues sur chaque nœud`);
print(`  ${'nœud'.padEnd(10)} ${COLLECTIONS.map((c) => c.padStart(c.length + 1)).join(' ')}   empreinte MD5`);
let identiques = true;
for (const [nom, hotes] of Object.entries(replicaSets).filter(([n]) => estShard(n))) {
  const copies = hotes.map((hote) => ({ hote, ...lireNoeud(hote) }));
  for (const { hote, md5, docs, erreur } of copies) {
    const nomCourt = hote.split(':')[0].padEnd(10);
    print(erreur ? `  ${nomCourt} injoignable`
      : `  ${nomCourt} ${docs.map((n, i) => String(n).padStart(COLLECTIONS[i].length + 1)).join(' ')}   ${md5}`);
  }
  const ok = copies.every((c) => c.md5 && c.md5 === copies[0].md5);
  identiques = identiques && ok;
  print(`  => ${nom} : ${ok ? `${copies.length} copies identiques` : 'copies différentes ou nœud injoignable (relancer si une écriture était en cours)'}\n`);
}

print('3. Où se trouvent deux utilisateurs précis ?');
for (const slug of ['acme', 'globex']) {
  const email = `admin@${slug}.test`;
  const presents = Object.entries(replicaSets).filter(([n]) => estShard(n)).flatMap(([, hotes]) => hotes).filter((hote) => {
    try { return noeud(hote, BASE).users.countDocuments({ email }) > 0; } catch { return false; }
  });
  print(`  ${email.padEnd(18)} -> ${presents.map((h) => h.split(':')[0]).join(', ') || 'introuvable'}`);
}
if (!identiques) quit(1);
