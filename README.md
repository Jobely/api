# Jobly API

Backend de Jobly : **NestJS 11 · PostgreSQL 18 · Kysely · node-pg-migrate**, hébergé sur **Railway** (Docker).
Le schéma SQL (`migrations/`) est la source de vérité : multi-entreprises par **Row-Level Security**, audit, permissions, paie, abonnements.

## Principe de sécurité central
Chaque transaction pose le contexte (`app.current_user`, `app.current_company`, `app.current_membership`) à partir du **jeton signé**, jamais d'un paramètre client (`DbService.withContext`). PostgreSQL filtre alors toutes les lignes par entreprise.
L'API se connecte avec le rôle **`jobly_api`** (sans BYPASSRLS). Ne jamais utiliser l'utilisateur propriétaire (superutilisateur sur Railway) : il ignore la RLS. Il sert uniquement aux migrations.

## Démarrage local
```bash
cp .env.example .env            # puis remplacer les secrets
docker compose up -d db
pnpm install
export $(grep -v '^#' .env | xargs)   # charge les variables dans le shell
pnpm migrate                    # schéma + rôle jobly_api + mot de passe
pnpm start:dev                  # http://localhost:3000/docs (Swagger)
```
Les migrations tournent en **transaction** (le seed des rôles utilise une table temporaire).

## Tests
```bash
docker compose up -d db
createdb / psql : CREATE DATABASE jobly_e2e;
export MIGRATION_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/jobly_e2e \
       JOBLY_API_DB_PASSWORD=test-password-0123456789-abcdef
pnpm build && pnpm migrate && pnpm test   # build : la commande create-admin testée utilise dist/
```
Les tests e2e couvrent : abonnement (accès par date, changements, factures, droits en base), espace admin (accès, étanchéité, formules, régions, prix), permissions, blocage par abonnement, inscription, login, verrouillage, rotation/réutilisation du refresh, logout, validation, isolation entre entreprises.

## Déploiement Railway
1. Pousser ce dépôt sur GitHub (`Jobely/api`).
2. Railway → projet existant (PostgreSQL déjà ajouté) → **New → GitHub Repo → Jobely/api**. Le `Dockerfile` est détecté.
3. Variables du service API (onglet *Variables*) :

| Variable | Valeur |
|---|---|
| `NODE_ENV` | `production` |
| `MIGRATION_DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `JOBLY_API_DB_PASSWORD` | mot de passe aléatoire (24+ car. alphanumériques) : `openssl rand -hex 24` |
| `DATABASE_URL` | `postgresql://jobly_api:${{JOBLY_API_DB_PASSWORD}}@${{Postgres.RAILWAY_PRIVATE_DOMAIN}}:5432/${{Postgres.PGDATABASE}}` |
| `JWT_ACCESS_SECRET` | `openssl rand -base64 48` |
| `SWAGGER_ENABLED` | `false` (`true` seulement le temps d'un test : `/docs` est alors public) |

4. *Settings → Deploy* du service API : **Pre-deploy Command** `npm run migrate:prod`, **Healthcheck Path** `/health` (délai 60 s), redémarrage *On Failure* (5 essais). À régler à la main : Railway **ignore `railway.json` pour les nouveaux services** (et pour tous à partir du 01/01/2027). Sans ces réglages, le déploiement affiche `SUCCESS` alors que les migrations n'ont pas tourné.
   Puis *Settings → Networking → Generate Domain*.
5. Vérifier : `curl https://<domaine>/health` → `{"status":"ok"}`.

**Déploiement automatique** : chaque push sur `main` part en production, migrations comprises, une fois la CI verte (option *Wait for CI*). L'application GitHub de Railway doit garder l'accès à `Jobely/api`.
Déploiement manuel de secours, depuis ce dossier : `railway up -s api -e production` (toujours préciser `-s api`).
PostgreSQL **18** partout : Railway, développement local et CI. Un ancien volume local créé en 17 n'est pas lisible en 18 : exporter ses données avant de le recréer.

`MIGRATION_DATABASE_URL` (propriétaire) est retirée de l'environnement du processus API par le `CMD` du `Dockerfile` ; seul le pré-déploiement l'utilise. Ne pas définir de *Custom Start Command* sur Railway : elle contournerait ce retrait. La variable reste définie sur le service Railway ; l'isolation complète demanderait un service de migration séparé.

## Permissions et abonnement
- `@RequirePermission('employees.create')` protège une route : jeton, abonnement, permission (`iam.can`) et module de la formule. Tout refus de permission est journalisé dans `audit.audit_log` (`access.denied`).
- Le garde vérifie la **possession**, pas la cible : un employé possède `employees.view` pour lui-même seulement. Les services filtrent donc chaque ligne avec `iam.can(membership, permission, employee)`.
- **Fin d'essai ou abonnement inactif** : `DbService.withContext` bloque par défaut toute action de l'entreprise (402 `subscription_restricted`), consultation comprise. Exceptions : connexion, `/me` (champ `subscriptionActive`), déconnexion et gestion de l'abonnement (`/subscription`, permission toujours exigée). Aucune donnée n'est supprimée. L'accès dépend de la date payée, pas d'un statut : voir *Abonnement*.
- Une appartenance ou une entreprise désactivée perd l'accès immédiatement (401 `session_revoked`).
- Codes ajoutés : `permission_denied` (403), `module_not_included` (403), `subscription_restricted` (402).

## Abonnement
- **Source de vérité** : `billing.paid_period`, le registre des périodes payées. `billing.subscription_state()` (`trialing`, `active`, `grace`, `expired`…) et `billing.current_plan()` s'en déduisent par la date : rien ne dépend d'une tâche planifiée.
- **L'API ne peut rien marquer comme payé.** Elle n'écrit aucune table d'abonnement. Seule `billing.settle_invoice(facture, montant, devise)` ouvre une période : montant exact exigé, idempotente. Aucun rôle ne peut encore l'appeler ; le module de paiement le fera.
- **Souscrire** (`start`) : effet immédiat ; les jours d'essai restants s'ajoutent. **Renouveler** (`renewal`) : à la suite de la période en cours, une seule période d'avance.
- **Passage supérieur** (`upgrade`) : immédiat, temps restant déduit au prorata. S'il vaut plus que le nouveau prix, la durée est allongée. **Passage inférieur** (`schedule`) : au renouvellement suivant. Supérieur ou inférieur se juge au prix, à période égale. Mois → année : immédiat ; année → mois : à l'échéance.
- **Échéance** : délai de grâce (7 jours par défaut), puis blocage. Payer pendant la grâce prolonge la période précédente ; payer après le blocage repart du jour du paiement.
- **Résiliation** : accès jusqu'à la date payée, sans grâce ni remboursement ; annulable d'ici là.
- **Région** : celle du pays de l'entreprise, figée au premier règlement. Pays sans région : `region_unavailable`.
- **Factures** : figées à la création ; demande valable 24 h ; numéro consécutif `JBL-AAAA-NNNNNN` attribué au règlement. **TVA à 0 et pas de PDF** tant que les mentions légales ne sont pas confirmées par le comptable.
- Codes (409) : `no_active_subscription`, `subscription_suspended`, `already_renewed`, `already_on_plan`, `plan_unavailable`, `region_unavailable`, `price_unavailable`.

## Archivage
- Aucune suppression. Interdits : archiver sa propre fiche (`cannot_archive_self`), un propriétaire sans l'être soi-même (`owner_protected`), le dernier propriétaire (`last_owner`, garanti par la base).
- Déplacer un collaborateur exige le droit sur le département d'arrivée comme sur celui de départ.
- L'audit d'une modification liste les champs changés, jamais leurs valeurs.
- À définir : l'effet des statuts `on_leave` et `suspended` sur l'accès. L'API ne permet pas encore de les poser.

## Invitations
- Le lien vaut 7 jours et sert une fois ; seul le hachage du jeton est stocké. Il est placé dans le fragment (`INVITATION_URL#token=…`) : l'application le lit et le transmet dans le corps de la requête.
- Une invitation donne **uniquement** le rôle `employee`. La fiche passe `pending` jusqu'à l'acceptation et compte dans la limite.
- `email` : l'administrateur ne voit pas le lien ; l'adresse est vérifiée à l'acceptation. `link` : partage manuel, adresse non vérifiée. Le mode est audité.
- Si l'adresse a déjà un compte Jobely, son mot de passe actuel est exigé et n'est jamais remplacé.
- Échec de Brevo : 502 `email_delivery_failed` et invitation annulée. Plafond : 50 e-mails par entreprise et par 24 h.

| Variable Railway | Rôle |
|---|---|
| `INVITATION_URL` | Page ou lien d'application ouvert par l'invité (https). Absente : 503 `invitation_not_configured` |
| `BREVO_API_KEY`, `EMAIL_SENDER_ADDRESS` | Envoi par e-mail. Absentes : 503 `email_not_configured`, le partage manuel fonctionne |
| `EMAIL_SENDER_NAME` | Facultatif, `Jobely` par défaut |

Brevo : l'expéditeur doit être validé, et le blocage des adresses IP inconnues désactivé (*Security → Authorized IPs*), car l'adresse sortante de Railway peut changer.

## Espace admin (plateforme)
Réservé à l'équipe Jobely, sans lien avec les comptes clients : formules, limites, modules, régions, prix, durée d'essai et délai de grâce y sont des **données**, modifiables sans déploiement.
- **Accès** : mot de passe Argon2id **et** code TOTP à usage unique ; session de 8 h, révocable, vérifiée à chaque requête ; verrouillage de 15 min après 5 échecs. Un jeton client n'ouvre aucune route `/admin`, et inversement.
- **Base** : `DbService.withAdmin` bascule sur `jobly_platform_admin`, qui n'a aucun accès aux données RH et ne peut pas créer d'administrateur. Chaque modification est auditée (événement sans entreprise).
- **Créer un administrateur** : dans le conteneur de l'API (`railway ssh -s api -e production`), lancer `node scripts/create-admin.js <e-mail>`. La commande demande un mot de passe (14 caractères minimum) puis le code affiché par l'application d'authentification ; rien n'est enregistré si le code est faux. `--reset` remplace les accès, `--disable` les coupe.
- **`ADMIN_ENCRYPTION_KEY`** (`openssl rand -base64 32`) chiffre les secrets TOTP. Absente : 503 `admin_not_configured`. Perdue ou changée : refaire `--reset` pour chaque administrateur.

**Régions et prix**
- Une région = une devise et une liste de pays ; un pays appartient à une seule région. Livrée : `uemoa` (XOF, 8 pays). La devise d'une région ne change pas : créer une autre région.
- Un prix dépend de la formule, de la région et de la période (`month`, `year`). Les montants sont des chaînes (`"5000"`, `"19.90"`), contrôlées selon les décimales de la devise. Changer un prix conserve l'ancien, désactivé.
- `defaultRegionId` : région des pays non répertoriés ; `null` = abonnement indisponible dans ces pays.
- Une limite modifiée s'applique immédiatement à tous les abonnés ; la baisser ne supprime personne, seuls les ajouts sont bloqués. `null` = illimité.
- **Aucun prix n'est livré** : les montants sont à saisir dans l'espace admin.

## Endpoints
| Méthode | Route | Rôle |
|---|---|---|
| POST | `/auth/register-company` | Crée entreprise + propriétaire + essai (durée et formule réglées dans l'espace admin) ; renvoie la session |
| POST | `/auth/login` | Connexion (`companyId` si plusieurs entreprises) |
| POST | `/auth/refresh` | Rotation du refresh token |
| POST | `/auth/logout` | Révoque la session |
| GET | `/me` | Profil, entreprise, employé, permissions |
| GET | `/employees` | Collaborateurs du périmètre : `search`, `status`, `limit` (25, max. 100), `cursor` → `{ items, nextCursor }` |
| POST | `/employees` | Crée une fiche sans compte (`employees.create`) ; limite de la formule contrôlée en base |
| GET | `/employees/:id` | Fiche ; hors périmètre : 404 `employee_not_found` (tentative auditée) |
| PATCH | `/employees/:id` | Modifie les champs fournis (`null` efface un champ facultatif) ; le statut n'est pas modifiable ici |
| POST | `/employees/:id/archive` | Archive (`leftOn` facultatif) : accès, sessions, rôles et invitation révoqués, place libérée |
| POST | `/employees/:id/restore` | Réintègre, dans la limite de la formule, avec le seul rôle `employee` |
| POST | `/employees/:id/invitation` | Invite ou renouvelle : `delivery` = `email` (Brevo) ou `link` (lien renvoyé une seule fois) |
| DELETE | `/employees/:id/invitation` | Annule l'invitation en cours |
| POST | `/invitations/preview` | Public : entreprise, prénom, `accountExists` pour un jeton |
| POST | `/invitations/accept` | Public : accepte et ouvre la session |
| GET | `/subscription` | État, formule, date payée, changement prévu, usage, demande en attente (`subscriptions.view`) |
| GET | `/subscription/plans` | Formules publiques et prix de la région ; `prices` vide : sur demande |
| POST | `/subscription/quote` | Devis sans engagement (`planId` + `interval`, ou vide pour le renouvellement) ; `subscriptions.manage` |
| POST | `/subscription/change`, `/subscription/renew` | Crée la facture à payer ou programme le changement → `{ kind, invoice }` |
| POST | `/subscription/cancel`, `/subscription/resume` | Résilie à l'échéance ; annule la résiliation |
| GET | `/subscription/invoices`, `/subscription/invoices/:id` | Demandes en attente et factures réglées |
| POST | `/admin/auth/login`, `/admin/auth/logout` | Connexion admin (`email`, `password`, `code`) |
| GET | `/admin/plans`, `/entitlements`, `/currencies`, `/regions`, `/settings` | Catalogue complet (préfixe `/admin`) |
| POST, PATCH | `/admin/plans`, `/admin/plans/:id` | Crée ou modifie une formule |
| PUT, DELETE | `/admin/plans/:id/entitlements/:key` | Fixe une limite ou un module ; revient à la valeur par défaut |
| PUT, DELETE | `/admin/plans/:id/prices`, `/admin/plans/:id/prices/:priceId` | Fixe ou retire un prix par région et période |
| POST, PATCH | `/admin/regions`, `/admin/regions/:id` | Crée ou modifie une région |
| PATCH | `/admin/settings` | Formule et durée d'essai, délai de grâce, région par défaut |
| GET | `/health` | Santé + base |

Erreurs : `{ statusCode, code, message }`. Le champ `code` est stable (`invalid_credentials`, `rate_limited`, `email_unavailable`, `session_revoked`, `validation_error`…) et se mappe sur `AppFailureType` côté Flutter ; les textes affichés restent dans les fichiers ARB.

```bash
curl -X POST $URL/auth/register-company -H 'content-type: application/json' -d '{
  "legalName":"Atelier Démo SARL","displayName":"Atelier Démo","countryCode":"TG","currency":"XOF",
  "timezone":"Africa/Lome","ownerFirstName":"Amina","ownerLastName":"Koffi",
  "email":"amina@demo.test","password":"Motdepasse-Solide-2026"}'
```

## Décisions et limites connues
- **Ajouts au schéma v0.1** : migration 013 (fonctions `find_session_by_refresh_hash`, `revoke_session_family`, nécessaires au refresh car la RLS de `device_session` exige l'utilisateur) ; migration 014 (rôle `jobly_api`).
- **À faire avant la production** : vérification d'e-mail (le compte est actif dès l'inscription), MFA (TOTP), événements de connexion dans `audit.audit_log`, double refresh simultané (un second appel concurrent est traité comme une réutilisation et révoque la session), sauvegardes Railway et plan de restauration.
- NestJS est fixé en v11 et Kysely en 0.28 (versions CommonJS compatibles Jest) ; TypeScript en 6.x (exigé par le CLI Nest).
- Le port/hôte écoute sur `0.0.0.0`, `trust proxy` activé (proxy Railway).
