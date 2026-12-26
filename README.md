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
**Sans installer Node** (essais de l'application mobile), base et API ensemble :
```bash
cp .env.example .env            # la première fois, puis le remplir (ci-dessous)
docker compose --profile app up --build -d  # http://localhost:3000/docs
docker compose --profile app logs -f api    # journaux ; arrêt : docker compose --profile app stop
```
Émulateur Android : l'API est vue à `http://10.0.2.2:3000`. Autre appareil : renseigner `PUBLIC_API_URL`.
Après toute modification de `.env`, relancer la première commande `up`.

### Remplir `.env`
Une ligne par valeur : `NOM=valeur`, sans espace autour de `=`, sans guillemets, sans commentaire en fin de ligne. Ce fichier n'est jamais commité ni envoyé.

| Variable | En local | Où la trouver |
|---|---|---|
| `JOBLY_API_DB_PASSWORD` | **obligatoire** | `openssl rand -hex 24` ; la recopier dans `DATABASE_URL` si l'API tourne sans Docker |
| `JWT_ACCESS_SECRET` | **obligatoire** | `openssl rand -hex 48` |
| `PAYMENT_PROVIDER` | `test` ou `fedapay` | `test` : page factice ; `fedapay` : bac à sable FedaPay |
| `FEDAPAY_SECRET_KEY` | avec `fedapay` | Compte sur `sandbox.fedapay.com`, menu **API**, clé **secrète** `sk_sandbox…` (jamais la clé publique `pk_…`) |
| `FEDAPAY_WEBHOOK_SECRET` | vide | Production : tableau de bord FedaPay, *Webhooks* |
| `CONTACT_EMAIL` | conseillé | Adresse affichée dans « Contacter l'équipe Jobely » |
| `WEB_APP_URL` | `http://localhost:3001` | Site des responsables : retour après un paiement. En https en production |
| `PUBLIC_API_URL` | avec `test` | `http://10.0.2.2:3000` (émulateur Android) |
| `PAYROLL_ENCRYPTION_KEY` | avec la paie | `openssl rand -base64 32` : chiffre les salaires. **À conserver aussi hors du serveur** : perdue ou changée, les montants enregistrés sont illisibles. Absente : 503 `payroll_not_configured` |
| `ACCOUNT_ENCRYPTION_KEY` | avec la double authentification | `openssl rand -base64 32` : chiffre les secrets de la double authentification. **À conserver aussi hors du serveur** : perdue ou changée, aucun compte protégé ne peut plus se connecter avant d'être réinitialisé. Absente : 503 `mfa_not_configured` |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_AI_TOKEN` | avec Jobe | Compte Cloudflare gratuit, *Workers AI → Use REST API* : identifiant du compte et jeton limité à Workers AI. Absents : 503 `assistant_not_configured` |
| `ADMIN_ENCRYPTION_KEY` | facultatif | `openssl rand -base64 32` : active l'espace admin |
| `BREVO_API_KEY`, `EMAIL_SENDER_ADDRESS` | facultatif | Compte Brevo : invitations par e-mail (sinon, lien à partager) et rappels d'abonnement |
| `INVITATION_URL` | conseillé | `http://<adresse Wi-Fi de l'ordinateur>:3000/invitation/` (adresse : `ipconfig getifaddr en0`) : s'ouvre sur tout appareil du même Wi-Fi. Elle change avec le réseau : la corriger, relancer `up`, puis inviter de nouveau |

Les migrations tournent en **transaction** (le seed des rôles utilise une table temporaire).

## Tests
```bash
docker compose up -d db
createdb / psql : CREATE DATABASE jobly_e2e;
export MIGRATION_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/jobly_e2e \
       JOBLY_API_DB_PASSWORD=test-password-0123456789-abcdef
pnpm build && pnpm migrate && pnpm test   # build : la commande create-admin testée utilise dist/
```
Les tests e2e couvrent : FedaPay (faux serveur local : création, signature, statuts, devises, pannes ; aucun appel réel), paiement (page, webhook signé, rejeu, montant inexact, double paiement, droits), abonnement (accès par date, changements, factures, droits en base), espace admin (accès, étanchéité, formules, régions, prix, rôles, journal, entreprises, tableau de bord), permissions, blocage par abonnement, page d'invitation et mot de passe provisoire, inscription, login, verrouillage, renouvellement de session (réponse perdue, appels simultanés, jeton copié, fermeture au même instant), logout, validation, isolation entre entreprises.

**Toutes les routes** (`test/routes.e2e-spec.ts`) : la liste vient de l'application elle-même, une nouvelle route est donc contrôlée sans rien ajouter. Le test échoue si elle répond sans jeton, à un simple employé, ou (route de paie, de responsabilités, d'abonnement) à un RH.
L'ouvrir est une décision : l'écrire dans `PUBLIC` ou `EMPLOYEE`. Une route qui prend un identifiant doit aussi avoir son attaque dans `attacksOn` : le propriétaire d'une autre entreprise essaie, la base ne doit pas bouger, puis la même demande doit aboutir chez qui en a le droit.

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

## Sauvegardes
Chaque nuit, une copie complète de la base est **chiffrée puis envoyée hors de Railway** (dossier `backup/`). Prête et essayée en local ; l'activation en production reste à faire (étapes ci-dessous).
- **Deux clés** (outil `age`) : le service ne possède que la clé publique, il ne peut pas relire ses propres copies. La clé secrète reste hors ligne, chez vous. **Perdue, toutes les copies sont inutilisables.**
- **Contenu** : toute la base et les rôles, sans mot de passe de rôle. Rien n'est écrit en clair sur le disque du service.
- **Conservation** : `quotidien/` 30 jours, `mensuel/` 6 mois (première copie réussie du mois). L'effacement est fait par le stockage, pas par le service, dont la clé d'accès ne doit pas pouvoir effacer.
- **Alertes** à `ALERT_EMAIL` : le service signale son échec et l'étape ; l'API signale l'absence de copie depuis 26 heures (`src/backups`), une fois par jour.
- **Rôle `jobly_backup`** (migration 043) : lit toutes les entreprises, donc contourne la RLS, et n'écrit que `platform.record_backup`. L'API ne peut pas le prendre.
- **Perte possible** : jusqu'à 24 h de saisies. Le retour à un instant précis de Railway la réduira à quelques minutes ; à activer avant le premier vrai client.

**Clés de chiffrement** : `PAYROLL_ENCRYPTION_KEY`, `ACCOUNT_ENCRYPTION_KEY` et `ADMIN_ENCRYPTION_KEY` ne sont pas dans la base. Les garder en deux endroits sûrs, séparés des copies : sans elles, salaires et comptes protégés sont illisibles après une restauration.

### Activer en production
1. Créer la paire de clés sur votre ordinateur, sans jamais l'envoyer : `docker build -t jobely-backup -f backup/Dockerfile . && (umask 077; docker run --rm jobely-backup age-keygen > ~/jobely-sauvegarde.key)`. La clé publique `age1…` s'affiche ; garder le fichier en deux endroits sûrs, hors de Railway et du dépôt.
2. Stockage compatible S3, région européenne, bucket **privé** : règles d'effacement par préfixe (`quotidien/` 30 jours, `mensuel/` 183 jours), verrou d'objet de 30 jours si proposé, et une clé d'accès limitée à ce bucket, **écriture et liste, sans effacement**.
3. Service `api` : `BACKUP_DB_PASSWORD` (`openssl rand -hex 24`) et `ALERT_EMAIL`. Le pré-déploiement pose le mot de passe du rôle.
4. Nouveau service Railway `backup` sur ce dépôt : `RAILWAY_DOCKERFILE_PATH=backup/Dockerfile`, tâche planifiée `0 2 * * *` (UTC), sans domaine, avec les variables `BACKUP_DATABASE_URL` (rôle `jobly_backup`, adresse privée), `BACKUP_PUBLIC_KEY`, `S3_ENDPOINT` (sans `/` final), `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `BREVO_API_KEY`, `EMAIL_SENDER_ADDRESS`, `ALERT_EMAIL`.
5. Lancer une première copie, puis **la restaurer** dans une base vide séparée. Recommencer chaque trimestre et noter la durée.

### Restaurer
Toujours dans une base **vide** : `restore.sh` refuse les autres. La production n'est jamais touchée avant la bascule.
```bash
docker run --rm -v ~/jobely-sauvegarde.key:/cle:ro -v ~/Downloads:/copies:ro -e BACKUP_KEY_FILE=/cle \
  -e RESTORE_DATABASE_URL='postgresql://postgres:…@hôte:port/base' jobely-backup restore.sh /copies/<copie>.sql.gz.age
```
1. Arrêter l'API si la base actuelle est abîmée, pour ne plus rien enregistrer.
2. Restaurer. La copie est lue en entier avant d'écrire, puis écrite en une transaction : tout ou rien. Avec les variables `S3_*` d'une clé de lecture, `restore.sh dernier` la télécharge.
3. Appliquer les migrations et reposer les mots de passe : `npm run migrate:prod` avec `MIGRATION_DATABASE_URL` vers la nouvelle base.
4. **Contrôler** : `node scripts/check-restore.js` (`RESTORE_DATABASE_URL` et les trois clés de la production). Version, rôles, isolation, et lecture de toutes les rémunérations, doubles authentifications et comptes de l'équipe avec vos clés. Un seul ✗ : ne pas ouvrir.
5. Démarrer l'API sur cette base avec **`AUTOMATIC_TASKS=off`** : aucun rappel ni notification ne part. Se connecter et vérifier.
6. Reprendre ce qui manque depuis la copie (`check-restore.js` donne l'heure exacte) :
   - **Paiements** : comparer avec le tableau de bord FedaPay. Paiement commencé avant la copie : l'application le fait relire. Paiement inconnu de la base : aucun outil ne le reprend encore ; le rembourser chez FedaPay et refaire l'abonnement avec le client.
   - **Comptes et entreprises supprimés depuis la copie** : ils sont revenus. Chercher « Compte supprimé » et « Entreprise supprimée » dans les journaux de l'API depuis l'heure de la copie (identifiants seulement), puis recommencer ces suppressions avant d'ouvrir.
   - **Départs et droits retirés** : prévenir chaque entreprise, elles doivent les refaire. Le journal de cette période est perdu.
   - **Clôtures, paies validées, versements** : à vérifier par chaque entreprise.
7. Basculer `DATABASE_URL` et `MIGRATION_DATABASE_URL`, retirer `AUTOMATIC_TASKS`. Un rappel d'abonnement déjà envoyé peut repartir une fois.

Toutes les sessions, codes et notifications en attente sont annulés par la restauration : chacun se reconnecte.
**Essai automatique** : `backup/test.sh` (aussi dans la CI) sauvegarde, provoque les pannes prévues, restaure et contrôle. Mesuré le 25/12/2026 sur un ordinateur : 455 Mo restaurés en 6 s. En production, compter surtout le téléchargement et les vérifications.

## Permissions et abonnement
- `@RequirePermission('employees.create')` protège une route : jeton, abonnement, permission (`iam.can`) et module de la formule. Tout refus de permission est journalisé dans `audit.audit_log` (`access.denied`).
- Le garde vérifie la **possession**, pas la cible : un employé possède `employees.view` pour lui-même seulement. Les services filtrent donc chaque ligne avec `iam.can(membership, permission, employee)`.
- **Fin d'essai ou abonnement inactif** : `DbService.withContext` bloque par défaut toute action de l'entreprise (402 `subscription_restricted`), consultation comprise. Exceptions : connexion, `/me` (champ `subscriptionActive`), déconnexion et gestion de l'abonnement (`/subscription`, permission toujours exigée). Aucune donnée n'est supprimée. L'accès dépend de la date payée, pas d'un statut : voir *Abonnement*.
- Une appartenance ou une entreprise désactivée perd l'accès immédiatement (401 `session_revoked`).
- Codes ajoutés : `permission_denied` (403), `module_not_included` (403), `subscription_restricted` (402).

## Abonnement
- **Source de vérité** : `billing.paid_period`, le registre des périodes payées. `billing.subscription_state()` (`trialing`, `active`, `grace`, `expired`…) et `billing.current_plan()` s'en déduisent par la date : aucun droit ne dépend d'une tâche planifiée.
- **L'API ne peut rien marquer comme payé.** Elle n'écrit aucune table d'abonnement. Seule `billing.settle_invoice(facture, montant, devise)` ouvre une période : montant exact exigé, idempotente. Aucun rôle ne peut l'appeler directement ; elle ne passe que par `billing.record_payment` (voir Paiement).
- **Souscrire** (`start`) : effet immédiat ; les jours d'essai restants s'ajoutent. **Renouveler** (`renewal`) : à la suite de la période en cours, une seule période d'avance.
- **Passage supérieur** (`upgrade`) : immédiat, temps restant déduit au prorata. S'il vaut plus que le nouveau prix, la durée est allongée. **Passage inférieur** (`schedule`) : au renouvellement suivant. Supérieur ou inférieur se juge au prix, à période égale. Mois → année : immédiat ; année → mois : à l'échéance.
- **Échéance** : délai de grâce (7 jours par défaut), puis blocage. Payer pendant la grâce prolonge la période précédente ; payer après le blocage repart du jour du paiement.
- **Résiliation** : accès jusqu'à la date payée, sans grâce ni remboursement ; annulable d'ici là.
- **Région** : celle du pays de l'entreprise, figée au premier règlement. Pays sans région : `region_unavailable`.
- **Factures** : figées à la création ; demande valable 24 h ; numéro consécutif `JBL-AAAA-NNNNNN` attribué au règlement. **Pas de TVA** pour le moment (décision du 24/12/2026) ; pas de PDF tant que les mentions légales ne sont pas confirmées par le comptable.
- Codes (409) : `no_active_subscription`, `subscription_suspended`, `already_renewed`, `already_on_plan`, `plan_unavailable`, `region_unavailable`, `price_unavailable`.

### Rappels d'abonnement
E-mails envoyés par `src/reminders` à chaque membre actif ayant `subscriptions.manage` :

| Rappel | Quand |
|---|---|
| Échéance (`renewal`) | 7 jours avant, 3 jours avant et la veille |
| Fin d'essai (`trial`) | 3 jours avant et la veille ; rappelé de nouveau si l'essai est prolongé |
| Retard de paiement (`grace`) | au début du délai de grâce et la veille du blocage |

- Rien si la période suivante est déjà payée, si la résiliation est demandée ou si l'entreprise est suspendue.
- **Une seule règle** : `billing.renewal_days_left()` compte les jours calendaires dans le fuseau de l'entreprise. Les e-mails et le champ `renewalDue` de `GET /subscription` (bandeau « Renouveler » de l'application) s'en servent tous les deux.
- **Tâche interne à l'API**, toutes les 15 minutes, envois entre 8 h et 20 h heure de l'entreprise. Aucun service Railway à ajouter, mais l'API doit rester allumée (ne pas activer la mise en veille *Serverless*).
- **Sans doublon** : `billing.reminder` réserve chaque envoi (personne, échéance ou essai, palier) avant l'appel à Brevo, même avec plusieurs instances. Échec : nouvel essai après 30 minutes, 5 au plus. Un palier manqué est rattrapé avant le suivant. Seul cas de doublon possible : l'API s'arrête entre l'accord de Brevo et son enregistrement.
- **Droits** : le rôle `jobly_scheduler` (`DbService.withScheduler`, réservé à `src/reminders` et au crédit des congés) n'exécute que trois fonctions et ne lit aucune table. Les requêtes des utilisateurs ne peuvent pas les appeler.
- L'e-mail ne contient ni lien ni montant : une messagerie n'ouvre pas l'application, et le prix du jour s'affiche sur le bouton.
- `BREVO_API_KEY` ou `EMAIL_SENDER_ADDRESS` absente : rappels désactivés, signalé au démarrage dans les journaux.

## Archivage
- Aucune suppression. Interdits : archiver sa propre fiche (`cannot_archive_self`), un propriétaire sans l'être soi-même (`owner_protected`), le dernier propriétaire (`last_owner`, garanti par la base).
- Déplacer un collaborateur exige le droit sur le département d'arrivée comme sur celui de départ.
- L'audit d'une modification liste les champs changés, jamais leurs valeurs.
- À définir : l'effet des statuts `on_leave` et `suspended` sur l'accès. L'API ne permet pas encore de les poser.

## Invitations
- **Page web** servie par l'API (`/invitation/`, fichiers de `src/invitations/page`), aux couleurs de la charte : l'invité lit la politique, accepte, reçoit son accès, puis ouvre ou installe l'application. Un lien `jobely://` ne s'ouvre pas depuis une messagerie : l'API refuse de démarrer avec une telle `INVITATION_URL`.
- Le lien vaut 7 jours ; seul le hachage du jeton est stocké. Il est placé dans le fragment (`INVITATION_URL#token=…`) : il n'apparaît dans aucun journal, la page le transmet dans le corps de la requête.
- **Mot de passe provisoire** (nouveau compte) : aléatoire, propre à chaque personne, valable 7 jours, affiché une seule fois sur la page, stocké haché. Il n'est **jamais** envoyé par e-mail ni montré à l'administrateur, et n'est jamais commun à plusieurs personnes.
- **Changement imposé par le serveur** : tant qu'il n'est pas remplacé, toute route répond 403 `password_change_required`, sauf `GET /me` (`passwordChangeRequired: true`), `/auth/change-password`, `/auth/logout` et `/auth/refresh`.
- **Perdu ou expiré** : rouvrir le lien donne un nouveau mot de passe provisoire et ferme les sessions ouvertes, tant que la personne n'a pas choisi le sien. Lien expiré : l'entreprise l'invite de nouveau, à la même adresse. Après le choix, le lien ne sert plus à rien.
- Un compte encore provisoire ne peut pas rejoindre une autre entreprise (403 `password_change_required`) : celle qui l'a créé peut encore renouveler son accès.
- Une invitation donne **uniquement** le rôle `employee`. La fiche passe `pending` jusqu'à l'acceptation et compte dans la limite.
- `email` : l'administrateur ne voit pas le lien ; l'adresse est vérifiée à l'acceptation. `link` : partage manuel, adresse non vérifiée. Le mode est audité.
- Si l'adresse a déjà un compte Jobely, son mot de passe actuel est exigé et n'est jamais remplacé.
- Échec de Brevo : 502 `email_delivery_failed` et invitation annulée. Plafond : 50 e-mails par entreprise et par 24 h.

| Variable Railway | Rôle |
|---|---|
| `INVITATION_URL` | `https://<domaine>/invitation/`. Absente : 503 `invitation_not_configured` |
| `APP_STORE_URL`, `PLAY_STORE_URL` | Fiches des magasins. Absentes : la page dit que l'application n'est pas encore publiée. Android ouvre l'application si elle est installée, sinon Google Play ; iOS ne permet pas de le savoir, la page propose les deux boutons |
| `BREVO_API_KEY`, `EMAIL_SENDER_ADDRESS` | Envoi par e-mail. Absentes : 503 `email_not_configured`, le partage manuel fonctionne |
| `EMAIL_SENDER_NAME` | Facultatif, `Jobely` par défaut |

Brevo : l'expéditeur doit être validé, et le blocage des adresses IP inconnues désactivé (*Security → Authorized IPs*), car l'adresse sortante de Railway peut changer.

## Mot de passe oublié
Trois étapes : `POST /auth/password-reset` (adresse → code à 6 chiffres par e-mail), `…/verify` (code → jeton à usage unique), `…/complete` (jeton + nouveau mot de passe).
- **Rien ne révèle qui a un compte** : mêmes réponses, mêmes limites et mêmes essais pour une adresse inconnue ; l'e-mail part après la réponse. Une panne d'envoi est donc journalisée (sans adresse ni code), pas signalée ; seul un envoi non configuré répond 503 `email_not_configured`.
- **Limites, tenues par la base** (`platform.password_reset`, migration 037) : code valable 15 minutes, 5 essais, seul le dernier compte ; 5 demandes par heure et 10 par jour et par adresse (429 `rate_limited`) ; jeton valable 15 minutes. Adresse, code et jeton sont gardés hachés ; tout est effacé après un jour. L'API n'a accès à la table que par quatre fonctions.
- **Au changement** : toutes les sessions sont fermées dans toutes les entreprises, le compte est déverrouillé, l'adresse est marquée vérifiée, un e-mail prévient la personne, et chaque entreprise en garde la trace (`account.credentials_reset`).
- Un mot de passe provisoire, même expiré, peut être remplacé ainsi, mais pas conservé. Codes : `code_invalid`, `code_expired` (400).
- Changer `JWT_ACCESS_SECRET` annule les codes en cours (il sert de clé de hachage).

## Vérification de l'adresse e-mail
- **Principe** : le compte est actif dès l'inscription. L'application propose ensuite de confirmer l'adresse par un code à 6 chiffres (« Plus tard » possible), puis le rappelle sur l'accueil. `GET /me` donne `user.emailVerified`.
- **Seul blocage** : sans adresse vérifiée, inviter **par e-mail** répond 403 `email_not_verified`, pour que Jobely n'écrive pas à des tiers au nom de n'importe qui. Partager le lien, payer et tout le reste restent ouverts.
- **Déjà vérifiés** : invité par e-mail, ou mot de passe oublié réinitialisé par code. Les autres comptes existants voient le rappel.
- **Corriger ou changer d'adresse** : `POST /me/email/code` avec `email` (mot de passe confirmé depuis moins de 10 minutes, sinon 403 `password_confirmation_required`). L'ancienne adresse reste celle du compte tant que le code n'est pas saisi ; ensuite la connexion suit, la fiche aussi si elle portait la même adresse, et les codes de mot de passe envoyés à l'ancienne sont annulés. Demander un code pour l'adresse actuelle déjà vérifiée répond 409 `email_already_verified` ; pour celle d'un autre compte, 409 `email_unavailable`.
- **Ancienne adresse prévenue** (migration 039) : seulement si elle était vérifiée, sinon elle peut être celle d'un inconnu. L'e-mail ne cite pas la nouvelle adresse et donne le contact de Jobely (`CONTACT_EMAIL`). S'il ne part pas, l'échec est journalisé et le changement reste fait. Les sessions ouvertes sont conservées : le mot de passe n'a pas changé et vient d'être confirmé.
- **Limites, tenues par la base** (migration 038) : code valable 15 minutes, 5 essais ; 5 envois par heure et 10 par jour, par personne et par adresse visée. Un envoi refusé par le prestataire ne compte pas (502 `email_send_failed`).

## Double authentification
Facultative au départ : après le mot de passe, un code affiché par une application d'authentification (TOTP, 6 chiffres) est demandé **à chaque nouvelle connexion**, jamais au renouvellement d'une session. Ni SMS ni code par e-mail comme second facteur.
- **Activer** : `POST /me/mfa/setup` (mot de passe confirmé) donne la clé et l'adresse `otpauth://`, `…/confirm` vérifie un premier code dans l'heure. Les autres sessions sont fermées et **10 codes de secours** à usage unique sont montrés une seule fois ; la base n'en garde que l'empreinte. Désactiver ou renouveler ces codes : mot de passe **et** code.
- **Connexion sans état** : `POST /auth/login` répond `mfa_required`, puis `company_selection_required` (plusieurs entreprises) ; l'application renvoie la même demande complétée de `code`, puis de `companyId`. Aucun jeton n'existe avant la dernière étape. Le code est consommé à l'ouverture de la session ; il ne sert pas deux fois. Codes et mots de passe refusés partagent le même verrouillage (5 échecs).
- **Aucun contournement** : ni « mot de passe oublié » ni le changement d'adresse ne la retirent ; une session ouverte sans code est refusée si le compte est protégé ; accepter une invitation avec un compte protégé exige aussi le code (403 `mfa_code_required`). Clé `ACCOUNT_ENCRYPTION_KEY` absente ou changée : refus (503), jamais de passage libre.
- **Règle de l'entreprise** (`GET`, `PUT /security`, propriétaire seulement) : `off` (conseillée), `sensitive` (propriétaire, paie, finance) ou `all`. Chacun est prévenu et a **7 jours** ; ensuite 403 `mfa_setup_required` partout, sauf sur son propre compte. Le propriétaire doit d'abord protéger le sien (409 `mfa_enable_first`).
- **Téléphone et codes perdus** : le propriétaire réinitialise un collaborateur (`POST /security/employees/:id/mfa-reset`), pas les RH. Personne rattachée à plusieurs entreprises, ou propriétaire lui-même : **l'équipe Jobely vérifie l'identité**, puis `POST /admin/accounts/mfa-reset` (motif obligatoire). La personne est prévenue par e-mail, et chaque entreprise en garde la trace.
- Pour la paie, seul le mot de passe est redemandé (décision du 25/12/2026).
- Tout est écrit par `src/auth/mfa.service.ts` et les fonctions de la migration 040. `withContext` applique ces règles par défaut ; `allowWithoutMfa` (dans `OWN_ACCOUNT`) est réservé au compte de la personne.

## Renouvellement de session
Chaque `POST /auth/refresh` donne un nouveau jeton et ferme la session précédente. La règle est dans `platform.consume_refresh` (migration 042). Un jeton déjà renouvelé n'est encore accepté que dans deux cas :
- **Réponse perdue** (réseau coupé, application fermée trop tôt) : la session qu'il avait donnée n'a jamais servi (`first_used_at`). Elle est fermée et remplacée, sans limite de délai avant l'expiration normale du jeton.
- **Appels simultanés** : renouvelé depuis moins de 30 secondes. Les deux sessions vivent jusqu'au prochain renouvellement, qui ferme l'autre.

Dans tout autre cas, le jeton a été copié : 401 `refresh_reuse_detected` et toutes les sessions de l'appareil sont fermées. **Limite connue** : une copie utilisée dans les 30 secondes n'est découverte qu'au renouvellement suivant.
Une session fermée volontairement ne revit pas : renouvellement et fermetures prennent le même verrou sur le compte (`lockAccount`, `closeOtherSessions` dans `src/auth/close-sessions.ts`). Toute nouvelle fermeture de sessions doit le prendre d'abord.

## Appareils, connexions et journal
- **Mes appareils** (`GET /me/devices`) : appareils connectés et 30 dernières tentatives (réussies, mot de passe ou code refusé). Déconnecter un appareil, ou tous les autres, a un effet immédiat.
- **Alerte** dans l'application à chaque nouvelle connexion, sauf la toute première. Elle ne peut pas être coupée.
- **Connexions gardées 12 mois** dans `platform.login_event` (migration 041), à part de l'audit : heure, modèle d'appareil, adresse IP. Chacun ne voit que les siennes ; son entreprise n'y a pas accès. Durée à confirmer par le juriste. L'effacement se fait avec celui des notifications.
- **Journal** (`GET /audit`, droit `audit.view` sur toute l'entreprise) : qui, quoi, quand, pour qui. Le détail enregistré n'est jamais renvoyé, donc aucun montant. Rubriques : `access`, `roles`, `payroll`, `hours`, `leave`, `team`, `subscription`. Une nouvelle action s'ajoute aussi aux libellés de l'application (`audit_labels.dart`) ; sinon elle s'affiche « Autre opération ».

## Textes de départ et langue
- L'application envoie `Accept-Language` (`en` ou `fr` ; absent ou autre : français). Les noms fournis par Jobely suivent cette langue : types d'absence, activité « Général », formules « Basique » et « Sur mesure » (factures comprises), motif « Départ » écrit au départ d'un collaborateur.
- Un nom saisi ou modifié par une entreprise s'affiche **tel quel**, dans toutes les langues. Le code de l'élément et son nom de départ intact décident (`app.shown_text`, migration 045).
- La base garde toujours le français : la traduction se fait à la lecture (`shownName`, `src/common/lang.ts`), jamais à l'enregistrement. Un nouveau texte de départ s'ajoute à `app.default_text`, avec un code et ses deux langues.
- Deux éléments proposés ne portent jamais le même nom affiché, quelle que soit la langue : créer « Sick leave » à côté de « Maladie » est refusé (409 `leave_type_name_taken` ou `work_category_name_taken`). Redonner à un élément son nom de départ en anglais lui rend son nom de départ.
- Limite : une annulation dont le motif saisi est exactement « Départ » s'affiche « Departure » en anglais, car rien ne la distingue d'une annulation automatique.
- Les e-mails restent en français.

## Heures
Plan validé en 3 lots : 1. déclarer (fait) ; 2. valider et nommer les chefs d'équipe (fait) ; 3. clôturer le mois (fait).
- **Saisie** : jour, début, fin, pause, après coup. Heures locales du fuseau de l'établissement, sinon de l'entreprise. Une fin avant le début est celle du lendemain ; la déclaration reste rattachée au jour de début. Durée calculée par le serveur, changements d'heure compris.
- **Limites** : 16 h par déclaration, 31 jours en arrière (une correction peut garder un jour plus ancien), sans limite pour les RH et le propriétaire **saisissant pour un autre** (droit `attendance.close_period` sur ce collaborateur), jamais dans le futur, jamais deux déclarations sur la même plage (409 `time_entry_overlap`, garanti par la base même en cas d'envois simultanés).
- **Catégories de travail** (`categoryIds`, migration 044) : une au moins et trois au plus, choisies dans la liste de l'entreprise, pour déclarer comme pour corriger (une déclaration antérieure aux catégories s'annule sans en choisir) ; `comment` ajoute une note facultative. Le propriétaire et les RH les gèrent (droit `projects.manage` sur toute l'entreprise). Chaque entreprise démarre avec « Général ». Une catégorie se renomme ou se désactive, elle ne se supprime pas : les heures déjà déclarées gardent l'ancien nom. La dernière proposée ne se désactive pas (409 `last_work_category`). Inconnue ou désactivée : 400, règle `categoryNotOffered` ; une correction peut garder celle que la déclaration portait déjà. `activity` (texte libre) reste accepté, mais l'application ne le propose plus.
- **Corriger** : libre tant que les heures ne sont pas confirmées (409 `time_entry_not_editable` ensuite). `version` est la version affichée ; dépassée : 409 `time_entry_changed`. Répondre à une contestation ou à une demande de correction exige `reason`.
- **Annuler** : la déclaration passe à 0 h avec un motif et libère sa plage. Rien n'est supprimé.
- **Pour un autre** (`employeeId`) : exige `attendance.review` sur ce collaborateur (chef d'équipe, RH, propriétaire, ou responsabilité créée par l'entreprise) et `reason` ; nom et motif restent visibles, l'opération est auditée. Fiche archivée : refus, la réintégrer d'abord.
- **Mois clôturé** : ni ajout, ni modification, ni déplacement (409 `period_closed`).
- **Garanti par la base** (migration 024) : l'API ajoute une version (`worktime.time_entry_version`) ; un déclencheur en déduit durée, plage, état et journal. `jobly_api` ne peut ni supprimer une déclaration, ni réécrire une durée, ni écrire dans les périodes.
- Non couvert, à cadrer avec la paie : heures supplémentaires, plannings.

### Contrôle
- **Qui** : chefs d'équipe de ses groupes, RH, propriétaire et toute responsabilité qui donne ce droit. Personne ne contrôle ses propres heures ni ne confirme celles qu'il a saisies pour un autre (403 `self_review_forbidden`), **sauf le propriétaire** ; l'audit garde alors `time_entry.self_confirm`.
- **Confirmer** retient la durée (`validated_minutes`). **Demander une correction** signale une erreur : le collaborateur corrige. **Contester** exprime un désaccord : il corrige ou **maintient** ses heures, qui reviennent au contrôle. Le motif est obligatoire partout sauf pour confirmer.
- **Rouvrir** des heures confirmées = demander une correction ou contester ; la durée retenue est effacée jusqu'à la confirmation suivante.
- `own`, `editable`, `canConfirm` et `canContest` sont calculés par le serveur : l'application n'affiche que les actions possibles.
- **Garanti par la base** (migration 025) : transitions, interdiction de l'auto-contrôle, auteur et date de confirmation.
- Les heures renvoyées apparaissent dans « À traiter » sur l'accueil et dans les notifications.

### Clôture mensuelle
- **Clôturer** : propriétaire ou RH, avec un droit sur **toute l'entreprise** (un RH limité à un département est refusé). Seulement un mois terminé, à l'heure de l'entreprise (409 `period_not_ended`), et tout le mois ou rien : une seule déclaration non confirmée suffit à refuser (409 `period_has_pending`), même ramenée à 0 h.
- **Effet** : déclarations à l'état `closed`, plus aucun ajout ni changement (409 `period_closed`). L'auteur et la date de confirmation sont conservés.
- **Rouvrir** : propriétaire seulement, motif obligatoire. Les heures redeviennent confirmées ; pour en corriger une, il faut encore la renvoyer. Motif et auteur restent sur le mois (`worktime.time_period_event`), sur chaque déclaration et dans l'audit.
- Le récapitulatif montre aussi les collaborateurs **sans aucune heure** ; cela n'empêche pas de clôturer.
- **Garanti par la base** (migration 026) : `worktime.close_month` et `worktime.reopen_month` sont les seuls chemins. Une clôture attend les saisies en cours, et inversement (`worktime.lock_hours`, à prendre avant de verrouiller une déclaration).
- À prévoir avec la paie : interdire la réouverture d'un mois déjà payé.

### Groupes et chefs d'équipe
- Un **groupe** (`org.team`) réunit une ou plusieurs personnes et a zéro, un ou plusieurs **chefs d'équipe** ayant un compte. Une personne peut être dans plusieurs groupes ; le premier chef qui valide suffit. `organization.manage` (propriétaire, administrateur, RH).
- `team_leader` ne vaut que sur des groupes (`iam.employee_role`, portée groupe). Un chef peut faire partie de son groupe, mais ne contrôle jamais ses propres heures. Groupe sans chef : les RH et le propriétaire valident.
- Refus : `leader_without_account`, `group_name_taken`, se nommer chef sans avoir déjà le droit de contrôler. Fermer un groupe arrête aussitôt les droits donnés dessus, sans toucher à ce qui est validé. Archiver une personne la retire de ses groupes et de ses responsabilités ; la réintégrer ne les lui rend pas.
- La migration 046 a converti chaque responsable direct en groupe « Équipe de Prénom Nom » ; `org.reporting_line` ne garde que l'historique.

### Analyses
`GET /analytics?from=AAAA-MM&to=AAAA-MM` (12 mois au plus ; `groupId`, `categoryId` facultatifs) additionne heures et absences par mois, personne, groupe, activité, jour de la semaine et type d'absence (`src/analytics`). Pour comparer deux périodes, l'appeler deux fois.
- **Qui** : `attendance.review` pour les heures, `leave.review` pour les absences, vérifiés **personne par personne** : ce sont des sommes de ce que le lecteur peut déjà ouvrir. Une partie sans droit (ou hors formule) vaut `null`, jamais zéro. Un chef d'équipe n'y trouve que ses groupes (`wholeCompany` faux).
- **Comptées** : heures validées (confirmées ou clôturées) ; `pendingMinutes` donne celles à confirmer. Les annulées n'apparaissent pas.
- **Plusieurs activités** : la déclaration compte en entier dans chacune ; leur somme peut donc dépasser le total. L'application ne demande pas la part de chacune, l'API n'en invente pas.
- **Groupes** : composition **actuelle**, aussi pour les mois passés ; une personne membre de deux groupes compte dans chacun. Un groupe dont un membre est hors de portée n'est pas proposé : son total serait faux.
- **Absences** : jours accordés, mois par mois, jusqu'au départ, comme à la clôture ; nom d'un type confidentiel masqué sans `leave.adjust_balance`.
- **Export** (`GET /analytics/export`, CSV, une ligne par personne et par mois) : `reports.export`, donc propriétaire, RH et finance, si la formule inclut `module.reports` (Business et plus). Il ne donne pas le droit de lire : la finance, sans droit sur les heures ni les absences, est refusée. Journalisé (`reports.exported`).
- Ni note ni classement : personnes et groupes par ordre alphabétique.

## Congés et absences
Plan validé en 3 lots : 1. types, jours fériés, soldes (fait) ; 2. demander, déclarer, valider (fait) ; 3. fin d'année, départs, récapitulatif du mois (fait).

**Principe : Jobely propose et avertit, l'entreprise décide.** Ce qui pourrait être une interdiction est un réglage par type d'absence.

- **Point de départ** créé avec chaque entreprise (`absence.seed_company`), entièrement modifiable : congé payé, permission, maladie, événement familial, congé sans solde, maternité, paternité. Un type se désactive, il ne se supprime pas.
- **Réglages d'un type** : payé ou non, accord demandé ou **simple déclaration** (maladie : déclaration, sans justificatif), déduit d'un solde, solde insuffisant (`warn` par défaut, ou `block`), jours acquis par mois, déclaration dans le passé (`maxDaysBack` : 0 = à partir du jour même, `null` = sans limite), type masqué au chef d'équipe.
- **Jours décomptés** : lundi à samedi par défaut. **Jours fériés** : saisis par l'entreprise, aucune liste préremplie.
- **Solde** = somme de mouvements jamais modifiés (`absence.leave_ledger_entry`). Solde de départ et corrections : RH ou propriétaire, motif obligatoire visible par l'intéressé, audit. Nul ne corrige le sien, sauf le propriétaire (tracé). Un solde négatif est permis.
- **Crédit mensuel** (`absence.credit_leave`, toutes les heures, rôle `jobly_scheduler`) : à la fin du mois, à l'heure de l'entreprise, une seule fois par personne et par mois, avec rattrapage après une panne. Arrivée en cours de mois : au prorata, arrondi à la demi-journée. Il commence avec le mois où le taux est fixé, sans rétroactivité ; seules les fiches non archivées au moment du crédit sont créditées. Une absence non payée ne réduit pas le crédit : à corriger à la main.
- **Taux proposé** par pays en base (`absence.country_default`) : Togo 2,5 jours, **à faire confirmer par un juriste ou un comptable**. Autre pays : aucun crédit tant que l'entreprise n'a pas saisi de taux.
- **Droits** : l'organisation demande `leave.manage_types` sur **toute l'entreprise** ; les soldes d'un autre, `leave.adjust_balance` sur ce collaborateur (sinon 404, tentative auditée). Codes : 409 `leave_type_name_taken`, `holiday_exists`, `own_balance_forbidden`, `year_not_ended`.
- **Demander** (`POST /leave/requests`) : un jour, plusieurs ou une demi-journée ; pas encore de permission de quelques heures. L'aperçu renvoie les jours décomptés, le solde et les problèmes ; seuls ceux marqués `blocking` empêchent l'envoi : aucun jour décompté, délai dépassé, deux absences de la même personne aux mêmes dates, solde insuffisant si l'entreprise l'a choisi. Heures déjà déclarées ou solde négatif : simple avertissement.
- **Accordée d'emblée** : une simple déclaration, une absence saisie pour un autre par qui peut l'accorder (motif obligatoire, audit), celle du propriétaire (audit). Le chef d'équipe suit le délai du type ; les RH et le propriétaire non.
- **Décider** : chef d'équipe, RH ou propriétaire, en une étape ; refus motivé. Ils voient les collègues absents ou en demande aux mêmes dates et un solde insuffisant, sans être bloqués. Nul ne décide des siennes, sauf le propriétaire.
- **Revenir en arrière** : retrait libre avant l'accord ; ensuite le chef d'équipe, les RH ou le propriétaire annulent avec un motif et les jours sont rendus. L'auteur d'une simple déclaration peut l'annuler lui-même, avec un motif.
- **Confidentialité** : le type masqué n'est visible que de l'intéressé, des RH et du propriétaire ; le chef d'équipe voit « absence », les dates et le message. Un collaborateur ne voit pas les absences de ses collègues.
- **Écriture** : une demande ne change que par `absence.submit_leave`, `decide_leave` et `cancel_leave` ; chaque étape est conservée dans `absence.leave_request_event`. Codes : 409 `leave_overlap`, `leave_balance_insufficient`, `leave_not_actionable`, `own_leave_forbidden`.
- **Fin d'année** : tout solde est reporté d'office, sans écriture ni tâche automatique. Les RH ou le propriétaire peuvent fixer un maximum et choisir à qui il s'applique (`absence.limit_carry_over`, motif visible, audit) ; seulement une fois l'année finie et décembre crédité, sans jamais retirer plus que le solde actuel. La légalité d'un tel retrait est **à vérifier par l'entreprise**.
- **Départ** (archivage) : la base solde les congés dans la même transaction (`absence.settle_departure`, déclencheur sur `hr.employee`) : dernier mois au prorata, crédit reçu pour des jours d'après le départ retiré, demandes en attente et absences suivantes annulées, jours rendus. `GET /employees/:id/departure` montre le résultat avant. Le solde final reste corrigeable, par exemple une fois payé. Réintégration le mois même : le solde d'avant revient ; plus tard, le solde de départ reste. Les absences annulées ne reviennent pas.
- **Récapitulatif du mois** (`GET /time-periods/:month`) : jours d'absence de chacun par type, demandes en attente, absences changées depuis la clôture. Rien de cela n'empêche de clôturer, ni de saisir une absence dans un mois clôturé (avertissement).
- **Limites connues** : listes limitées aux 100 dernières demandes ; un collaborateur réintégré en cours de mois est crédité du mois entier (à corriger à la main).

## Paie
Principe : Jobely prépare et calcule, une personne autorisée valide, **l'entreprise paie elle-même**. Rien n'est imposé : une entreprise sans salarié ou avec des bénévoles laisse les rémunérations vides.

### Responsabilités
- Le propriétaire (`roles.assign`) confie à un collaborateur ayant un compte : **RH** (`hr_manager`, sans les salaires), **paie** (`payroll_manager`) ou **finance** (`finance_manager`, qui gère aussi l'abonnement). Effet immédiat, audit. On ne donne pas un droit qu'on n'a pas. **Chef d'équipe** (`team_leader`) se confie sur un ou plusieurs groupes.
- **Types créés par l'entreprise** (`roles.manage`) : un nom et des droits parmi `iam.tickable_rights()` : `hours`, `leave`, `employees`, `activities`, `invite`. Jamais les salaires ni la paie (refus en base). `activities` et `invite` valent pour toute l'entreprise seulement (`right_needs_whole_company`) ; `invite` comprend `employees`. Les autres se confient sur toute l'entreprise ou sur des groupes.
- **Désactiver** un type, de Jobely ou de l'entreprise : ceux qui le portent perdent ses droits aussitôt et les retrouvent à la réactivation ; il ne se confie plus (`responsibility_disabled`). Le propriétaire garde tous ses droits. Un type ne se supprime pas.

### Rémunérations
- **Types** : mois, heure (heures validées), jour, mission, forfait, indemnité, bénévole (sans montant). Plusieurs par personne, avec une précision facultative.
- **Montants chiffrés** par l'API (AES-256-GCM, clé `PAYROLL_ENCRYPTION_KEY`), liés à leur entreprise et à leur ligne : une copie de la base ne les révèle pas, et un montant déplacé vers une autre ligne est refusé.
- **Historique** : un changement ajoute une version avec sa date d'effet, passée ou future ; à date égale, la dernière saisie s'applique. Rien n'est modifié ni supprimé. `end` sans date : saisie par erreur, comptée pour aucun jour.
- **Accès** : la liste ne donne que les types ; ouvrir une fiche (`payroll.estimate.view`) est journalisé, y compris la sienne. Écrire (`compensation.configure`) exige le mot de passe confirmé depuis moins de 10 minutes dans cette session (`POST /auth/confirm-password`, sinon 403 `password_confirmation_required`).
- **Nul ne fixe sa propre rémunération**, sauf le propriétaire : contrôlé aussi en base (`payroll.guard_own_compensation`).
- **Écriture** : uniquement par `DbService.asPayroll`, rôle `jobly_payroll`, après contrôle des droits. L'audit ne contient jamais de montant.

### Paie du mois
Jobely propose, l'entreprise décide : toute ligne calculée peut être remplacée et garde la valeur proposée. Calcul dans `src/payroll/pay-engine.ts` (fonctions pures), sources dans `pay-sources.ts`.
- **Avant validation**, la paie est recalculée à chaque lecture ; seules les saisies sont enregistrées (`payroll.pay_input`, versions, jamais d'écrasement). **À la validation**, lignes, total, calendrier et réglages sont figés et chiffrés (`payroll.payment_obligation`) : ils ne changent plus et la personne peut les lire. Pas de réouverture.
- **Écart après validation** (heures, absence ou montant modifiés) : proposé sur un mois suivant comme « régularisation » (recherche sur 12 mois), à prendre tel quel ou à écarter ; il ne revient pas une fois traité.
- **Calcul** : mois incomplet ou montant changé en cours de mois au prorata des jours travaillés (hors jours fériés) ; absence non payée = salaire mensuel ÷ jours travaillés du mois × jours d'absence ; à l'heure = heures validées ; jours et missions saisis chaque mois ; forfait versé quand l'entreprise le décide, dépassement signalé. Deux rémunérations à l'heure le même jour : heures à répartir à la main.
- **Heures supplémentaires** : au-delà de 40 h par semaine (réglable), signalées ; calculées seulement pour l'horaire et si l'entreprise a saisi une majoration. Une semaine à cheval compte dans le mois où elle se termine.
- **Lignes ajoutées** : prime, remboursement de frais, avance déjà versée, retenue. L'intitulé est visible par la personne, le motif d'une modification non.
- **Validation** : refusée seulement s'il manque une quantité, si le total est négatif ou si la paie a changé depuis son affichage (`version`). Mois non terminé ou heures non clôturées : simple avertissement. Mot de passe confirmé depuis moins de 10 minutes. Le responsable paie prépare ; la finance et le propriétaire valident.
- **Nul ne modifie ni ne valide sa propre paie**, sauf le propriétaire. **Double validation** (désactivée au départ, réglée par le propriétaire seul) : celui qui a préparé ne valide pas, contrôlé aussi en base.
- **Collaborateur** (`payroll.own.view`) : ses paies validées ; une estimation du mois en cours seulement si l'entreprise l'active.
- **Routes** : `GET/PATCH /payroll/settings`, `GET /payroll/mine[/:month]`, `GET /payroll/months/:month`, `GET …/employees/:id`, `PUT|DELETE …/lines/:key`, `POST|DELETE …/extras[/:id]`, `POST …/prepare`, `POST …/validate`.
- Codes : `pay_validated`, `pay_changed`, `pay_incomplete`, `pay_not_prepared`, `second_person_required`, `too_many_lines` (409), `own_compensation_forbidden` (403).

### Cotisations
**Jobely ne fournit ni ne conseille aucun taux** : l'entreprise crée les siennes, en nombre libre (100 en cours au plus, garde-fou technique).
- **Une cotisation** = un nom, un seul mode (pourcentage **ou** montant fixe), une part retenue au collaborateur et/ou une part payée par l'entreprise. L'entreprise choisit les types de rémunération concernés, si les primes comptent, un plafond mensuel facultatif (pourcentage seulement) et les personnes non concernées.
- **Base** : rémunérations concernées, moins absences non payées, plus heures supplémentaires. Jamais les remboursements, avances, retenues ou régularisations. Une prime seule ne crée pas de cotisation. Un montant fixe est dû en entier dès que la base est positive.
- **Historique** : un changement ajoute une version à partir d'un mois, passé ou futur ; l'arrêt est définitif (au premier mois ou avant : saisie par erreur, jamais appliquée). **Une paie validée garde ses cotisations** : changer un taux ensuite ne crée pas d'écart. L'écart dû à des heures, une absence ou un salaire modifiés inclut les cotisations, aux règles d'alors.
- **Dans la paie** : lignes `contribution` (négatives) et `employer_contribution` (hors total, `employerTotal` sur la fiche), modifiables chaque mois comme les autres. Le mois donne le total à reverser par cotisation (`contributions`, régularisations à part). Le collaborateur voit sa part, jamais celle de l'entreprise. Jobely ne déclare et ne verse rien aux caisses.
- **Accès** : lire = `payroll.estimate.view` ; écrire = `payroll.validate` (finance, propriétaire) et mot de passe confirmé. Nul ne s'exclut lui-même, sauf le propriétaire (contrôlé aussi en base).
- **Saisies contrôlées deux fois** (API puis contraintes SQL) : nom de 60 caractères sans balise, guillemet ni début de formule ; pourcentage entre 0 et 100, 3 décimales au plus ; montants dans les décimales de la devise. Toutes les requêtes sont paramétrées.
- **Routes** : `GET|POST /payroll/contributions`, `POST …/:id/changes`, `POST …/:id/end`. Codes : `contribution_name_taken`, `contribution_ended`, `too_many_lines` (409).

### Versements et documents
Jobely n'envoie pas d'argent : l'entreprise note ce qu'elle a déjà versé. Rien n'oblige à le faire.
- **Un versement** (`payroll.payout`, chiffré, ajout seul) : date (du premier jour du mois de paie à aujourd'hui), montant, moyen, référence facultative. Il porte sur une paie validée et ne dépasse pas le reste à verser ; un surplus se note comme avance sur la paie du mois suivant. L'état (à payer, en partie, payée) en est déduit.
- **Plusieurs paies en une fois** : tout ou rien. `remaining` renvoie le reste affiché : s'il a changé, refus (`payment_changed`), pour ne pas noter deux fois le même versement.
- **Erreur** : annulation avec motif (interne, chiffré), jamais de suppression. Le versement ne compte plus ; la personne ne le voit plus.
- **Droit** : `payments.track.update` (paie, finance, propriétaire). Nul pour sa propre paie, sauf le propriétaire (contrôlé aussi en base).
- **Récapitulatif PDF** d'une paie validée (`payroll.export`, ou `payroll.own.view` pour la sienne) : généré à la demande, jamais conservé, avec les lignes de « Ma paie », donc sans la part de l'entreprise. Il porte la mention qu'il ne remplace pas un bulletin de paie lorsque la loi en exige un ; modèle à valider par un comptable.
- **Export comptable** (`payroll.export` et mot de passe confirmé) : CSV des paies validées, une ligne par élément (`content=pays`) ou par versement (`content=payouts`), en français (`;` et virgule décimale) ou en anglais. Les textes commençant par une formule sont neutralisés.
- Chaque versement, annulation, PDF et export est journalisé, sans montant.
- **Routes** : `POST …/months/:month/payouts`, `POST …/employees/:id/payouts/:id/cancel`, `GET …/employees/:id/recap`, `GET /payroll/mine/:month/recap`, `GET …/months/:month/export`. Codes : `pay_not_validated`, `payment_changed`, `payout_cancelled`, `nothing_to_export` (409).
- `pdfkit` reste en 0.20 : la 0.21 dépend de modules ESM que Jest ne charge pas. Mise en page commune aux PDF dans `src/common/pdf-report.ts`, police Inter (licence OFL) dans `src/common/fonts`.
- **Non couvert** : versement des cotisations aux caisses, déclarations, bulletin de paie légal.
- Montants affichés : francs CFA, guinéen, rwandais et congolais, dirham marocain et dinars s'écrivent toujours après le montant (« 9,840 F CFA » en anglais aussi) ; pour les autres devises, la langue décide (« 15,00 € », « €15.00 »). Même règle dans `src/payroll/pay-labels.ts` et dans l'application (`lib/core/utils/formatters.dart`).

## Notifications
Prévenir quelqu'un quand il doit agir ou quand une décision le concerne, jamais pour ses propres actions. Lot 1 : dans l'application ; lot 2 : sur le téléphone (Firebase) ; lot 3 : choix de chacun et rappels. S'y ajoutent les alertes de sécurité (`security.*`), impossibles à couper.

| Qui | Quand |
|---|---|
| Chefs d'équipe de ses groupes, sinon tous ceux qui ont le droit de valider | heures à valider (une seule notification tant qu'elle n'est pas lue), absence demandée, déclarée ou retirée |
| Collaborateur | heures contestées, à corriger, saisies ou modifiées pour lui ; absence acceptée, refusée, annulée ou saisie pour lui ; paie validée, versement noté ; nouveau chef d'équipe, nouvelle responsabilité ; réponse à sa demande de rectification |
| Nouveau chef d'équipe | une personne lui est confiée |
| Finance et propriétaire | paies signalées prêtes |
| Propriétaire et RH | invitation acceptée, rectification demandée |

- **Contenu** : dates, mois et responsabilités seulement (contrainte SQL `notification_payload_keys`) ; jamais de montant, de motif, de type ni de raison d'absence. Le texte est écrit par l'application ; un `kind` inconnu y a un texte général.
- **Écriture** : `src/notifications/notify.ts`, dans la transaction de l'opération : une opération annulée ne prévient personne. L'invitation acceptée passe par un déclencheur SQL.
- **Lecture** : chacun les siennes (RLS sur l'appartenance), y compris pour le propriétaire de l'entreprise.
- Une demande d'absence traitée devient lue pour toutes les personnes prévenues ; un versement annulé retire sa notification.
- **Effacement** quotidien : lues depuis 90 jours, et toutes après un an. L'historique officiel reste dans chaque module.
- **Routes** (connexion seule) : `GET /notifications?unread=&cursor=&limit=`, `GET /notifications/unread`, `POST /notifications/:id/read`, `POST /notifications/read-all` (`lastId` : la plus récente affichée ; ce qui arrive ensuite reste non lu).

### Sur le téléphone (Firebase)
- **Texte général** (`src/notifications/push-text.ts`), visible sur l'écran verrouillé et transmis par Google et Apple : ni nom, ni date, ni montant, ni sens de la décision. Seul l'identifiant de la notification l'accompagne ; l'application lit le reste avec les droits de la personne.
- **File d'envoi** `platform.push_delivery` : une ligne par téléphone, créée par déclencheur dans la transaction de l'opération, effacée une fois l'envoi accepté. Relevée toutes les 10 secondes ; plusieurs instances peuvent tourner sans doublon.
- **Une seule sonnerie** : une notification regroupée ne sonne qu'à sa création, jusqu'à sa lecture. Plusieurs en attente partent en un seul envoi. Lue entre-temps : rien ne part.
- **De 7 h à 20 h**, heure de l'entreprise ; le reste attend le matin. Échec : nouvel essai après 1, 2, 4… 64 minutes, abandon après 24 heures (elle reste dans l'application).
- **Un téléphone** (`platform.push_device`) suit une connexion (`token_family`, qui survit au renouvellement du jeton) : déconnexion, changement de mot de passe ailleurs, expiration, départ ou abonnement bloqué arrêtent les envois. Quelqu'un d'autre s'y connecte : il ne sert plus qu'à cette personne. Application désinstallée (`UNREGISTERED`) : oublié.
- **Route** : `PUT /notifications/device` (`installationId`, `platform`, `locale`) → `{ enabled }` ; `false` si ce serveur n'a pas de clé.
- L'API appelle directement FCM HTTP v1, avec l'identifiant d'installation (`fid`) : l'ancien jeton d'appareil est abandonné par Google.

**Configurer** : console Firebase, Paramètres du projet, Comptes de service, « Générer une nouvelle clé privée ». Cette clé permet d'écrire à tous les téléphones : jamais dans un dépôt, un message ou une capture. Depuis le dossier de l'API, en remplaçant le nom du fichier :
```bash
printf 'FIREBASE_SERVICE_ACCOUNT=%s\n' "$(base64 -i ~/Downloads/NOM-DU-FICHIER.json | tr -d '\n')" >> .env
docker compose --profile app up -d
```
En production : même valeur dans une variable Railway. L'API refuse de démarrer si la clé est illisible.

### Choix de chacun
- Cinq catégories, toutes actives au départ : heures, congés, paie, équipe, rappels. Une catégorie coupée ne fait plus sonner **aucun de ses téléphones**, mais la notification **reste dans l'application** : une demande à traiter n'est jamais perdue.
- Couper une catégorie annule aussi ce qui attendait 7 h pour sonner.
- **Routes** (connexion seule) : `GET` et `PUT /notifications/preferences` (`hours`, `leave`, `pay`, `team`, `reminder`, tous obligatoires).

### Rappels de l'entreprise
Désactivés au départ, réglés par le propriétaire ou les RH. Un rappel ne bloque et ne modifie rien.

| Réglage | Qui est prévenu | Quand |
|---|---|---|
| `hours` : `off`, `daily`, `weekly` | ceux qui peuvent déclarer des heures et n'ont ni heures ni absence (accordée ou demandée) | chaque jour ouvré pour le jour ouvré précédent, ou en début de semaine pour toute la semaine passée |
| `reviewAfterDays` : 1 à 30, ou `null` | les chefs d'équipe de ses groupes, sinon ceux qui ont le droit de valider, sauf l'auteur de la saisie ; à défaut, le propriétaire | après ce délai, puis au plus une fois par délai tant que rien n'est fait |
| `closeDay` : 1 à 28, ou `null` | le propriétaire et les RH | une fois par mois à partir de ce jour, si le mois précédent a des heures et n'est pas clôturé |
| `sendHour` : 7 à 19 | | heure de l'entreprise, **jours ouvrés seulement** (jours et fériés de l'organisation des congés) |

- `excluded` : personnes sans rappel d'heures (bénévoles, forfait, temps partiel). Pas de rappel pour les jours d'avant l'arrivée ou l'ouverture du compte, ni pour un mois clôturé. Une déclaration annulée (0 h) est une réponse.
- Un réglage enregistré après l'heure d'envoi compte dès le lendemain : rien ne part au moment où l'on enregistre.
- Déclarer ses heures, valider ou clôturer solde le rappel correspondant.
- Tout est décidé par `platform.send_reminders` (une entreprise par transaction, une fois par jour, sans doublon entre instances), appelée toutes les 5 minutes par `src/notifications/team-reminders.service.ts`. Entreprise sans abonnement actif : aucun rappel.
- **Routes** (`company.settings.manage` ou `attendance.close_period`, pour toute l'entreprise) : `GET` et `PUT /notifications/reminders`. Changement tracé dans l'audit (`reminders.update`).

## Jobe, l'assistant
Assistant des responsables (`src/assistant`, migration 048). Plan validé en 3 lots : 1. API (fait) ; 2. application (fait) ; 3. essais réels en français et en anglais, choix du modèle, suivi de la consommation (fait).
- **Rôle** : lit et conseille. Il ne valide, ne modifie et n'envoie rien : le modèle ne reçoit aucun outil. Il a pour consigne de ne noter ni classer personne, et de ne pas aider à décider d'une sanction, d'une embauche ou d'une rémunération. Une consigne n'est pas une garantie : ses réponses sont des suggestions à vérifier.
- **Qui** : droit `ai.use` (propriétaire, administrateur, RH, chefs d'équipe pour leurs groupes), dans toutes les formules (`module.ai`). **Désactivé au départ** : seul le propriétaire l'active (`PUT /assistant/settings`), le journal le garde.
- **Ce qui est envoyé** (`assistant-facts.ts`) : nombre d'éléments à traiter, heures par mois, par activité et par personne, jours sans déclaration, dates des absences accordées. Seulement ce que la personne voit déjà dans l'application, vérifié pour chaque collaborateur.
- **Ce qui n'est jamais lu** : rémunérations, types et motifs d'absence, commentaires, coordonnées.
- **Noms** (`name-mask.ts`) : remplacés par des codes avant l'envoi, dans les chiffres, la question et les messages précédents, puis remis dans la réponse. Adresses e-mail et numéros aussi. **Limite** : un surnom, un nom mal orthographié ou un détail privé tapé dans une question part tel quel ; l'application doit le rappeler.
- **Limites** : 10 messages par personne et par jour (`ai.daily_messages`, réglable par formule dans l'espace admin ; 429 `assistant_limit_reached`), et 200 par jour pour toutes les entreprises (`ASSISTANT_DAILY_TOTAL` ; 503 `assistant_exhausted`), afin de ne rien payer. Un message est réservé avant l'appel et rendu si le fournisseur ne répond pas (502 `assistant_unavailable`). Le total est commun : une entreprise très active peut l'épuiser pour les autres ; à revoir avec les premiers clients.
- **Conversation** : visible de son auteur seulement (RLS), effaçable, supprimée après 30 jours. Effacer ne rend pas de messages. Elle figure dans l'export de ses données, jamais dans l'audit ni dans les journaux du serveur.
- **Fournisseur** : Cloudflare Workers AI (`cloudflare-model.ts`), 10 000 neurones gratuits par jour, renouvelés à minuit UTC ; selon ses conditions, contenu ni conservé ni utilisé pour l'entraînement. Rester sur l'offre *Workers Free* : le dépassement y est refusé, pas facturé. Lieu de traitement non garanti en Europe. **En changer** : écrire une classe `AssistantModel` et la déclarer dans `assistant.module.ts`.
- **Modèle** : `@cf/google/gemma-4-26b-a4b-it`, comparé le 26/12/2026 à Mistral Small 3.1 (une personne oubliée) et GPT-OSS 120B (baisse de productivité affirmée à tort) : le plus juste, et trois fois moins coûteux. DeepSeek 4.1 Flash est refusé par l'offre gratuite. Relancer `scripts/try-assistant.mts` (équipe inventée, réponses à relire) avant de changer de modèle ou de consignes.
- **Consommation** mesurée : environ 14 neurones par message pour une petite équipe, 41 pour 120 personnes, soit 240 à 700 messages gratuits par jour. `GET /admin/assistant/usage` donne les messages et les jetons des 30 derniers jours d'utilisation (sans personne ni conversation) ; avec ce modèle, 1 000 jetons lus valent 9,1 neurones, 1 000 jetons écrits 27,3.
- La liste « à faire » de `GET /assistant` est calculée sans IA et ne consomme aucun message.

## Paiement
- **Page hébergée par le prestataire** : ni l'application ni l'API ne voient un numéro de carte. `POST /subscription/invoices/:id/pay` renvoie l'adresse à ouvrir dans le navigateur ; un double clic ou une reprise rendent la même page.
- **Activation** : un webhook signé, ou `POST …/refresh` au retour dans l'application, déclenche une **relecture du paiement chez le prestataire**. Seul cet état relu, au montant et dans la devise exacts, règle la facture. Rejeux et appels simultanés sont sans effet.
- **Base** : seul le rôle `jobly_billing` (`DbService.withBilling`, réservé à `src/payments`) peut appeler `billing.record_payment`. Il ne lit aucune table et ne peut pas régler une facture directement.
- **Argent reçu mais non affectable** (demande remplacée, double paiement, montant inexact) : jamais perdu ni appliqué en silence, il est listé dans `GET /admin/payments/review` pour un traitement humain.
- **Prestataire** (`PAYMENT_PROVIDER`) : `none` (défaut : 503 `payment_not_configured`), `test` (page factice, sans argent, **refusée en production**) ou `fedapay` (choisi le 24/12/2026 pour la première version).
- **Changer de prestataire** : écrire une classe `PaymentProvider` (ouvrir une page, vérifier un webhook, relire un paiement), l'ajouter dans `payments.module.ts` et ses variables dans `env.ts`. Factures, abonnements, base et application mobile ne changent pas.
- Avant d'ouvrir une nouvelle page, les tentatives précédentes sont relues : un paiement confirmé tardivement n'est pas demandé deux fois.
- **Retour sur le site** : `POST …/pay` avec `{ "returnTo": "web" }` donne au prestataire l'adresse `WEB_APP_URL/subscription/return/<facture>`. L'adresse n'est jamais prise dans la demande, et ce que le prestataire y ajoute n'est pas lu. Une page de paiement déjà ouverte garde son premier retour.
- `PUBLIC_API_URL` : adresse de l'API telle que la voit le téléphone.
- Codes : `invoice_not_payable`, `payment_in_progress` (409), `payment_provider_unavailable` (502), `invalid_signature` (400).

### FedaPay
- **La clé choisit l'environnement** : `sk_live…` exigée en production, `sk_sandbox…` partout ailleurs. L'API refuse de démarrer sinon : ni argent réel en développement, ni abonnement gratuit en production.
- **Franc CFA (XOF) uniquement.** Une entreprise de la région `standard` (euros) voit les offres mais ne peut pas encore payer en ligne (`paymentMethods` vide, 503 `payment_not_configured`). À résoudre avant de vendre hors UEMOA.
- **Frais à la charge de Jobely** (décision du 24/12/2026) : *Business Settings → Preferences → Fees*, décocher chaque moyen de paiement, **dans le bac à sable et en production**. Sinon FedaPay les ajoute au prix payé par le client (4 % constatés avec l'opérateur de test). Lorsque le client paie les frais, `amount` reste le prix de l'offre ; à revérifier une fois les frais décochés.
- **Carte non disponible** sur la page de paiement de notre compte : seul le mobile money est annoncé.
- **Solution provisoire** : un autre prestataire est recherché (paiement dans l'application, carte, davantage de pays, renouvellement automatique).
- **Pas de prélèvement automatique** dans la documentation de FedaPay : chaque échéance se paie à la main, d'où les *Rappels d'abonnement*.
- Seuls le montant, le nom de la formule et une référence sont transmis : aucune donnée personnelle.
- **Essais** : numéros mobile money `64000001` et `66000001` = paiement réussi, tout autre numéro = échec (opérateur de test `momo_test`). Aucune carte de test n'est documentée.
- **Webhook (production)** : tableau de bord FedaPay, *Webhooks*, adresse `https://<domaine>/payments/webhooks/fedapay`, événements `transaction.*` ; copier son secret dans `FEDAPAY_WEBHOOK_SECRET`. En local, FedaPay ne peut pas joindre l'API : `POST …/refresh`, appelé par l'application pendant l'attente, suffit.
- Un remboursement fait dans le tableau de bord FedaPay ne modifie pas l'abonnement.

## Confidentialité et contact
- `GET /legal/terms` (conditions d'utilisation) et `GET /legal/privacy-policy` servent les textes, en français et en anglais, écrits dans `src/legal`. Le site, l'application et la page d'invitation affichent ces mêmes textes.
- **Preuve d'accord** (`platform.consent_record`, migration 049) : l'inscription et l'invitation renvoient les versions affichées (`termsVersion`, `privacyPolicyVersion`) ; elles sont gardées avec la date, et l'API ne peut ni les modifier ni les effacer. Version dépassée : 409 `terms_changed` ou `privacy_policy_changed`, la personne relit. **Changer un texte de fond = changer sa version.** Pas encore fait : redemander l'accord à ceux qui ont déjà un compte.
- **Les deux textes sont des brouillons.** Avant l'ouverture au public : relecture par un juriste, raison sociale, adresse et immatriculation de l'éditeur, droit applicable et tribunal, limites de responsabilité, durées de conservation, et déclaration préalable à l'IPDCP (loi togolaise n° 2019-014).
- `GET /reference/contact` renvoie `CONTACT_EMAIL` ; l'application ouvre la messagerie de l'appareil. Absente : 503 `contact_not_configured`.

### Supprimer son compte
Exigé par Google Play et l'App Store. Règles dans la migration 049, code dans `src/account-deletion`.
- **Compte simple** : effacé aussitôt (adresse, mot de passe, codes, appareils, connexions, notifications, échanges avec Jobe). La fiche, les heures, les absences et la paie restent à l'entreprise ; les RH et le propriétaire sont prévenus. L'appartenance reste, vide, pour que l'historique garde le nom inscrit sur la fiche. Réinvitée, la personne retrouve sa fiche avec un compte neuf et le seul rôle `employee`.
- **Seul propriétaire** : l'entreprise et le compte partent ensemble, **30 jours** plus tard (`DELETION_DAYS`). D'ici là tout fonctionne, sauf payer (409 `company_deletion_planned`) ; chacun est prévenu (`GET /me` → `deletion`), et celui qui l'a demandé peut annuler.
- **Au jour dit**, `company-purge.service.ts` appelle `platform.purge_next_company` : toute table portant `company_id` est vidée, un nouveau module n'a rien à y ajouter. Les comptes qui n'ont plus d'entreprise disparaissent. Une entreprise qui a déjà payé garde son nom et ses factures, rien d'autre.
- C'est la seule exception aux tables en ajout seul (`app.purging()`), et l'API ne peut pas l'obtenir elle-même.
- **Sans être connecté** (`POST /auth/delete-account`) : page du site, et personne partie de son entreprise. Mêmes contrôles que la connexion.
- Une copie de sauvegarde garde une donnée effacée jusqu'à six mois : voir « Restaurer », étape 6.
- Choix faits sans demander, à confirmer avec l'avocat : les 30 jours, la conservation des factures, et la fiche qui reste à l'entreprise.

### Mes données
- **Exporter** (`GET /me/export`) : un PDF lisible, créé à la demande et jamais conservé. Mot de passe confirmé exigé ; l'application le redemande à chaque export. Contenu : compte, fiche, groupes, responsabilités, heures, absences, soldes et mouvements, paies **validées** et versements, ses demandes, appareils et connexions des 12 derniers mois, conversation avec Jobe. Absents, et le document le dit : les échanges sur une déclaration ou une absence, et la paie en préparation. Reste possible quand l'abonnement est terminé.
- **Rectifier** (`/me/data-requests`) : la personne choisit une information de sa fiche (prénom, nom, fonction, e-mail et téléphone professionnels, matricule, date d'embauche) et donne la bonne valeur, contrôlée comme une modification de fiche. **Accepter corrige la fiche dans la même transaction** ; refuser exige un motif. Pour le reste (heures, absences, paie), demande libre, corrigée à la main puis marquée comme traitée. Une information facultative peut être vidée, jamais le nom.
- **Traiter** : droit `data_requests.manage` (propriétaire et RH). Personne ne traite sa propre demande, sauf le propriétaire. Une seule demande en attente par information ; la personne peut la retirer. Réponse attendue sous 30 jours (`due_at`), délai à confirmer par le juriste. Collaborateur parti : la correction de sa fiche peut seulement être refusée.
- Ces règles sont aussi dans la base (migration 047 : RLS, index unique, déclencheur `platform.close_data_request`). L'audit note l'information concernée, jamais sa valeur.

## Espace admin (plateforme)
Réservé à l'équipe Jobely, sans lien avec les comptes clients : formules, limites, modules, régions, prix, durée d'essai et délai de grâce y sont des **données**, modifiables sans déploiement.
- **Accès** : mot de passe Argon2id **et** code TOTP à usage unique ; session de 8 h, révocable, vérifiée à chaque requête ; verrouillage de 15 min après 5 échecs. Un jeton client n'ouvre aucune route `/admin`, et inversement.
- **Base** : `DbService.withAdmin` bascule sur `jobly_platform_admin`, qui n'a aucun accès aux données RH et ne peut pas créer d'administrateur. Chaque modification est auditée (événement sans entreprise).
- **Rôles** (`src/admin/admin-rights.ts`, relus à chaque requête, refus gardés au journal) :

  | Rôle | Lire formules, paiements, entreprises, chiffres | Modifier le catalogue, clore un paiement | Réinitialiser une double authentification | Voir l'équipe et le journal | Changer les rôles et les accès |
  |---|---|---|---|---|---|
  | `owner` | oui | oui | oui | oui | oui |
  | `manager` | oui | oui | oui | oui | non |
  | `support` | oui | non | oui | non | non |
  | `viewer` | oui | non | non | non | non |

  Une route qui écrit doit porter `@NeedsRight(…)` ; sans lui, elle est refusée à tous. Nul ne change son propre accès (409 `own_admin_account`) : il reste donc toujours un `owner` actif. Les comptes créés avant la migration 050 sont `owner`.
- **Entreprises et tableau de bord** : lus par les fonctions `billing.admin_*` seulement (migration 050). Elles rendent le nom, le pays, l'abonnement, les factures et les dates de suppression ; **ni employé, ni compte, ni adresse e-mail, ni effectif**. Ne rien y ajouter sans y réfléchir.
- **Chiffres** : mois en temps universel ; deux devises ne s'additionnent jamais. *Client* : premier paiement. *Départ* : accès payé terminé, délai de grâce compris, et jamais repris ; une entreprise qui revient n'est plus comptée. `platform.growth_event` garde la date des inscriptions et des suppressions, sans identifiant, car une entreprise effacée sans avoir payé ne laisse aucune ligne ; les effacements antérieurs à la migration n'y figurent pas.
- **Journal** (`GET /admin/audit`) : actions de l'équipe seulement. Les détails renvoyés sont choisis un par un dans `admin-team.service.ts`.
- **Créer un administrateur** : dans le conteneur de l'API (`railway ssh -s api -e production`), lancer `node scripts/create-admin.js <e-mail>`. La commande demande un mot de passe (14 caractères minimum) puis le code affiché par l'application d'authentification ; rien n'est enregistré si le code est faux. `--reset` remplace les accès, `--disable` les coupe. `--role=owner|manager|support|viewer` choisit le rôle ; sans lui, `owner` s'il n'y en a aucun d'actif, sinon `viewer`, et `--reset` garde le rôle.
- **`ADMIN_ENCRYPTION_KEY`** (`openssl rand -base64 32`) chiffre les secrets TOTP. Absente : 503 `admin_not_configured`. Perdue ou changée : refaire `--reset` pour chaque administrateur.

**Régions et prix**
- Une région = une devise et une liste de pays ; un pays appartient à une seule région. Livrée : `uemoa` (XOF, 8 pays). La devise d'une région ne change pas : créer une autre région.
- Un prix dépend de la formule, de la région et de la période (`month`, `year`). Les montants sont des chaînes (`"5000"`, `"19.90"`), contrôlées selon les décimales de la devise. Changer un prix conserve l'ancien, désactivé.
- `defaultRegionId` : région des pays non répertoriés ; `null` = abonnement indisponible dans ces pays.
- Une limite modifiée s'applique immédiatement à tous les abonnés ; la baisser ne supprime personne, seuls les ajouts sont bloqués. `null` = illimité.
- `standard` (EUR) est la région par défaut : la même offre pour tous les pays. `uemoa` porte la même offre en francs CFA, seule monnaie du mobile money.

| Offre de départ (mois / an) | Collaborateurs | `standard` | `uemoa` |
|---|---|---|---|
| Basique (`starter`) | 10 | 15 € / 162 € | 9 840 / 106 272 F CFA |
| Startup (`business`) | 50 | 30 € / 324 € | 19 680 / 212 544 F CFA |
| Max (`professional`) | 100 | 50 € / 540 € | 32 800 / 354 240 F CFA |
| Sur mesure (`enterprise`) | illimité | sur demande | sur demande |

Prix mensuels en F CFA : parité fixe (1 € = 655,957 F), arrondie à la dizaine. **Prix annuel : 12 mois moins 10 %** (décision du 24/12/2026), exact, sans arrondi. Tout se modifie dans l'espace admin ; changer un prix mensuel ne recalcule pas le prix annuel.

## Endpoints
| Méthode | Route | Rôle |
|---|---|---|
| POST | `/auth/register-company` | Crée entreprise + propriétaire + essai (durée et formule réglées dans l'espace admin) ; renvoie la session |
| POST | `/auth/login` | Connexion ; `code` si le compte est protégé, `companyId` si plusieurs entreprises |
| POST | `/auth/refresh` | Renouvelle la session (nouveau jeton à chaque fois) |
| POST | `/auth/logout` | Déconnecte cet appareil |
| POST | `/auth/change-password` | Change le mot de passe (`currentPassword` sauf s'il est provisoire, `newPassword`) et ferme les autres sessions |
| GET | `/me` | Profil, entreprise, employé, permissions, état de la double authentification |
| POST | `/me/mfa/setup`, `/me/mfa/confirm` | Active la double authentification : clé, puis premier code (`code`) → `recoveryCodes` |
| POST | `/me/mfa/disable`, `/me/mfa/recovery-codes` | La retire ; renouvelle les codes de secours (`code`, mot de passe confirmé) |
| GET, DELETE | `/me/devices`, `/me/devices/:id` | Appareils et connexions ; déconnecte tous les autres, ou un seul |
| GET, PUT | `/security` | Règle de double authentification (`mfaRequired`) et état de chacun ; propriétaire |
| POST | `/security/employees/:id/mfa-reset` | Réinitialise la protection d'un collaborateur ; propriétaire, mot de passe confirmé |
| GET | `/audit` | Journal : `category`, `cursor`, `limit` (30, max. 100) → `{ items, nextCursor }` (`audit.view`) |
| GET | `/employees` | Collaborateurs du périmètre : `search`, `status`, `limit` (25, max. 100), `cursor` → `{ items, nextCursor }` |
| POST | `/employees` | Crée une fiche sans compte (`employees.create`) ; limite de la formule contrôlée en base |
| GET | `/employees/:id` | Fiche ; hors périmètre : 404 `employee_not_found` (tentative auditée) |
| PATCH | `/employees/:id` | Modifie les champs fournis (`null` efface un champ facultatif) ; le statut n'est pas modifiable ici |
| GET | `/groups` | Groupes, personnes et chefs d'équipe (`organization.manage` ou `roles.assign`) |
| POST | `/groups` | Crée un groupe (`name`, `memberIds`, `leaderIds`) ; `organization.manage` |
| PUT | `/groups/:id` | Remplace nom, personnes et chefs d'équipe |
| POST | `/groups/:id/archive` | Ferme un groupe |
| POST | `/employees/:id/archive` | Archive (`leftOn` facultatif) : accès, sessions, rôles et invitation révoqués, place libérée |
| POST | `/employees/:id/restore` | Réintègre, dans la limite de la formule, avec le seul rôle `employee` |
| POST | `/employees/:id/invitation` | Invite ou renouvelle : `delivery` = `email` (Brevo) ou `link` (lien renvoyé une seule fois) |
| DELETE | `/employees/:id/invitation` | Annule l'invitation en cours |
| GET | `/invitation/` | Page web ouverte par l'invité |
| POST | `/invitations/preview` | Public : entreprise, prénom, `accountExists`, `passwordPending`, magasins, pour un jeton |
| POST | `/invitations/confirm` | Public (page web) : accepte sans ouvrir de session → mot de passe provisoire, ou `password` actuel exigé si le compte existe |
| POST | `/invitations/accept` | Public : accepte (`password`, `privacyPolicyVersion` lue) et ouvre la session |
| GET | `/time-entries` | Heures d'un collaborateur (`from`, `to`, 62 jours max., `employeeId` facultatif) → `{ declaredMinutes, items }` (`attendance.view`) |
| GET | `/work-categories` | Catégories de travail proposées → `{ items }` (`attendance.submit` ou `attendance.review`) |
| GET | `/work-categories/all` | Toutes, y compris désactivées (`projects.manage`) |
| POST | `/work-categories` | Ajoute une catégorie (`name`) → `{ items }` ; nom déjà pris : 409 `work_category_name_taken` |
| PATCH | `/work-categories/:id` | Renomme, désactive ou réactive (`name`, `isActive`) → `{ items }` |
| GET | `/time-entries/todo` | Accueil : nombre d'heures à contrôler, déclarations auxquelles répondre |
| GET | `/time-entries/review` | Heures à contrôler (`state` = `pending`) ou renvoyées (`waiting`) → `{ total, items, nextCursor }` |
| GET | `/time-entries/:id` | Déclaration et historique complet |
| POST | `/time-entries` | Déclare (`date`, `start`, `end`, `breakMinutes`, `categoryIds`, `comment`) ; `employeeId` et `reason` pour un autre |
| PUT | `/time-entries/:id` | Corrige : nouvelle version (`version` affichée exigée) |
| POST | `/time-entries/:id/cancel` | Ramène à 0 h (`version`, `reason`) |
| POST | `/time-entries/:id/confirm` | Confirme (`version`) ; `attendance.approve` |
| POST | `/time-entries/:id/request-correction`, `/time-entries/:id/contest` | Renvoie au collaborateur (`version`, `reason`) |
| POST | `/time-entries/:id/maintain` | Le collaborateur maintient des heures contestées (`version`, `reason`) |
| GET | `/time-periods/:month` | Mois (`AAAA-MM`) : heures par collaborateur, déclarations à confirmer, historique, `canClose`, `canReopen` ; `attendance.close_period` |
| POST | `/time-periods/:month/close` | Clôture le mois |
| POST | `/time-periods/:month/reopen` | Rouvre (`reason`) ; `attendance.reopen_period`, propriétaire seulement |
| GET | `/analytics` | Heures et absences additionnées (`from`, `to`, `groupId`, `categoryId`) ; `attendance.review` ou `leave.review` |
| GET | `/analytics/export` | CSV par personne et par mois (`lang`) ; `reports.export` |
| GET, PUT | `/leave/settings` | Types d'absence et jours décomptés ; modifier les jours décomptés |
| POST | `/leave/types` | Ajoute un type d'absence |
| PATCH | `/leave/types/:id` | Règle, désactive ou réactive un type |
| GET | `/leave/holidays?year=` | Jours fériés d'une année (tous les collaborateurs) |
| POST, DELETE | `/leave/holidays`, `/leave/holidays/:id` | Ajoute ou supprime un jour férié |
| GET | `/leave/balances?employeeId=` | Soldes et 50 derniers mouvements, les siens par défaut |
| POST | `/leave/balances/adjust` | Ajoute ou retire des jours, avec un motif |
| GET | `/leave/year-end/:year?keepDays=` | Soldes au 31 décembre, et ce qui dépasse un maximum |
| POST | `/leave/year-end/:year` | Retire les jours au-delà du maximum, aux personnes choisies |
| GET | `/employees/:id/departure?leftOn=` | Effets d'un départ sur les congés, sans rien enregistrer |
| GET | `/leave/types` | Types d'absence proposés |
| POST | `/leave/requests/preview` | Jours décomptés, solde et avertissements, sans rien enregistrer |
| POST | `/leave/requests` | Demande, déclare, ou enregistre pour un autre (`employeeId`) |
| GET | `/leave/requests?employeeId=` | Absences d'une personne, les siennes par défaut |
| GET | `/leave/requests/review`, `/leave/todo` | Demandes à traiter, avec avertissements ; leur nombre |
| GET | `/leave/requests/:id` | Détail et historique |
| POST | `/leave/requests/:id/approve`, `/reject`, `/cancel` | Accorde, refuse (motif), retire ou annule (motif après accord) |
| GET | `/leave/absences?from=&to=` | Absences accordées de l'équipe, 92 jours au plus |
| POST | `/auth/password-reset`, `/auth/password-reset/verify`, `/auth/password-reset/complete` | Mot de passe oublié : demander un code (`email`), le vérifier (`email`, `code` → `resetToken`), choisir le mot de passe (`resetToken`, `newPassword`) |
| POST | `/me/email/code`, `/me/email/verify` | Vérifier son adresse : envoyer un code (`email` facultatif pour corriger l'adresse), le saisir (`code`) |
| GET, POST, DELETE | `/me/deletion` | Effet de la suppression de son compte ; la demander (mot de passe confirmé) ; l'annuler |
| POST | `/auth/delete-account` | Public : supprime son compte sans être connecté (`email`, `password`, `code` si protégé) |
| GET | `/me/export?lang=` | Ses données en PDF (mot de passe confirmé) |
| GET, POST | `/me/data-requests` | Sa fiche et ses demandes ; en envoyer une (`field` et `value`, ou `message` seul) |
| POST | `/me/data-requests/:id/withdraw` | Retire sa demande |
| GET | `/data-requests?state=open\|closed`, `/data-requests/todo` | Demandes de rectification de l'entreprise ; nombre à traiter (`data_requests.manage`) |
| POST | `/data-requests/:id/accept`, `/refuse` | Accepte (`answer` facultatif) et corrige la fiche ; refuse (`answer` obligatoire) |
| POST | `/auth/confirm-password` | Confirme le mot de passe avant une action sensible (10 minutes) |
| GET | `/roles` | Types de responsabilité, droits et personnes qui les portent (`roles.assign`) |
| POST | `/roles` | Crée un type (`name`, `rights`) ; `roles.manage` |
| PUT | `/roles/:id` | Change le nom et les droits d'un type de l'entreprise |
| PUT | `/roles/:id/active` | Désactive ou réactive un type (`active`) |
| PUT | `/roles/employees/:id` | Fixe les responsabilités d'une personne : `roles` (toute l'entreprise), `groupRoles` (`code`, `groupIds` ; absent : inchangé) |
| GET | `/payroll/compensations` | Façon dont chacun est payé, sans montant (`payroll.estimate.view`) |
| GET | `/payroll/compensations/:employeeId` | Montants et historique d'une personne ; consultation journalisée |
| POST | `/payroll/compensations/:employeeId` | Ajoute une rémunération (`compensation.configure`, mot de passe confirmé) |
| POST | `/payroll/compensations/:employeeId/:id/changes`, `/end` | Nouveau montant à une date ; arrêt ou annulation |
| GET | `/payroll/contributions` | Cotisations de l'entreprise : règles actuelles, à venir, passées (`payroll.estimate.view`) |
| POST | `/payroll/contributions`, `/:id/changes`, `/:id/end` | Crée, change à partir d'un mois, arrête (`payroll.validate`, mot de passe confirmé) |
| POST | `/payroll/months/:month/payouts` | Note des versements déjà faits (`payments.track.update`) |
| POST | `/payroll/months/:month/employees/:employeeId/payouts/:id/cancel` | Annule un versement noté par erreur, avec motif |
| GET | `/payroll/months/:month/employees/:employeeId/recap`, `/payroll/mine/:month/recap` | Récapitulatif PDF d'une paie validée |
| GET | `/payroll/months/:month/export` | CSV pour le comptable (`payroll.export`, mot de passe confirmé) |
| GET | `/subscription` | État, formule, date payée, renouvellement attendu (`renewalDue`), changement prévu, usage, demande en attente (`subscriptions.view`) |
| GET | `/subscription/plans` | Formules publiques et prix de la région ; `prices` vide : sur demande |
| POST | `/subscription/quote` | Devis sans engagement (`planId` + `interval`, ou vide pour le renouvellement) ; `subscriptions.manage` |
| POST | `/subscription/change`, `/subscription/renew` | Crée la facture à payer ou programme le changement → `{ kind, invoice }` |
| POST | `/subscription/cancel`, `/subscription/resume` | Résilie à l'échéance ; annule la résiliation |
| GET | `/subscription/invoices`, `/subscription/invoices/:id` | Demandes en attente et factures réglées |
| POST | `/subscription/invoices/:id/pay` | Ouvre la page de paiement → `{ url, expiresAt }` (`subscriptions.manage`) |
| POST | `/subscription/invoices/:id/refresh` | Relit le paiement chez le prestataire → facture à jour |
| POST | `/payments/webhooks/:provider` | Notification signée du prestataire |
| GET | `/assistant` | Jobe : activation, messages restants, à faire, conversation (`ai.use`) |
| POST, DELETE | `/assistant/messages` | Pose une question (`text`, 1 000 caractères) → question et réponse ; efface sa conversation |
| PUT | `/assistant/settings` | Active ou désactive Jobe (`enabled`), propriétaire seulement |
| GET | `/reference/countries` | Public : pays, devise et fuseaux de l'inscription (`lang` = `fr` ou `en`) |
| GET | `/reference/contact` | Public : adresse de l'équipe Jobely |
| GET | `/legal/terms`, `/legal/privacy-policy` | Public : conditions d'utilisation et politique de confidentialité, versionnées (`lang` = `fr` ou `en`) |
| POST | `/admin/auth/login`, `/admin/auth/logout` | Connexion admin (`email`, `password`, `code`) |
| GET | `/admin/auth/me` | Compte connecté : adresse, rôle, droits, fin de session |
| GET | `/admin/overview` | Tableau de bord : situation, inscriptions, clients, départs et suppressions sur 12 mois, revenus par devise |
| GET | `/admin/companies` | Entreprises (`search`, `state`, `cursor`, `limit`) : abonnement seulement |
| GET | `/admin/companies/:id` | Une entreprise : abonnement, factures, historique, suppression prévue |
| GET, PATCH | `/admin/team`, `/admin/team/:id` | Équipe ; change un rôle ou un accès (`role`, `status`) |
| GET | `/admin/audit` | Journal de l'équipe (`category`, `adminId`, `cursor`, `limit`) |
| GET | `/admin/plans`, `/entitlements`, `/currencies`, `/regions`, `/settings` | Catalogue complet (préfixe `/admin`) |
| POST, PATCH | `/admin/plans`, `/admin/plans/:id` | Crée ou modifie une formule |
| PUT, DELETE | `/admin/plans/:id/entitlements/:key` | Fixe une limite ou un module ; revient à la valeur par défaut |
| PUT, DELETE | `/admin/plans/:id/prices`, `/admin/plans/:id/prices/:priceId` | Fixe ou retire un prix par région et période |
| POST, PATCH | `/admin/regions`, `/admin/regions/:id` | Crée ou modifie une région |
| PATCH | `/admin/settings` | Formule et durée d'essai, délai de grâce, région par défaut |
| POST | `/admin/accounts/mfa-reset` | Réinitialise la double authentification d'un compte (`email`, `reason`), identité vérifiée |
| GET | `/admin/assistant/usage` | Consommation de Jobe par jour, toutes entreprises confondues |
| GET | `/admin/payments/review` | Paiements reçus à traiter à la main |
| POST | `/admin/payments/review/:id/close` | Marque un paiement comme traité |
| GET | `/health` | Santé + base |

Erreurs : `{ statusCode, code, message }`. Le champ `code` est stable (`invalid_credentials`, `rate_limited`, `email_unavailable`, `session_revoked`, `validation_error`…) et se mappe sur `AppFailureType` côté Flutter ; les textes affichés restent dans les fichiers ARB.

```bash
curl -X POST $URL/auth/register-company -H 'content-type: application/json' -d '{
  "legalName":"Atelier Démo SARL","displayName":"Atelier Démo","countryCode":"TG","currency":"XOF",
  "timezone":"Africa/Lome","ownerFirstName":"Amina","ownerLastName":"Koffi",
  "email":"amina@demo.test","password":"Motdepasse-Solide-2026"}'
```

## Revue de sécurité (26/12/2026)
Lecture de tout le code de l'API, des droits réels de la base migrée (RLS, rôles, fonctions), des secrets dans l'historique des trois dépôts, des paquets, de l'application et du site.

| Trouvé | Corrigé |
|---|---|
| Quarante mots de passe envoyés au même instant étaient tous essayés, malgré le blocage au cinquième échec | Le compte est relu sous verrou après la vérification (`assertStillOpen`) |
| Une erreur imprévue pouvait écrire une adresse e-mail ou une valeur saisie dans le journal | `src/common/unexpected-error.filter.ts` : route, code et lignes d'appel seulement |
| Une connexion à la base coupée au repos arrêtait l'API | Le pool l'écoute et en rouvre une |

Accepté en connaissance de cause :
- L'inscription, et le blocage après cinq échecs, laissent deviner qu'une adresse a un compte. Un tiers peut bloquer un compte 15 minutes ; « Mot de passe oublié » le débloque.
- Le certificat de la base n'est pas vérifié avec `DATABASE_SSL` : la liaison passe par le réseau privé chiffré de Railway. Ne jamais passer par l'adresse publique de la base.
- Le journal de PostgreSQL lui-même, visible des seuls administrateurs du projet Railway, peut citer la valeur d'une ligne refusée.

Aucune revue par une personne extérieure n'a eu lieu : à prévoir avant d'accueillir beaucoup d'entreprises.

## Mise en ligne complète
Dans cet ordre. Chaque étape demande l'accord du propriétaire du projet ; un envoi sur `main` de ce dépôt déploie aussitôt.

1. **Dépôts en privé** (les trois), puis vérifier que Railway y a encore accès.
2. **Sauvegardes** activées et une copie restaurée (voir « Sauvegardes »), avec `ALERT_EMAIL`. Noter ce que contient déjà la base de production.
3. **Clés de production**, nouvelles, jamais celles de l'ordinateur, gardées en deux endroits sûrs : `ACCOUNT_ENCRYPTION_KEY`, `PAYROLL_ENCRYPTION_KEY`, `ADMIN_ENCRYPTION_KEY`. Perdre celle de la paie rend les montants illisibles.
4. **Autres variables de l'API** : `INVITATION_URL`, `WEB_APP_URL` (https), `CONTACT_EMAIL`, Brevo, FedaPay (`sk_live` et secret du webhook), Firebase, Cloudflare. `SWAGGER_ENABLED=false`, une seule instance.
5. **API** : fusionner sur `main`, suivre les migrations du pré-déploiement, puis `/health`.
6. **Site** : nouveau service Railway sur `Jobely/web`, avec `APP_ORIGIN`, `SESSION_KEY` et `API_URL` en adresse privée. Contrôler l'adresse du visiteur (README du site, « Mise en ligne »).
7. **Même contrôle pour l'application** : se connecter à l'API publique et lire son adresse dans « Mes appareils » ; recommencer en envoyant un faux `X-Forwarded-For` : l'adresse affichée ne doit pas changer.
8. **Essais réels** : un e-mail reçu, un paiement et son retour, une notification sur un vrai téléphone, une question à Jobe, Safari et Firefox.
9. **Application** : signature propre à la publication (elle est encore signée avec la clé de développement), puis Play Store et App Store, et `PLAY_STORE_URL` / `APP_STORE_URL`.
10. Avant le premier vrai client : conditions d'utilisation et politique de confidentialité relues par un juriste, déclaration IPDCP, mentions du vendeur sur les factures.

## Décisions et limites connues
- **Ajouts au schéma v0.1** : migration 013 (fonctions `find_session_by_refresh_hash`, `revoke_session_family`, nécessaires au refresh car la RLS de `device_session` exige l'utilisateur) ; migration 014 (rôle `jobly_api`).
- **À faire avant la production** : activer les sauvegardes (stockage, service Railway, première restauration réelle) et le retour à un instant précis.
- NestJS est fixé en v11 et Kysely en 0.28 (versions CommonJS compatibles Jest) ; TypeScript en 6.x (exigé par le CLI Nest).
- Le port/hôte écoute sur `0.0.0.0`, `trust proxy` activé (proxy Railway). La limite de débit est en mémoire : une seule instance.
