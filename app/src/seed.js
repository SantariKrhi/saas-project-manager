const { GridFSBucket, ObjectId } = require('mongodb');
const { DAY_MS: DAY } = require('./lib/constants');
const { hashPassword } = require('./lib/passwords');

const DEMO_PASSWORD = 'demo1234';

// 100 entreprises : avec deux seulement, il y a une chance sur deux qu'elles tombent sur le même shard.
const COMPANIES = [['Acme', 'acme'], ['Globex', 'globex']];
while (COMPANIES.length < 100) {
  const number = String(COMPANIES.length + 1).padStart(3, '0');
  COMPANIES.push([`Entreprise ${number}`, `entreprise-${number}`]);
}

// Identifiants fixes : un seed interrompu peut être relancé (ce qui existe déjà est ignoré), et chaque
// installation a les mêmes données. Ils sont croissants, comme de vrais ObjectId :
// date (4 octets), numéro de l'entreprise (4 octets), compteur dans l'entreprise (4 octets).
const hex8 = (n) => n.toString(16).padStart(8, '0');
function idGenerator(companyIndex) {
  let counter = 0;
  return () => new ObjectId(`6ad00000${hex8(companyIndex)}${hex8(counter++)}`);
}

// Dates relatives à aujourd'hui : le jeu de démo reste « vivant » (retards, échéances à venir, historique).
const today = () => new Date(new Date().toDateString());
const daysAgo = (n) => new Date(today().getTime() - n * DAY + 10 * 3600 * 1000); // 10 h du jour concerné
const dueIn = (n) => {
  const d = new Date(today().getTime() + n * DAY);
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())); // échéance stockée à minuit UTC
};

// [titre, statut, assigné, priorité, créée il y a N jours, terminée il y a N jours, échéance dans N jours, étiquettes, checklist]
const DEMO_TASKS = [
  ['Préparer le cahier des charges', 'done', 'alice', 'high', 40, 35, -36, ['spec']],
  ['Modéliser les collections MongoDB', 'done', 'alice', 'high', 38, 30, -30, ['bdd'],
    [['companies', true], ['users', true], ['projects', true], ['tasks', true]]],
  ['Mettre en place Docker Compose', 'done', 'bob', 'medium', 33, 26, null, ['infra']],
  ['API d’authentification JWT', 'done', 'bob', 'high', 28, 19, -18, ['back']],
  ['Tests d’isolation multi-entreprise', 'done', 'alice', 'high', 18, 9, -10, ['tests']],
  ['Corriger l’affichage mobile', 'done', 'chloe', 'medium', 12, 4, -5, ['front']],
  ['Développer la page de login', 'review', 'bob', 'medium', 20, null, -2, ['front', 'urgent']],
  ['Relire le code', 'review', 'alice', 'low', 10, null, 5, []],
  ['Board Kanban en drag & drop', 'doing', 'chloe', 'high', 14, null, 3, ['front'],
    [['Colonnes', true], ['Cartes', true], ['Glisser-déposer', false], ['Calcul des positions', false]]],
  ['Écrire la documentation', 'todo', 'bob', 'medium', 6, null, 10, ['doc']],
  ['Automatiser les sauvegardes de la base', 'todo', 'chloe', 'high', 3, null, 20, ['infra']],
  ['Optimiser les requêtes du tableau de bord', 'todo', null, 'low', 2, null, null, ['bdd']],
];
const SITE_TASKS = [
  ['Maquette de la page d’accueil', 'terminé', 'chloe', 'medium', 30, 22, -21, ['design']],
  ['Rédiger les textes', 'en cours', 'bob', 'low', 15, null, -1, ['contenu']],
  ['Intégration responsive', 'à faire', 'chloe', 'high', 5, null, 12, ['front']],
  ['Mise en ligne', 'à faire', null, 'medium', 1, null, null, []],
];

// Construit tous les documents d'une entreprise, sans accès à la base.
function buildCompany([name, slug], index, passwordHash) {
  const newId = idGenerator(index);
  const companyId = newId();
  const company = { _id: companyId, name, slug, createdAt: daysAgo(45) };

  const user = (first, last, email, role) => ({ _id: newId(), companyId, email: `${email}@${slug}.test`, passwordHash,
    firstName: first, lastName: last, role, createdAt: daysAgo(45) });
  const people = {
    alice: user('Alice', name, 'admin', 'admin'),
    bob: user('Bob', name, 'bob', 'member'),
    chloe: user('Chloé', 'Martin', 'chloe', 'member'),
  };
  const users = Object.values(people);
  const memberIds = users.map((u) => u._id);

  const templates = [
    { name: 'Site vitrine', description: 'Refonte du site de présentation',
      columns: ['à faire', 'en cours', 'terminé'], tasks: SITE_TASKS, createdAt: daysAgo(31) },
    { name: `Projet démo ${name}`, description: 'Outil de gestion de projet : développement de la V1',
      columns: ['todo', 'doing', 'review', 'done'], tasks: DEMO_TASKS, createdAt: daysAgo(41) },
  ];

  const projects = [];
  const tasks = [];
  const activities = [];
  for (const { tasks: taskList, ...template } of templates) {
    const project = { _id: newId(), companyId, memberIds, ...template };
    projects.push(project);
    const log = (userId, type, data, at) =>
      activities.push({ _id: newId(), companyId, projectId: project._id, userId, type, data, at });

    const positions = {};
    for (const [title, status, who, priority, created, completed, due, labels, items = []] of taskList) {
      positions[status] = (positions[status] || 0) + 1024;
      const task = {
        _id: newId(), companyId, projectId: project._id, title, description: '', status, position: positions[status],
        assigneeId: who ? people[who]._id : null, priority, dueDate: due == null ? null : dueIn(due), labels,
        comments: [], checklist: items.map(([text, done]) => ({ _id: newId(), text, done })), attachments: [],
        completedAt: completed == null ? null : daysAgo(completed), createdAt: daysAgo(created), updatedAt: daysAgo(completed ?? created),
      };
      tasks.push(task);
      log(people.alice._id, 'task.created', { taskId: task._id, title, status: project.columns[0] }, task.createdAt);
      if (completed != null) {
        log(task.assigneeId || people.alice._id, 'task.moved',
          { taskId: task._id, title, from: project.columns[project.columns.length - 2], to: status }, task.completedAt);
      }
    }
  }

  const login = tasks.find((t) => t.title === 'Développer la page de login');
  login.description = 'Formulaire de connexion, gestion des erreurs et lien « nouvelle entreprise ».';
  login.comments = [
    { userId: people.bob._id, text: 'Je regarde la validation côté client.', at: daysAgo(3) },
    { userId: people.alice._id, text: 'Pense aux messages d’erreur génériques (pas d’indice sur l’email).', at: daysAgo(2) },
  ];
  for (const c of login.comments) {
    activities.push({ _id: newId(), companyId, projectId: login.projectId, userId: c.userId, type: 'comment.added',
      data: { taskId: login._id, title: login.title }, at: c.at });
  }

  // Une pièce jointe par entreprise : les morceaux GridFS sont eux aussi répartis entre les shards.
  const specs = tasks.find((t) => t.title === 'Préparer le cahier des charges');
  const content = Buffer.from(`Cahier des charges du projet « Projet démo ${name} »\n`);
  const attachment = { _id: newId(), name: 'cahier-des-charges.txt', size: content.length, contentType: 'text/plain',
    uploadedBy: people.alice._id, at: daysAgo(39) };
  specs.attachments.push(attachment);
  activities.push({ _id: newId(), companyId, projectId: specs.projectId, userId: attachment.uploadedBy, type: 'attachment.added',
    data: { taskId: specs._id, title: specs.title, name: attachment.name }, at: attachment.at });
  const file = { _id: attachment._id, name: attachment.name, content, metadata: { companyId, projectId: specs.projectId,
    taskId: specs._id, contentType: attachment.contentType, uploadedBy: attachment.uploadedBy } };

  return { company, users, projects, tasks, activities, file };
}

// Insère les documents absents. Erreur 11000 : le document a déjà été inséré avant une interruption.
async function insertMissing(collection, docs) {
  try {
    await collection.insertMany(docs, { ordered: false });
  } catch (err) {
    const errors = [].concat(err.writeErrors || []);
    if (!errors.length || errors.some((e) => e.code !== 11000)) throw err;
  }
}

// GridFS écrit les morceaux puis la fiche du fichier : sans fiche, l'envoi a été interrompu et on le recommence.
async function uploadMissing(db, { _id, name, content, metadata }) {
  if (await db.collection('attachments.files').findOne({ _id })) return;
  await db.collection('attachments.chunks').deleteMany({ files_id: _id });
  const bucket = new GridFSBucket(db, { bucketName: 'attachments' });
  await new Promise((resolve, reject) => {
    bucket.openUploadStreamWithId(_id, name, { metadata }).once('finish', resolve).once('error', reject).end(content);
  });
}

// Jeu de données de démo. Les entreprises sont insérées EN DERNIER : dès qu'il en existe une, tout le reste est
// en place. Une interruption avant cette étape laisse la collection vide, et le seed reprend au démarrage suivant.
async function seed(db) {
  if ((await db.collection('companies').countDocuments()) > 0) return;

  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const data = COMPANIES.map((company, index) => buildCompany(company, index, passwordHash));

  for (const name of ['users', 'projects', 'tasks', 'activities']) {
    await insertMissing(db.collection(name), data.flatMap((d) => d[name]));
  }
  for (const { file } of data) await uploadMissing(db, file);
  await insertMissing(db.collection('companies'), data.map((d) => d.company));
  console.log(`Seed de démo inséré : ${data.length} entreprises (mot de passe : ${DEMO_PASSWORD})`);
}

module.exports = { seed };
