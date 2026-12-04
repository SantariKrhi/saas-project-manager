// Test de panne : arrête le Primary d'un Replica Set pendant que l'application est utilisée, puis vérifie
// qu'elle refonctionne seule, qu'aucune écriture confirmée n'est perdue et que le nœud se resynchronise.
// Usage (Node 18+) : node tests/failover.js [kill|stop] [rs-shard1|rs-shard2|rs-config] [http://localhost:3000]
//   kill : arrêt brutal (panne)   stop : arrêt propre (maintenance)
// Prérequis : application démarrée avec le seed de démo. Le nœud arrêté est toujours redémarré à la fin.
const { execFile } = require('node:child_process');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { promisify } = require('node:util');

const [mode = 'kill', replicaSet = 'rs-shard1', BASE = 'http://localhost:3000'] = process.argv.slice(2);
if (!['kill', 'stop'].includes(mode) || !['rs-shard1', 'rs-shard2', 'rs-config'].includes(replicaSet)) {
  console.error('Usage : node tests/failover.js [kill|stop] [rs-shard1|rs-shard2|rs-config] [URL]');
  process.exit(2);
}

const COMPANIES = ['acme', 'globex']; // avec le seed, acme est sur rs-shard1 et globex sur rs-shard2
const SLOW_MS = 1000; // au-delà, une requête est considérée comme ralentie
const OBSERVE_MS = 25000; // durée minimale d'observation après la panne (un arrêt propre dure environ 17 s)
const MAX_OUTAGE_MS = 90000;

let failures = 0;
function check(ok, message) {
  if (!ok) failures++;
  console.log(`  ${ok ? 'ok   ' : 'ECHEC'} ${message}`);
}
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

// --- Docker et MongoDB ---------------------------------------------------------

const exec = promisify(execFile);
const compose = async (...args) =>
  (await exec('docker', ['compose', ...args], { cwd: path.join(__dirname, '..') })).stdout.trim();

// État du Replica Set, lu sur un de ses membres encore joignables.
async function rsStatus() {
  const script = [
    'const uri = Object.values(db.adminCommand({ getShardMap: 1 }).map)',
    `.find((u) => u.startsWith('${replicaSet}/'));`,
    "const [name, hosts] = uri.split('/');",
    "const s = connect('mongodb://' + hosts + '/admin?replicaSet=' + name",
    " + '&readPreference=primaryPreferred&serverSelectionTimeoutMS=3000').adminCommand({ replSetGetStatus: 1 });",
    'const e = s.electionCandidateMetrics;',
    'print(JSON.stringify({ term: Number(s.term), reason: e && e.lastElectionReason,',
    ' electedAt: e && e.lastElectionDate.getTime(),',
    " members: s.members.map((m) => ({ name: m.name.split(':')[0], state: m.stateStr, healthy: m.health === 1 })) }));",
  ].join('');
  const output = await compose('exec', '-T', 'mongos', 'mongosh', '--quiet', '--eval', script);
  return JSON.parse(output.split('\n').pop());
}

// Attend qu'une fonction renvoie une valeur vraie ; null si le délai est dépassé.
async function waitFor(fn, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch { /* nœud ou élection pas encore prêts : on réessaie */ }
    await sleep(500);
  }
  return null;
}

// --- Utilisation de l'application ----------------------------------------------

async function call(token, method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return text ? JSON.parse(text) : null;
}
const login = (slug) =>
  call(null, 'POST', '/api/auth/login', { company: slug, email: `admin@${slug}.test`, password: 'demo1234' });

// Une requête par seconde, sans attendre la réponse de la précédente (comme plusieurs utilisateurs).
function startProbe(label, action) {
  const requests = [];
  const timer = setInterval(async () => {
    const request = { start: performance.now() };
    requests.push(request);
    try {
      await action();
      request.ok = true;
    } catch (err) {
      request.ok = false;
      request.error = err.name === 'TimeoutError' ? 'délai dépassé' : err.message;
    }
    request.end = performance.now();
  }, 1000);
  return { label, requests, stop: () => clearInterval(timer) };
}
const isDisturbed = (r) => !r.ok || r.end - r.start > SLOW_MS;

// Fonctionnement normal : toutes les requêtes lancées il y a 1 à 6 s ont réussi rapidement, et aucune n'est en attente.
function isBackToNormal(probes) {
  const now = performance.now();
  return probes.every(({ requests }) => {
    const recent = requests.filter((r) => r.start > now - 6000 && r.start < now - SLOW_MS);
    const stuck = requests.some((r) => r.end === undefined && r.start < now - SLOW_MS);
    return recent.length >= 3 && !stuck && recent.every((r) => r.end !== undefined && !isDisturbed(r));
  });
}

function report(probes, failureTime, recovered) {
  console.log(`\n  ${'sonde'.padEnd(18)} requêtes  échecs  ralenties  attente max  retour à la normale`);
  for (const { label, requests } of probes) {
    const after = requests.filter((r) => r.end >= failureTime);
    const disturbed = after.filter(isDisturbed);
    const maxWait = Math.max(...after.map((r) => r.end - r.start));
    let back = 'pas de coupure';
    if (disturbed.length) back = recovered ? seconds(Math.max(...disturbed.map((r) => r.end)) - failureTime) : 'non';
    console.log(`  ${label.padEnd(18)} ${String(after.length).padStart(8)}  ${String(after.filter((r) => !r.ok).length).padStart(6)}`
      + `  ${String(disturbed.filter((r) => r.ok).length).padStart(9)}  ${seconds(maxWait).padStart(11)}  ${back}`);
    const errors = [...new Set(after.filter((r) => !r.ok).map((r) => r.error))];
    if (errors.length) console.log(`  ${''.padEnd(18)} erreurs : ${errors.join(', ')}`);
  }
  console.log('');
}

// --- Déroulement ----------------------------------------------------------------

(async () => {
  const before = await rsStatus();
  const victim = before.members.find((m) => m.state === 'PRIMARY')?.name;
  if (!victim || before.members.some((m) => !['PRIMARY', 'SECONDARY'].includes(m.state))) {
    throw new Error(`${replicaSet} n'est pas en état normal : ${JSON.stringify(before.members)}`);
  }

  const companies = [];
  const probes = [];
  let stopping;
  try {
    for (const slug of COMPANIES) {
      const { token } = await login(slug);
      const project = await call(token, 'POST', '/api/projects', { name: 'Test de panne' });
      companies.push({ slug, token, url: `/api/projects/${project._id}`, confirmed: [], attempts: 0 });
    }
    for (const company of companies) {
      const { slug, token, url, confirmed } = company;
      for (const [name, action] of [
        ['connexion', () => login(slug)],
        ['lecture', () => call(token, 'GET', `${url}/board`)],
        ['écriture', async () => {
          const title = `tâche ${++company.attempts}`;
          await call(token, 'POST', `${url}/tasks`, { title });
          confirmed.push(title); // seulement après la réponse positive de l'application
        }],
      ]) {
        probes.push(startProbe(`${slug} ${name}`, action));
        await sleep(150); // décale les sondes entre elles
      }
    }

    console.log(`${mode === 'kill' ? 'Arrêt brutal (kill)' : 'Arrêt propre (stop)'} du Primary de ${replicaSet} : ${victim}`);
    await sleep(5000);
    if (!isBackToNormal(probes)) throw new Error('L\'application ne répond pas normalement avant la panne');

    const clusterClock = Number(await compose('exec', '-T', 'mongos', 'date', '+%s%3N'));
    const failureTime = performance.now();
    const confirmedBefore = companies.map((c) => c.confirmed.length);
    stopping = compose(mode, victim);
    stopping.catch(() => {}); // une erreur éventuelle est relevée plus bas, par « await stopping »

    const recovered = await waitFor(() =>
      performance.now() - failureTime > OBSERVE_MS && isBackToNormal(probes), MAX_OUTAGE_MS);
    await stopping;
    const after = await waitFor(async () => {
      const status = await rsStatus();
      return status.members.some((m) => m.state === 'PRIMARY' && m.name !== victim) && status;
    }, 30000);
    probes.forEach((p) => p.stop());
    await waitFor(() => probes.every((p) => p.requests.every((r) => r.end !== undefined)), 65000);

    report(probes, failureTime, recovered);

    const newPrimary = after?.members.find((m) => m.state === 'PRIMARY').name;
    check(after, after ? `nouveau Primary : ${newPrimary}, élu ${seconds(after.electedAt - clusterClock)} après l'ordre d'arrêt`
      + ` (${after.reason}, mandat ${before.term} -> ${after.term})` : 'aucun nouveau Primary');
    if (after) check(!after.members.find((m) => m.name === victim).healthy, `${victim} est resté arrêté pendant tout le test`);
    check(recovered, recovered ? 'l\'application refonctionne normalement sans intervention' : 'l\'application ne refonctionne pas normalement');

    for (const [i, { slug, token, url, confirmed, attempts }] of companies.entries()) {
      const titles = (await call(token, 'GET', `${url}/tasks`)).map((t) => t.title);
      const stored = new Set(titles);
      const lost = confirmed.filter((title) => !stored.has(title));
      check(!lost.length, `${slug} : ${confirmed.length} écritures confirmées sur ${attempts}`
        + ` (dont ${confirmed.length - confirmedBefore[i]} après l'ordre d'arrêt), ${lost.length} perdue(s)`);
      check(titles.length === stored.size, `${slug} : ${titles.length - stored.size} doublon(s)`);
      const unconfirmed = [...stored].filter((title) => !confirmed.includes(title));
      if (unconfirmed.length) console.log(`        ${slug} : ${unconfirmed.length} écriture(s) enregistrée(s) sans avoir été confirmée(s)`);
    }

    const restartTime = performance.now();
    await compose('start', victim);
    const back = await waitFor(async () => (await rsStatus()).members.every((m) => m.healthy && ['PRIMARY', 'SECONDARY'].includes(m.state)), 90000);
    check(back, back ? `${victim} est revenu dans ${replicaSet} en ${seconds(performance.now() - restartTime)}` : `${victim} n'est pas revenu`);
    // La démonstration de réplication échoue si les copies diffèrent : les écritures faites pendant l'absence sont rattrapées.
    const identical = await waitFor(() => compose('exec', '-T', 'mongos', 'mongosh', '--quiet', 'demo-replication.js'), 30000);
    check(identical, identical ? 'les copies de chaque shard sont identiques (empreintes MD5)' : 'les copies diffèrent');
  } finally {
    probes.forEach((p) => p.stop());
    await stopping?.catch((err) => console.error(`Arrêt de ${victim} : ${err.message}`));
    await compose('start', victim);
    for (const { slug, token, url } of companies) {
      await call(token, 'DELETE', url).catch((err) => console.error(`Nettoyage du projet de test de ${slug} : ${err.message}`));
    }
  }
  console.log(failures ? `\n${failures} échec(s)` : '\nTest réussi');
  process.exitCode = failures ? 1 : 0;
})().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
