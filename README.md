# SaaS Project Manager

Ce dépôt contient les deux parties du TD, chacune sur sa branche.

| Partie du TD | Branche |
|---|---|
| Partie I, application sur un serveur MongoDB seul | [`main`](https://github.com/SantariKrhi/saas-project-manager/tree/main) |
| Partie II, même application sur un cluster MongoDB répliqué et shardé | [`partie-2`](https://github.com/SantariKrhi/saas-project-manager/tree/partie-2) |

Outil de gestion de projet multi-entreprises (type Trello / ClickUp) basé sur MongoDB.

Projet réalisé en binôme par Louka Carpentier et Elias Aïssou--Douspis - module R5.10 Nouveau paradigme de base de données.

- Entreprises, utilisateurs (admin / membre), projets, tâches, avec isolation stricte entre entreprises
- Kanban en glisser-déposer, colonnes personnalisables, priorité, échéance, étiquettes, commentaires
- Checklist dans les tâches, pièces jointes (stockées dans MongoDB via GridFS)
- Calendrier des échéances, vue « Mes tâches », journal d'activité (purgé par index TTL)
- Tableau de bord statistique (pipeline d'agrégation MongoDB), recherche plein texte en français (raccourci « / »)
- Thème clair / sombre, interface adaptée au mobile

Depuis la partie II du TD, l'application tourne sur un cluster MongoDB répliqué et shardé, pour la haute disponibilité et la montée en charge. Ses fonctionnalités n'ont pas changé.

## Architecture

```
navigateur -> app -> mongos -+-> rs-config : config1, config2, config3 (métadonnées du cluster)
                             +-> rs-shard1 : shard1-a, shard1-b, shard1-c
                             +-> rs-shard2 : shard2-a, shard2-b, shard2-c
```

- 3 serveurs de configuration et 2 shards, chacun en Replica Set de 3 nœuds (1 Primary, 2 Secondary, élection automatique).
- `mongos` est le seul point d'entrée du cluster. Sur la machine, seul le port de l'application (3000) est publié.
- Clé de sharding principale, `companyId` haché. Le choix et sa justification sont dans la spécification technique de la partie II.

## Lancement

Prérequis : Docker et Docker Compose uniquement.

```bash
docker compose up -d --build
```

- Interface web : http://localhost:3000
- API : http://localhost:3000/api (santé : `/api/health`)

Le premier démarrage prend environ une minute, sans aucune commande manuelle. Le conteneur `init` initialise les Replica Sets, ajoute les shards au cluster et sharde les collections, puis s'arrête. L'application démarre ensuite et insère les données de démo. Pour suivre la mise en place : `docker compose logs init`.

Le cluster compte 11 conteneurs et utilise environ 1 Go de mémoire. Remise à zéro : `docker compose down -v`.

## Comptes de démo

Mot de passe commun : `demo1234`. Le jeu de démo compte 100 entreprises, pour que la répartition entre les shards soit visible.

| Entreprise (slug) | Admin | Membres | Shard |
|---|---|---|---|
| `acme` | admin@acme.test | bob@acme.test, chloe@acme.test | rs-shard1 |
| `globex` | admin@globex.test | bob@globex.test, chloe@globex.test | rs-shard2 |
| `entreprise-003` à `entreprise-100` | admin@entreprise-003.test, etc. | bob@..., chloe@... | l'un ou l'autre |

Exemple d'appel à l'API :

```bash
curl -X POST localhost:3000/api/auth/login -H "Content-Type: application/json" -d '{"company":"acme","email":"admin@acme.test","password":"demo1234"}'
```

Le token renvoyé s'utilise dans l'en-tête `Authorization: Bearer <token>` (routes regroupées par ressource dans `app/src/routes/`).

## Démonstrations

Avec l'application démarrée :

```bash
# Réplication : état des Replica Sets, puis les 3 copies de chaque shard (nombre de documents et empreinte MD5)
docker compose exec mongos mongosh --quiet demo-replication.js

# Sharding : documents et entreprises par shard, shards interrogés par les requêtes de l'application
docker compose exec mongos mongosh --quiet demo-sharding.js

# Panne : arrêt du Primary de rs-shard1 pendant que l'application est utilisée (Node 18+ sur la machine)
node tests/failover.js kill rs-shard1
```

`tests/failover.js` accepte `kill` (panne) ou `stop` (maintenance), puis `rs-shard1`, `rs-shard2` ou `rs-config`. Il mesure l'élection du nouveau Primary et l'effet sur l'application, vérifie qu'aucune écriture confirmée n'est perdue, puis redémarre le nœud et contrôle que les copies sont identiques. Il dure environ une minute.

## Configuration

Les valeurs par défaut fonctionnent sans rien faire. Pour les changer, copier `.env.example` en `.env`.

| Variable | Rôle | Défaut |
|---|---|---|
| `MONGO_URI` | URI de connexion MongoDB, ici le routeur `mongos` du cluster | `mongodb://mongos:27017/saas?w=majority` |
| `MONGO_DB` | Nom de la base, utilisé aussi pour configurer le sharding | `saas` |
| `JWT_SECRET` | Secret de signature des tokens | `dev-secret-change-me` |
| `ACTIVITY_TTL_DAYS` | Conservation du journal d'activité (index TTL) | `90` |
| `APP_PORT` | Port exposé sur la machine | `3000` |

Fichiers du déploiement :

- `compose.yml` : serveurs de configuration, shards, `mongos`, `init` et application, avec leurs réseaux et volumes
- `app/Dockerfile` : image de l'application
- `.env.example` : variables de configuration
- `mongo/init-cluster.js` : mise en place automatique du cluster, exécutée par `init`
- `mongo/demo-replication.js`, `mongo/demo-sharding.js` : scripts de démonstration

## Tests

Avec l'application démarrée (Node 18+ sur la machine, facultatif) :

```bash
node tests/smoke.js
```

Tests de l'API : isolation entre entreprises, droits, Kanban, cascades, checklist, pièces jointes, recherche. Le test de panne est décrit plus haut.

## Documentation

Les documents sont en PDF dans `docs/partie-1/` et `docs/partie-2/`. Les fichiers Word du même nom en sont les sources modifiables.

Partie I

- [Spécification fonctionnelle](docs/partie-1/spec-fonctionnelle.pdf) : rôles, besoins, fonctionnalités (obligatoires et additionnelles), règles de gestion, écrans, exigences non fonctionnelles
- [Spécification technique](docs/partie-1/spec-technique.pdf) : architecture, structures JSON, index, isolation, API, préparation à la réplication et au sharding, fonctionnalités avancées MongoDB

Partie II

- [Spécification technique, partie II](docs/partie-2/spec-technique-partie2.pdf) : architecture des serveurs, flux réseau, réplication, choix des clés de sharding, mise en place automatique, comportement en cas de panne
- [Analyse des résultats, partie II](docs/partie-2/analyse-resultats-partie2.pdf) : observations des tests de réplication, de sharding et de panne
