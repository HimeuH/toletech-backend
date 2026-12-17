# TOLETECH — Backend API

API de la marketplace TOLETECH : elle met en relation des agriculteurs avec des espaces de stockage et des transporteurs au Sénégal.
Node.js · Express 5 · MongoDB (Mongoose 8) · JWT · CommonJS.

Le front Angular est dans un dépôt séparé (`tooltech-front`). Ce guide couvre l'installation des **deux** projets en local.

---

## 1. Prérequis

| Outil | Version |
|---|---|
| Node.js | 22 (le front l'exige ; le backend tourne aussi en 18 dans son image Docker) |
| npm | celui fourni avec Node |
| Docker Desktop | pour MongoDB en local |
| Git | — |

## 2. Base de données locale

On ne développe **jamais** sur la base de production (Atlas). Lancez MongoDB en local avec Docker :

```bash
docker run -d --name toletech-mongo -p 27017:27017 mongo:8
```

Les fois suivantes : `docker start toletech-mongo`.

## 3. Backend

```bash
git clone https://github.com/HimeuH/toletech-backend.git
cd toletech-backend
npm install
cp config/config.env.example config/config.env
```

Dans `config/config.env`, renseignez au minimum :

| Variable | Valeur en local |
|---|---|
| `MONGO_URI` | `mongodb://localhost:27017/toletech` |
| `NODE_ENV` | `DEVELOPMENT` |
| `JWT_SECRET` | une longue chaîne aléatoire : `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |
| `FRONTEND_URL` | `http://localhost:4200` |
| `OTP_CHANNEL` / `NOTIFY_CHANNEL` | `sms` |
| `SMS_PROVIDER` | **laisser vide** : les SMS (dont les codes OTP) s'affichent alors dans la console du serveur au lieu d'être envoyés |

Les autres variables (Cloudinary, Wave, Orange Money, SMTP, VAPID) ne sont nécessaires que pour travailler sur la fonctionnalité concernée. Demandez les clés de test au chef de projet. **Ne commitez jamais `config/config.env`** (il est dans `.gitignore`).

### Données de démo

```bash
npm run seeder
```

Le script **efface toutes les collections** puis crée un jeu de données complet. Il refuse de s'exécuter si `MONGO_URI` ne pointe pas vers une base locale (`localhost`, `127.0.0.1` ou le service docker `mongo`).

Il crée :
- 16 utilisateurs couvrant les 6 rôles, déjà vérifiés (pas d'OTP à saisir)
- 6 espaces de stockage (silos, hangars, chambres froides)
- 9 réservations à différents statuts, 4 factures, 3 portefeuilles
- 2 transporteurs avec leurs tarifs, la liste des 20 types de produits, les commissions (stockage 10 %, transport 15 %)

### Lancer l'API

```bash
npm run dev        # http://localhost:3000/api/v1
```

### Lancer les tests

Les tests d'intégration et de sécurité (Jest + Supertest) s'exécutent uniquement sur une base MongoDB **locale** dédiée (`toletech_test`, par défaut `mongodb://127.0.0.1:27017/toletech_test`). Le lanceur refuse de démarrer si `TEST_MONGO_URI` pointe vers Atlas ou une base distante.

1. Assurez-vous que MongoDB local tourne (`docker start toletech-mongo`).
2. Lancez toute la suite :

```bash
npm test
```

Pour exécuter uniquement la suite de sécurité (injection NoSQL, brute force OTP, rate limiting, authentification, JWT, refresh tokens, RBAC/BOLA-IDOR, webhook Wave, Helmet/CORS) :

```bash
npx jest tests/security
```

*(Optionnel : surchargez l'URI locale avec `TEST_MONGO_URI=mongodb://127.0.0.1:27017/toletech_test npm test`.)*

## 4. Front

```bash
git clone https://github.com/HimeuH/tooltech-front.git
cd tooltech-front
npm install
npm start          # http://localhost:4200
```

Le front appelle `http://localhost:3000/api/v1` en développement (`src/environments/environment.ts`) : aucune configuration n'est nécessaire.

## 5. Comptes de démo

Connexion par e-mail ou téléphone.

| Rôle | E-mail | Mot de passe |
|---|---|---|
| ADMIN | `admin@toletech.com` | `Admin123!` |
| AGENT | `cheikh.ba@agent.toletech.com` | `Password123!` |
| PROPRIETAIRE | `awa.ndiaye@example.com` | `Password123!` |
| TRANSFORMATEUR | `fatou.seck@example.com` | `Password123!` |
| TRANSPORTEUR | `pape.ndiaye@transporteur.com` | `Password123!` |
| AGRICULTEUR | `moussa.diop@example.com` | `Password123!` |

La liste complète s'affiche à la fin de `npm run seeder`. Pour tester une inscription, le code OTP apparaît dans la console du backend (`[SMS] To: … | Message: …`).

**Vérification de l'installation :** connectez-vous avec chaque rôle, puis faites une réservation avec le compte agriculteur.

## 6. Règles de travail

- **Une branche par tâche**, créée depuis `mvp` : `feat/…`, `fix/…`, `chore/…`.
- **Pull request obligatoire**, avec au moins une revue avant le merge.
- **Jamais de push direct sur `mvp`** : un merge sur `mvp` déploie en production (backend et front).
- **Build vert avant revue** : `ng build` côté front ; le serveur doit démarrer sans erreur côté backend.
- **Argent** : montants entiers en XOF, commissions en points de base, jamais de calcul à virgule.
- **Nouvelle variable d'environnement** : ajoutez-la à `config/config.env.example`, aux secrets GitHub et à `.github/workflows/deploy-do.yml`, sinon elle disparaît au déploiement suivant.
- **Front** : composants Angular standalone avec signals ; réutilisez le kit `shared/ui` avant de créer un composant.
- **Sécurité** : jamais de secret, de mot de passe ou de donnée personnelle dans le code ou les commits. Ce dépôt est **public**.

## 7. Repères dans le code

| Dossier | Contenu |
|---|---|
| `routes/` → `controllers/` → `models/` | une route par ressource, la logique dans le contrôleur |
| `middlewares/` | authentification JWT et rôles (`auth.js`), erreurs, validation |
| `utils/` | paiement (`payment.js`, `providers/`), notifications, tâches planifiées (`payoutJob.js`, `transportExpiryJob.js`) |
| `scripts/` | scripts de production (création des comptes staff, purge des démos) : **ne pas lancer sans le chef de projet** |
| `rbac.json` | permissions par rôle |
| `openapi.json` | documentation de l'API |
