// Mise en place automatique du cluster, exécutée par le service « init » à chaque « docker compose up » :
//   1. initialise les Replica Sets   2. ajoute les shards   3. sharde les collections encore vides
// Chaque étape regarde l'état réel avant d'agir : le script peut être relancé sans risque.
// En cas d'échec, mongosh renvoie un code d'erreur et l'application ne démarre pas.

// Noms et ports : les mêmes que dans compose.yml
const CONFIG = { nom: 'rs-config', configsvr: true, membres: ['config1:27019', 'config2:27019', 'config3:27019'] };
const SHARDS = [
  { nom: 'rs-shard1', membres: ['shard1-a:27018', 'shard1-b:27018', 'shard1-c:27018'] },
  { nom: 'rs-shard2', membres: ['shard2-a:27018', 'shard2-b:27018', 'shard2-c:27018'] },
];
const MONGOS = 'mongos:27017';
const BASE = process.env.MONGO_DB || 'saas';

// Clés de sharding. companyId est dans toutes les requêtes sur ces collections (sauf attachments.chunks) et son
// hachage répartit les entreprises, alors que des ObjectId croissants iraient tous sur le même shard.
const CLES = {
  users: { companyId: 'hashed' },
  projects: { companyId: 'hashed' },
  // _id : permet de répartir une grosse entreprise, et chaque modification d'une tâche contient la clé complète.
  tasks: { companyId: 'hashed', _id: 1 },
  // projectId : le journal se lit toujours par projet.
  activities: { companyId: 'hashed', projectId: 1 },
  // Morceaux des fichiers GridFS : ceux d'un même fichier restent sur le même shard.
  'attachments.chunks': { files_id: 'hashed' },
};
// Collections non shardées (companies, attachments.files) : petites, elles restent sur le shard principal de la base.
const SHARD_PRINCIPAL = SHARDS[0].nom;

const DELAI_MAX_S = 120;

// Réessaie jusqu'à obtenir une valeur vraie : les serveurs démarrent et élisent leur Primary à leur rythme.
function attendre(quoi, essayer) {
  const limite = Date.now() + DELAI_MAX_S * 1000;
  let derniere = 'pas encore prêt';
  while (Date.now() < limite) {
    try {
      const resultat = essayer();
      if (resultat) return resultat;
    } catch (err) {
      derniere = err.message;
    }
    sleep(1000);
  }
  throw new Error(`${quoi} : délai de ${DELAI_MAX_S} s dépassé (${derniere})`);
}

const connexions = {};
function admin(hote, options = '') {
  connexions[hote] ||= attendre(`Connexion à ${hote}`, () =>
    connect(`mongodb://${hote}/admin?serverSelectionTimeoutMS=2000${options}`));
  return connexions[hote];
}
const noeud = (hote) => admin(hote, '&directConnection=true');

function commande(base, cmd) {
  const reponse = base.runCommand(cmd);
  if (!reponse.ok) throw Object.assign(new Error(reponse.errmsg), { codeName: reponse.codeName });
  return reponse;
}

function dejaInitialise(hote) {
  try {
    commande(noeud(hote), { replSetGetStatus: 1 });
    return true;
  } catch (err) {
    if (err.codeName === 'NotYetInitialized') return false;
    throw err;
  }
}

function preparerReplicaSet({ nom, configsvr, membres }) {
  // Un seul membre déjà initialisé suffit : un nœud revenu avec un disque vide est resynchronisé
  // par les autres et ne doit surtout pas créer un second Replica Set.
  const initialises = attendre(`État de ${nom}`, () => ({ n: membres.filter(dejaInitialise).length })).n;
  if (initialises === 0) {
    commande(noeud(membres[0]), {
      replSetInitiate: {
        _id: nom,
        ...(configsvr && { configsvr: true }),
        members: membres.map((host, _id) => ({ _id, host })),
      },
    });
    print(`${nom} : initialisé`);
  } else {
    print(`${nom} : déjà initialisé`);
  }

  // Attend un Primary (état 1) et tous les autres membres Secondary (état 2) : les copies sont alors en place.
  const etats = attendre(`Membres de ${nom}`, () => {
    const { members } = commande(noeud(membres[0]), { replSetGetStatus: 1 });
    const pret = members.length === membres.length
      && members.filter((m) => m.state === 1).length === 1
      && members.every((m) => m.state === 1 || m.state === 2);
    return pret && members;
  });
  print(`  ${etats.map((m) => `${m.name.split(':')[0]}=${m.stateStr}`).join('  ')}`);
}

function ajouterShard(mongos, { nom, membres }) {
  const ajoute = attendre(`Ajout de ${nom}`, () => {
    if (commande(mongos, { listShards: 1 }).shards.some((s) => s._id === nom)) return 'déjà dans le cluster';
    commande(mongos, { addShard: `${nom}/${membres.join(',')}` });
    return 'ajouté au cluster';
  });
  print(`${nom} : ${ajoute}`);
}

function preparerBase(mongos) {
  const cfg = mongos.getSiblingDB('config');
  const principal = attendre(`Base ${BASE}`, () => {
    const existante = cfg.databases.findOne({ _id: BASE });
    if (existante) return existante.primary;
    commande(mongos, { enableSharding: BASE, primaryShard: SHARD_PRINCIPAL });
    return SHARD_PRINCIPAL;
  });
  print(`Base ${BASE} : shard principal ${principal}`);

  for (const [collection, cle] of Object.entries(CLES)) {
    const ns = `${BASE}.${collection}`;
    const existante = attendre(`Lecture de ${ns}`, () => ({ doc: cfg.collections.findOne({ _id: ns }) })).doc;
    if (existante && EJSON.stringify(existante.key) !== EJSON.stringify(cle)) {
      throw new Error(`${ns} est déjà shardée avec une autre clé : ${EJSON.stringify(existante.key)}`);
    }
    if (!existante) attendre(`Sharding de ${ns}`, () => commande(mongos, { shardCollection: ns, key: cle }));
    print(`  ${ns} : ${existante ? 'déjà shardée' : 'shardée'} par ${EJSON.stringify(cle)}`);
  }
}

// rs-config d'abord : mongos ne peut pas démarrer sans lui.
for (const replicaSet of [CONFIG, ...SHARDS]) preparerReplicaSet(replicaSet);
const mongos = admin(MONGOS);
for (const shard of SHARDS) ajouterShard(mongos, shard);
preparerBase(mongos);
print('Cluster prêt');
