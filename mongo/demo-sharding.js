// Démonstration du sharding : répartition des données, puis shards interrogés par les requêtes de l'application.
// Usage : docker compose exec mongos mongosh --quiet demo-sharding.js

const s = db.getSiblingDB(process.env.MONGO_DB || 'saas');
const config = db.getSiblingDB('config');
const shards = db.adminCommand({ listShards: 1 }).shards.map((x) => x._id).sort();
const COLLECTIONS = ['users', 'projects', 'tasks', 'activities', 'attachments.chunks', 'companies', 'attachments.files'];

// Shards réellement interrogés par une requête, d'après son plan d'exécution
const vises = (curseur) => curseur.explain().queryPlanner.winningPlan.shards.map((x) => x.shardName).sort();

// Nombre réel de documents par shard, obtenu en parcourant la collection (sans les restes d'un déplacement entre
// shards). Les statistiques internes ($collStats, getShardDistribution) sont fausses après un arrêt brutal.
const compter = (collection) => Object.fromEntries(
  collection.find().explain('executionStats').executionStats.executionStages.shards.map((x) => [x.shardName, x.nReturned]));

print('1. Documents par shard');
print(`  ${'collection'.padEnd(20)} ${shards.map((x) => x.padStart(10)).join(' ')}   clé de sharding`);
for (const nom of COLLECTIONS) {
  const parShard = compter(s.getCollection(nom));
  const { key } = config.collections.findOne({ _id: `${s.getName()}.${nom}` }) || {};
  print(`  ${nom.padEnd(20)} ${shards.map((x) => String(parShard[x] || 0).padStart(10)).join(' ')}   ${key ? EJSON.stringify(key) : 'non shardée'}`);
}

print('\n2. Entreprises par shard (emplacement de leurs tâches)');
const entreprises = {};
for (const { _id } of s.companies.find({}, { _id: 1 }).toArray()) {
  const ou = vises(s.tasks.find({ companyId: _id })).join(' + ');
  entreprises[ou] = (entreprises[ou] || 0) + 1;
}
for (const [ou, n] of Object.entries(entreprises).sort()) print(`  ${ou.padEnd(20)} ${n}`);

print('\n3. Shards interrogés par les requêtes de l\'application');
for (const slug of ['acme', 'globex']) {
  const entreprise = s.companies.findOne({ slug });
  if (!entreprise) { print(`  ${slug} : entreprise introuvable`); continue; }
  const companyId = entreprise._id;
  const tache = s.tasks.findOne({ companyId, assigneeId: { $ne: null } });
  const { projectId, assigneeId, _id } = tache;
  print(`  ${slug}`);
  for (const [nom, curseur] of [
    ['connexion', s.users.find({ companyId, email: `admin@${slug}.test` })],
    ['Kanban d\'un projet', s.tasks.find({ companyId, projectId }).sort({ position: 1 })],
    ['une tâche', s.tasks.find({ companyId, _id })],
    ['tâches d\'une personne', s.tasks.find({ companyId, assigneeId })],
    ['journal d\'un projet', s.activities.find({ companyId, projectId }).sort({ at: -1 })],
  ]) print(`    ${nom.padEnd(24)} -> ${vises(curseur).join(', ')}`);
}
print('  Comparaison, sans companyId (l\'application ne le fait jamais)');
print(`    ${'tâches urgentes'.padEnd(24)} -> ${vises(s.tasks.find({ priority: 'high' })).join(', ')}`);
