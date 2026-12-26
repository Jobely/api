# Jobely API — contexte pour Claude Code

Backend de **Jobely** (anciennement Jobly) : plateforme SaaS RH multi-entreprises pour TPE/PME/startups.
Application mobile Flutter : github.com/Jobely/mobile. Ce dépôt (`Jobely/api`) est le backend indépendant,
source d'autorité pour toutes les opérations sensibles. Langue de travail avec l'utilisateur : **français**.

## Stack (décisions validées, ne pas changer sans demander)
- NestJS **11** (CommonJS ; la v12 est ESM-only et casse Jest), TypeScript **6.x** (exigé par le CLI Nest)
- PostgreSQL 18, **Kysely 0.28** pour les requêtes typées, **node-pg-migrate** pour les migrations SQL
- **Pas de Prisma** : le schéma utilise RLS, triggers, fonctions et 9 schémas SQL
- Docker + **Railway** (API + Postgres), CI GitHub Actions, pnpm
- Firebase : uniquement pour les notifications push (FCM), lot 2 du module notifications

## Règles non négociables
1. **Isolation multi-entreprises par RLS PostgreSQL.** Toute requête passe par `DbService.withContext(ctx, …)`,
   qui pose `app.current_user / app.current_company / app.current_membership` depuis le **jeton signé**, jamais
   depuis un paramètre client. Ne jamais requêter la base en dehors de `DbService`.
2. L'API se connecte avec le rôle **`jobly_api`** (sans BYPASSRLS). Ne jamais utiliser l'utilisateur propriétaire
   de Railway (superutilisateur, ignore la RLS) : il sert uniquement aux migrations.
3. **Permissions vérifiées côté serveur à chaque opération protégée** (`iam.effective_permissions`).
   Le masquage dans Flutter n'est qu'un confort visuel.
4. Salaires masqués par défaut, jamais dans les logs, notifications ou exports non autorisés ; tout accès salarial
   est journalisé dans `audit`. Validation humaine obligatoire avant tout paiement. Jobely ne paie pas depuis l'app.
5. Heures déclarées = enregistrement initial officiel ; états Submitted, Confirmed, Disputed, CorrectionRequested,
   Corrected, Closed ; historique complet, jamais d'écrasement ; calculs côté serveur.
6. Limites d'abonnement (nombre de collaborateurs) contrôlées côté serveur via un système centralisé d'entitlements.
   Jamais de suppression de données à l'expiration d'un abonnement.
7. IA : suggestions uniquement, mêmes permissions que l'utilisateur, aucune décision automatique sur paie,
   sanctions ou recrutement.
8. Ne pas inventer de règles métier : signaler les ambiguïtés et proposer une solution à valider.
   Ne jamais simuler une opération réussie, ne jamais désactiver une protection pour faciliter le développement.
9. Une fonctionnalité n'est terminée qu'avec ses tests (dont tests de permissions et d'isolation entre entreprises).

## Schéma et migrations
- `migrations/` découpe le schéma v0.1 (001 à 012), plus : 013 fonctions de refresh (`find_session_by_refresh_hash`,
  `revoke_session_family`, nécessaires car la RLS de `device_session` exige l'utilisateur), 014 rôle `jobly_api`.
- Les migrations tournent **en transaction** (le seed des rôles utilise une table temporaire).
- Le mot de passe de `jobly_api` est posé par `scripts/set-api-role-password.js` (jamais dans un fichier SQL : il
  apparaîtrait dans les logs).
- `platform.provision_company(...)` crée entreprise, abonnement d'essai, propriétaire et audit en une transaction.
  Elle remet `app.auth_flow` à `off` en sortant. Elle ne contrôle **pas** l'unicité de l'e-mail : l'API le fait (409).
- Diagrammes de classes et schéma d'origine : fichiers du projet claude.ai « JOBLY ».

## Commandes
```bash
docker compose up -d db
cp .env.example .env            # remplacer les secrets, puis charger les variables
pnpm install
pnpm migrate                    # migrations + rôle jobly_api
pnpm start:dev                  # Swagger : http://localhost:3000/docs
pnpm typecheck && pnpm build
pnpm test                       # e2e : exige une base jobly_e2e migrée (voir README)
```

## État actuel
Fait et testé en local (11 tests e2e verts, chemin de production vérifié hors Docker) :
`POST /auth/register-company`, `/auth/login`, `/auth/refresh` (rotation + détection de réutilisation),
`/auth/logout`, `GET /me`, `GET /health`. Verrouillage après 5 échecs, limitation de débit, validation stricte.

**Déployé sur Railway** (service `api`, PostgreSQL 18) : build Docker, migrations de pré-déploiement et `/health` vérifiés.
Railway ignore `railway.json` pour ce service : pré-déploiement et healthcheck sont réglés sur le service (voir README).
Déploiement automatique : tout push sur `main` part en production (migrations comprises) après une CI verte.
Déploiement manuel de secours : `railway up -s api -e production` (toujours préciser `-s api`).

**Module employés** (branche `feature/employes`), plan validé en 4 lots : 1. garde de permissions + blocage par
abonnement (fait) ; 2. liste et fiche (fait) ; 3. création et invitations (fait) ; 4. modification,
archivage et réintégration (fait).
Décisions : une invitation donne uniquement le rôle `employee` et compte dans la limite ; envoi par **Brevo** (e-mail
transactionnel) avec partage manuel du lien possible ; l'invité accepte sur la page web `/invitation/`, y reçoit un mot de passe provisoire (unique, jamais par
e-mail) et doit le changer à la première connexion (imposé par `withContext`, `allowTemporaryPassword` reste exceptionnel) ; fin d'essai sans abonnement actif = toutes les actions bloquées.
Toute requête métier garde le blocage par défaut de `withContext` ; `allowInactiveSubscription` reste exceptionnel.

**Module abonnements** (branche `feature/abonnements`, partie de `feature/employes`), plan validé en 4 lots : 1. espace admin
(fait) ; 2. choix de formule, factures, accès lié à la date payée (fait) ; 3. paiement (fait : interface commune, prestataire
de test et **FedaPay**, provisoire : payé avec succès en bac à sable, un autre prestataire est recherché) ; 4. échéances (fait : rappels Brevo J-7, J-3 et la veille,
renouvellement en un clic dans l'application, grâce, blocage sans suppression ; e-mails aussi 3 jours avant et la veille de la fin d'essai,
au début de la grâce et la veille du blocage).
Décisions : formules, limites et prix en base, jamais en dur ; prix et devise **par région** (`billing.price_region`) ; paiement
mensuel ou annuel ; 7 jours de grâce ; nouveau prix au prochain renouvellement, nouvelle limite immédiate ; passage supérieur
immédiat avec déduction du temps restant, passage inférieur à l'échéance.
Offres (24/12/2026), identiques pour tous les pays : Basique 15 €/10, Startup 30 €/50, Max 50 €/100, au-delà « nous contacter » ; annuel = 12 mois moins 10 % ; pas de TVA
pour le moment. Mentions de facture : à confirmer.
`billing.paid_period` est la seule source de vérité du payé ; seule `billing.settle_invoice` y écrit, uniquement via
`billing.record_payment` (rôle `jobly_billing`), après relecture du paiement chez le prestataire. `DbService.withAdmin` est réservé à
`src/admin`, `DbService.withBilling` à `src/payments`, `DbService.withScheduler` à `src/reminders`, au crédit des congés, aux rappels, à l'envoi et à l'effacement des notifications, à l'effacement des conversations avec Jobe, à la suppression des entreprises, à la surveillance des sauvegardes. `PAYMENT_PROVIDER=test` est refusé en production.
FedaPay : XOF et mobile money uniquement (clients en euros non encaissables pour l'instant), frais à la charge de Jobely, pas de prélèvement automatique, clé `sk_live` exigée en
production et `sk_sandbox` ailleurs.
Politique de confidentialité servie et versionnée par l'API (brouillon à valider par un juriste) : l'invité doit cocher « J'ai lu ». L'écran web de l'espace admin est le dépôt `Jobely/admin`.

**Module heures** (branche `feature/pointage`, partie de `feature/abonnements`), plan validé en 3 lots : 1. déclarer (fait, relié à
l'application) ; 2. valider, contester, demander une correction, nommer les chefs d'équipe, saisir pour un autre (fait, relié) ; 3. clôture mensuelle (fait, relié).
Décisions : saisie après coup, sans pointeuse ni géolocalisation ; 16 h max., 31 jours en arrière (sans limite pour les RH et le propriétaire saisissant pour un autre), nuit = fin le lendemain ; correction libre
avant validation, puis réouverture par le chef d'équipe ; annulation = 0 h avec motif ; « correction » = erreur, « contestation » = désaccord ;
valident les chefs d'équipe, les RH et le propriétaire ; confirmer ses propres heures ou celles qu'on a saisies : propriétaire seulement, tracé dans l'audit ;
catégories de travail créées par le propriétaire et les RH (« Général » au départ), une à trois par déclaration (obligatoire), note facultative, renommées ou désactivées sans toucher à l'historique ;
clôture d'un mois terminé par le propriétaire ou les RH, refusée s'il reste des heures non validées ; réouverture par le propriétaire seul, avec motif. Hors module : heures supplémentaires, plannings, calcul de paie.
La durée et l'historique ne s'écrivent que par l'ajout d'une ligne `worktime.time_entry_version` (déclencheur) ; une période ne change
que par `worktime.close_month` / `reopen_month`. Prendre `worktime.lock_hours` avant de verrouiller une déclaration (sinon interblocage avec une clôture).
Le rôle `team_leader` est posé et retiré par `src/employees/reporting-line.ts` uniquement, avec la ligne `org.reporting_line`.

**Module congés** (branche `feature/conges`, partie de `feature/pointage`), plan validé en 3 lots : 1. types, jours fériés, soldes, crédit mensuel
(fait, relié) ; 2. demander (congés, permissions, maladie déclarée sans justificatif), valider, absences de l'équipe (fait, relié) ; 3. fin d'année, départs,
récapitulatif du mois (fait, relié).
Principe voulu par l'utilisateur : **Jobely conseille et avertit, l'entreprise décide**. Toute nouvelle règle de congés est un réglage, pas un blocage.
Décisions : solde insuffisant = avertissement par défaut ; collègue déjà absent = signalé sans bloquer ; chef d'équipe, RH ou propriétaire valident en une étape ;
le chef d'équipe ne voit pas un type confidentiel ; report sans perte automatique (maximum possible, décidé à la main) ; aucun envoi de justificatif ; 2,5 jours par mois au Togo, à confirmer, en base.
Le solde ne change que par l'ajout d'une ligne `absence.leave_ledger_entry` ; les crédits ne s'écrivent que par `absence.credit_leave`,
les demandes que par `absence.submit_leave` / `decide_leave` / `cancel_leave`, les retraits de fin d'année que par `absence.limit_carry_over`,
le solde d'un départ que par le déclencheur `absence.settle_departure` (à l'archivage). Verrouiller la fiche `hr.employee` avant une demande (sinon interblocage avec un départ). Codes SQL : JB05x. Pas encore de permission en heures.

**Groupes et responsabilités** (migration 046, fait, relié). Décisions validées : les groupes remplacent le responsable direct ; un groupe a une ou plusieurs personnes et un ou
plusieurs chefs d'équipe, une personne peut être dans plusieurs groupes, le premier chef qui valide suffit ; l'entreprise crée ses types de responsabilité en cochant des droits
(heures, absences, fiches, activités, inviter), jamais les salaires ni la paie ; un type désactivé suspend aussitôt les droits de ceux qui le portent, rendus à la réactivation, après un
avertissement qui les nomme ; le propriétaire garde tout. « Activités » et « inviter » : toute l'entreprise seulement. Nouveau droit à cocher : `iam.tickable_rights()`, le code de
`src/roles` et `RoleRight` dans l'application. Destinataires d'une demande : `platform.reviewers_for`. Un type ou un groupe se désactive ou se ferme, il ne se supprime pas.

**Module paie** (branche `feature/paie`, partie de `feature/conges`), plan validé en 4 lots : 1. responsabilités et rémunérations (fait, relié) ; 2. préparer et
valider le mois (fait, relié) ; 3. cotisations (fait, relié) ; 4. versements, récapitulatif PDF, export comptable (fait, relié).
Décisions : inclus dans toutes les formules ; tout est facultatif (entreprises sans salarié, personnes payées sans compter les heures, bénévoles) ; salaires visibles du propriétaire et des
responsables paie et finance, pas des RH ; nul ne fixe sa propre rémunération sauf le propriétaire ; mot de passe redemandé (10 min) avant de modifier un salaire ou de valider un mois ;
double validation possible, désactivée au départ ; un mois validé ne change plus, l'écart se règle le mois suivant ; le collaborateur voit sa paie une fois validée ;
document nommé « récapitulatif de paie » tant qu'un comptable n'a pas validé le modèle. **Cotisations : Jobely ne fournit aucun taux ni impôt** ; l'entreprise crée les siennes
(nom, nombre libre, pourcentage OU valeur fixe), avec un contrôle strict de chaque saisie (API et contraintes SQL) ; écrites par `src/payroll/contribution.service.ts` seulement, une version par changement ;
une paie validée garde ses cotisations (changer un taux ensuite ne crée pas d'écart) ; la part de l'entreprise n'est jamais dans le total ni montrée au collaborateur.
Montants chiffrés par l'API (`src/payroll/payroll-crypto.ts`, `PAYROLL_ENCRYPTION_KEY`, à conserver hors de Railway) ; écriture et lecture par `DbService.asPayroll` (rôle `jobly_payroll`, à l'intérieur
de `withContext`, droits vérifiés avant) ; un changement ajoute une version, jamais d'écrasement. Rôles RH, paie et finance donnés par `src/roles` uniquement. Codes SQL : JB06x.
Mois : calcul pur dans `src/payroll/pay-engine.ts` ; recalculé en direct tant qu'il n'est pas validé (seules les saisies `payroll.pay_input` sont gardées), puis figé et chiffré avec son calendrier et ses réglages ;
jamais de réouverture, l'écart est proposé sur un mois suivant (`adjust-AAAA-MM`). Prendre `payroll.lock_payroll` avant d'écrire. Le responsable paie prépare, la finance ou le propriétaire valide.
Versements : l'entreprise note ce qu'elle a déjà payé (`payroll.payout`, ajout seul, par `src/payroll/payouts.ts`), au plus le reste à verser ; une erreur s'annule avec motif, rien n'est effacé.
PDF et CSV produits à la demande, jamais conservés, sans montant dans l'audit ; accès communs dans `src/payroll/payroll-scope.ts`. `pdfkit` reste en 0.20 (la 0.21 est ESM et casse Jest).

**Module notifications** (branche `feature/notifications`, partie de `feature/paie`), plan validé en 3 lots : 1. dans l'application (fait, relié) ; 2. sur le téléphone
(fait, relié : Firebase, FCM HTTP v1 par `fid` ; envoi réel vérifié sur Android ; iPhone à compléter quand le compte Apple Developer existera) ; 3. choix de chacun par catégorie et rappels réglés par l'entreprise (fait, relié).
Décisions : prévenir pour agir ou pour une décision, jamais pour ses propres actions ; jamais de montant, motif, type ni raison d'absence ; texte général sur l'écran verrouillé ;
rien sur le téléphone entre 20 h et 7 h (heure de l'entreprise) ; rappels désactivés au départ ; pas d'e-mail en double ; lues effacées après 90 jours, toutes après un an.
Toute écriture passe par `src/notifications/notify.ts`, dans la transaction de l'opération ; un nouvel événement s'ajoute au type `NotificationKind`, à la contrainte `notification_known_kind` et à l'application.
Téléphone : file `platform.push_delivery` remplie par déclencheur, envoyée par `src/notifications/push.service.ts` ; un téléphone suit la famille de sessions (`token_family`), pas la session, qui change
à chaque renouvellement. Texte dans `src/notifications/push-text.ts`, toujours général. `FIREBASE_SERVICE_ACCOUNT` (base64) : secret ; `google-services.json` reste hors du dépôt mobile, qui est public.
Choix de chacun : une catégorie coupée ne sonne plus mais reste dans l'application (`platform.membership.muted_notifications`). Rappels (`platform.reminder_setting`, propriétaire et RH) : tout est décidé par
`platform.send_reminders`, jours ouvrés seulement, une fois par jour ; un rappel ne bloque rien ; un réglage ne s'écrit que par `platform.set_reminders`.
Identifiant de l'application mobile : `com.jobely.app` (Android et iOS), définitif dès la première publication.

**Module compte** (branche `feature/compte`, partie de `feature/notifications`), plan validé en 3 lots : 1. mot de passe oublié (fait, relié) ; 2. vérification de l'e-mail et correction d'une adresse mal saisie (fait, relié) ; 3. changer d'adresse (fait, relié).
Décisions : code à 6 chiffres par e-mail (15 min, 5 essais, usage unique) ; aucune réponse ne révèle si un compte existe ; toutes les sessions sont fermées et la personne est prévenue après un changement ;
sans e-mail vérifié, seul l'envoi d'invitations **par e-mail** est bloqué (partage du lien, paiement et tout le reste restent ouverts). Demandes écrites par les fonctions `platform.*_password_reset`, `request_email_code` et `confirm_email` seulement ; une nouvelle adresse ne remplace l'ancienne qu'une fois le code saisi ; l'ancienne, si elle était vérifiée, est prévenue sans que la nouvelle soit citée.
Montants affichés : francs, dirham et dinars toujours après le montant, sinon la langue décide (`src/payroll/pay-labels.ts` et `lib/core/utils/formatters.dart`, à garder identiques).

Textes fournis par Jobely (types d'absence, « Général », formules, motif « Départ ») : enregistrés en français, traduits à la lecture selon `Accept-Language` (`app.shown_text`, `shownName`). Ce que l'entreprise saisit ne se traduit jamais. Ne jamais enregistrer un nom traduit.

**Module sécurité** (branche `feature/securite`, partie de `feature/compte`), 3 lots faits d'un coup, reliés : 1. double authentification (TOTP) et choix de l'entreprise ; 2. règle de l'entreprise ;
3. appareils, connexions et journal d'audit.
Décisions : facultative au départ, conseillée ; le propriétaire peut l'exiger (accès sensibles ou tous, 7 jours pour l'activer) ; ni SMS ni e-mail comme second facteur ; code demandé à chaque nouvelle connexion seulement ;
10 codes de secours ; seul le propriétaire réinitialise un collaborateur ; propriétaire ou personne dans plusieurs entreprises : l'équipe Jobely, identité vérifiée, depuis l'espace admin ; la paie ne redemande que le mot de passe ;
connexions gardées 12 mois dans `platform.login_event` (durée à confirmer), visibles de la personne seule : l'audit ne reçoit que activations, désactivations et réinitialisations.
La connexion est sans état : `POST /auth/login` est renvoyée complétée (`code`, puis `companyId`). Écritures par `src/auth/mfa.service.ts`, `src/auth/login-failures.ts` et les fonctions des migrations 040-041 seulement.
`withContext` refuse par défaut un compte protégé sans code, ou une protection exigée et non activée ; `allowWithoutMfa` (`OWN_ACCOUNT`) reste réservé au compte de la personne. `ACCOUNT_ENCRYPTION_KEY` : secret, à conserver hors de Railway.
Une nouvelle action d'audit s'ajoute à `CATEGORIES` (`src/audit/audit-journal.service.ts`) si son premier mot est nouveau, et à `audit_labels.dart` dans l'application.

**Renouvellement de session** (branche `feature/sessions`, partie de `feature/securite`), lot 1 du plan « sessions et sauvegardes » (fait). Un jeton déjà renouvelé n'est accepté que si la session donnée n'a jamais servi, ou dans les 30 secondes ; sinon l'appareil est déconnecté. Règle dans `platform.consume_refresh` seulement ;
fermer des sessions exige d'abord `lockAccount` (`src/auth/close-sessions.ts`).

**Sauvegardes** (branche `feature/sauvegardes`, partie de `feature/sessions`), lot 2 (fait, essayé en local) ; reste le lot 3, reporté par l'utilisateur : activation sur Railway avec lui.
Stockage choisi : **Backblaze B2**, région EU Central (Amsterdam, fixée à la création du compte).
Décisions : copie chaque nuit hors de Railway (Backblaze B2, Europe), chiffrée à deux clés (clé de lecture hors ligne), 30 quotidiennes et 6 mensuelles, 24 h de perte au plus, retour en 2 h visé,
alerte par e-mail, rôle PostgreSQL dédié ; formule Pro et retour à un instant précis avant le premier vrai client.
Tout est dans `backup/` (image séparée), `scripts/check-restore.js` et `src/backups` (alerte si une copie manque). `jobly_backup` contourne la RLS : jamais utilisé par l'API. Nouvelle donnée chiffrée par l'API : l'ajouter à `check-restore.js` ;
nouvelle demande ou session à annuler après un retour en arrière : `backup/after-restore.sql`. Nouvelle tâche automatique : respecter `env.automaticTasks`. Vérifier avec `backup/test.sh`.

**Mes données** (branche `feature/mes-donnees`, partie de `feature/sauvegardes`, migration 047, fait, relié). Décisions validées : export en un seul PDF lisible, créé aussitôt et partagé par le téléphone, sans copie gardée,
paies validées comprises, mot de passe redemandé avant chaque export ; rectification : la personne donne la bonne valeur, accepter corrige la fiche aussitôt, refuser exige un motif, demande libre pour le reste.
Choix faits sans demander, à confirmer : `data_requests.manage` reste au propriétaire et aux RH ; nul ne traite sa propre demande sauf le propriétaire ; 30 jours pour répondre ; export ouvert même sans abonnement actif.
Tout est dans `src/personal-data`. Nouvelle donnée personnelle enregistrée quelque part : l'ajouter à `data-export.service.ts` (et à la politique de confidentialité). Codes SQL : JB070, JB071.

**Jobe, l'assistant** (branche `feature/assistant`, partie de `feature/mes-donnees`, migration 048), plan validé en 3 lots : 1. API (fait, testé avec un faux fournisseur) ; 2. application : onglet du milieu pour les responsables et le propriétaire (page « Jobe »),
activation par le propriétaire, rappel de ne pas écrire de détail privé (fait, relié) ; 3. essais réels fr/en, choix du modèle, suivi de la consommation (fait :
Gemma 4 26B ; `scripts/try-assistant.mts` à relancer et relire avant de changer de modèle ou de consignes ; `GET /admin/assistant/usage`).
Décisions : fournisseur gratuit **Cloudflare Workers AI**, remplaçable (`AssistantModel`) ; propriétaire, administrateur, RH et chefs d'équipe ; 10 messages par personne et par jour, réglables par formule ; toutes les formules ; désactivé tant que le propriétaire
ne l'active pas ; quota gratuit épuisé = arrêt jusqu'au lendemain, jamais de frais ; conversation visible de son auteur seul, effacée après 30 jours ; ni note ni classement des personnes ; l'attribution de tâches serait un module séparé.
Ce qui part vers l'IA se décide dans `src/assistant/assistant-facts.ts` **uniquement**, avec les droits vérifiés personne par personne : jamais de salaire, de type ou motif d'absence, ni de commentaire. Tout texte envoyé passe par `NameMask.hide`. Aucun outil n'est donné au modèle.
Compteurs écrits par `platform.use_assistant` / `settle_assistant` seulement ; aucune transaction ouverte pendant l'appel au fournisseur.

**Analyses** (branche `feature/analyses`, partie de `feature/assistant`, sans migration), faites pour le site web : tout est dans `src/analytics`, règles dans le README. Sommes de ce que le lecteur peut déjà ouvrir, droit vérifié personne par personne ;
une partie sans droit vaut `null`, jamais zéro. Consulter est ouvert à toutes les formules, exporter suit `module.reports` (Business et plus) : choix fait sans demander, à confirmer.
CSV : `src/common/csv.ts` ; fichier à télécharger : `src/common/download.ts`.

**Revue de sécurité** (branche `feature/revue-securite`, partie de `feature/retour-paiement`, sans migration) : résultats, risques acceptés et ordre de mise en ligne dans le README. Une nouvelle route est contrôlée d'office par `test/routes.e2e-spec.ts` :
ne l'ajouter à `PUBLIC` ou `EMPLOYEE` que si c'est voulu, et écrire son attaque si elle prend un identifiant. Une erreur imprévue ne s'écrit que par `describeError`, jamais avec `logger.error(e)`.

**Suppression de compte et preuve d'accord** (branche `feature/suppression-compte`, partie de `feature/revue-securite`, migration 049, fait, relié). Compte simple : effacé aussitôt, la fiche reste à l'entreprise ; seul propriétaire : entreprise et compte 30 jours plus tard,
annulable, factures payées gardées. Règles dans `platform.delete_own_account` / `purge_next_company` seulement ; détail dans le README. `membership.account_deleted_at` : compte effacé, à traiter comme une fiche sans compte (`platform.current_member`).
Nouvelle table d'entreprise : lui donner `company_id`, elle sera vidée d'office. Nouvelle donnée propre à la personne (`user_id` ou `membership_id`) : l'ajouter à `erase_personal` ou `erase_account`. Textes légaux dans `src/legal`, une version par changement de fond.

**Back-office** (branche `feature/admin-plateforme`, partie de `feature/suppression-compte`, migration 050, fait ; site : dépôt `Jobely/admin`). Rôles de l'équipe, journal, entreprises, tableau de bord ; règles et tableau des droits dans le README, « Espace admin ».
Nouvelle route `/admin` qui écrit : `@NeedsRight` obligatoire, sinon refusée à tous. Les entreprises se lisent par `billing.admin_*` seulement, sans aucune donnée RH ni adresse.
Choix faits sans demander, à confirmer : tableau des droits ; `viewer` par défaut à la création ; ni e-mail du propriétaire ni effectif ; mois en temps universel ; relevé anonyme des inscriptions et suppressions (`platform.growth_event`).

## À faire ensuite (ordre convenu)
1. ~~Valider le déploiement Railway et relier `Jobely/api`~~ : fait.
2. ~~Module **employés**~~ : fait, à fusionner avec les abonnements (sinon une entreprise bloquée ne peut pas s'abonner).
3. **Abonnements/paiements** (4 lots faits ; prestataire définitif à choisir), puis heures (3 lots faits), puis congés (3 lots faits), puis paie (4 lots faits), puis notifications (3 lots faits), puis compte (3 lots faits), puis sécurité (3 lots faits), puis « Mes données » (fait), puis Jobe (3 lots faits).
4. App Flutter (branche `feature/api` de `Jobely/mobile`) : inscription, connexion, abonnement, paiement, invitations, heures (déclaration, contrôle, clôture), groupes et chefs d'équipe, congés, responsabilités, rémunérations, paie du mois, cotisations, versements et documents, notifications, préférences et rappels, mot de passe oublié, vérification et changement de l'e-mail, double authentification, appareils, journal d'audit, export et rectification de ses données, Jobe reliés ;
   chaque nouveau module d'API est à y relier (codes d'erreur stables : `invalid_credentials`,
   `rate_limited`, `email_unavailable`, `session_revoked`, `validation_error`… à mapper sur `AppFailureType`).

## Dette connue avant la production
Activation des sauvegardes en production, politique de confidentialité validée et déclaration IPDCP. Ne jamais commiter de secrets ; en production, variables Railway uniquement.

## Méthode
Travailler par étapes, présenter un court plan avant chaque intervention importante, vérifier l'existant avant de
créer un composant ou service (pas de duplication), documenter les décisions dans le README.
