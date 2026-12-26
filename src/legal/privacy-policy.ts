/**
 * Politique de confidentialité servie à l'application.
 * BROUILLON de développement : à faire relire par un juriste avant l'ouverture au public (voir README).
 * Tout changement de fond exige une nouvelle version : chacun déclare avoir lu cette version précise.
 */
export const PRIVACY_POLICY_VERSION = '2026-12-26-brouillon-6';
const LAST_UPDATED = '2026-12-26';

interface Section { title: string; body: string }
export interface Content { summary: string; sections: Section[] }

const fr: Content = {
  summary: 'Version provisoire, utilisée pendant le développement de Jobely. Elle sera complétée et validée avant l\'ouverture du service au public.',
  sections: [
    { title: 'Qui est responsable de vos données ?', body:
      'Votre entreprise décide des informations enregistrées sur ses collaborateurs et de leur utilisation. Jobely les conserve et les traite pour son compte.\n\nJobely est responsable des données nécessaires au fonctionnement du service : votre compte, la sécurité, l\'abonnement et les paiements.' },
    { title: 'Quelles données sont enregistrées ?', body:
      '• Votre compte : adresse e-mail et mot de passe, conservé sous une forme chiffrée irréversible.\n• Votre fiche : nom, prénom, e-mail et téléphone professionnels, poste, matricule, département, dates d\'arrivée et de départ.\n• Votre entreprise : nom, pays, devise, abonnement et factures.\n• La sécurité : connexions, modèle d\'appareil, adresse IP et journal des opérations sensibles.\n• Les notifications : un identifiant de l\'application sur votre téléphone, effacé après votre déconnexion.\n• Jobe, l\'assistant des responsables : vos questions et ses réponses, visibles de vous seul.\n\nJobely ne reçoit jamais votre numéro de carte ni votre code mobile money : ils sont saisis sur la page du prestataire de paiement.' },
    { title: 'À quoi servent-elles ?', body:
      'À gérer les collaborateurs de votre entreprise, à vous connecter, à protéger les comptes, à envoyer les invitations et à gérer l\'abonnement.\n\nL\'application ne contient ni publicité ni outil de suivi publicitaire.' },
    { title: 'Qui peut les voir ?', body:
      'Dans votre entreprise, uniquement les personnes qui en ont le droit. Ces droits sont vérifiés à chaque opération. Les autres entreprises clientes n\'y ont jamais accès.\n\nL\'espace d\'administration de Jobely gère les formules et les paiements ; il ne donne pas accès aux fiches des collaborateurs.' },
    { title: 'Quels prestataires interviennent ?', body:
      '• Railway héberge le service et sa base de données.\n• FedaPay encaisse l\'abonnement de l\'entreprise. Jobely lui transmet le montant, le nom de la formule et une référence, sans donnée sur les collaborateurs.\n• Brevo envoie les e-mails de Jobely : invitations, codes de vérification, alertes de sécurité et rappels d\'abonnement. Il reçoit votre prénom, votre adresse et le contenu du message.\n• Firebase (Google) fait parvenir les notifications sur votre téléphone, et Apple sur iPhone. Ils reçoivent un texte général, sans nom, montant ni motif.\n• Cloudflare fait fonctionner Jobe, seulement si le propriétaire de votre entreprise l\'a activé. Il reçoit la question posée et des chiffres sur l\'équipe : heures, activités, dates d\'absence. Les noms connus de Jobely, les adresses et les numéros sont remplacés par des codes ; les rémunérations et les motifs d\'absence ne sont jamais envoyés. Selon ses conditions, Cloudflare ne conserve pas ces échanges et n\'entraîne pas d\'IA avec.\n\nLeurs serveurs peuvent se trouver hors de votre pays.' },
    { title: 'Combien de temps sont-elles conservées ?', body:
      'Une fiche archivée est conservée, sans accès pour l\'ancien collaborateur. La fin d\'un abonnement ne supprime aucune donnée.\n\nSi vous supprimez votre compte, votre adresse, votre mot de passe, vos appareils et vos échanges avec Jobe sont effacés aussitôt. Votre fiche, vos heures, vos absences et votre paie restent à votre entreprise, qui doit les conserver.\n\nSi le propriétaire supprime l\'entreprise, tout est effacé 30 jours plus tard, comptes des collaborateurs compris. Jobely ne garde que le nom de l\'entreprise et ses factures payées, pour sa comptabilité.\n\nL\'historique de vos connexions est effacé après 12 mois. Une conversation avec Jobe est effacée après 30 jours, ou dès que vous le demandez.\n\nDes copies de sécurité chiffrées permettent de rétablir le service après un incident. Une donnée effacée peut y rester environ six mois, sans être utilisée.\n\nLes autres durées de conservation seront fixées avant l\'ouverture du service au public.' },
    { title: 'Comment sont-elles protégées ?', body:
      'Les données de chaque entreprise sont isolées dans la base. Les accès sont contrôlés par le serveur et les opérations sensibles sont inscrites dans un journal. Un compte est bloqué temporairement après plusieurs mots de passe erronés.' },
    { title: 'Quels sont vos droits ?', body:
      'Vous pouvez demander à consulter vos données, à les faire corriger ou supprimer, ou vous opposer à leur utilisation, dans les conditions prévues par la loi.\n\nDans Profil, « Exporter mes données » crée un document avec ce que Jobely enregistre sur vous, et « Demander une rectification » transmet une correction aux RH et au propriétaire de votre entreprise. Votre demande et leur réponse sont conservées. « Supprimer mon compte » efface votre compte, dans l\'application ou sur le site.\n\nPour le reste, adressez-vous d\'abord à votre entreprise, qui gère votre fiche, ou à Jobely depuis l\'écran « Contacter l\'équipe Jobely ».\n\nAu Togo, la loi n° 2019-014 du 29 octobre 2019 protège les données personnelles. L\'autorité compétente est l\'Instance de protection des données à caractère personnel (IPDCP).' },
    { title: 'Et si cette politique change ?', body:
      'La date de mise à jour figure en haut de cette page. La version que vous avez lue en créant votre compte est conservée, avec la date.' },
  ],
};

const en: Content = {
  summary: 'Provisional version, used while Jobely is in development. It will be completed and approved before the service opens to the public.',
  sections: [
    { title: 'Who is responsible for your data?', body:
      'Your company decides what is recorded about its employees and how it is used. Jobely stores and processes it on the company\'s behalf.\n\nJobely is responsible for the data needed to run the service: your account, security, subscription and payments.' },
    { title: 'What data is recorded?', body:
      '• Your account: e-mail address and password, stored in an irreversibly encrypted form.\n• Your record: first and last name, work e-mail and phone, job title, employee number, department, start and end dates.\n• Your company: name, country, currency, subscription and invoices.\n• Security: sign-ins, device model, IP address and a log of sensitive operations.\n• Notifications: an identifier of the app on your phone, deleted after you sign out.\n• Jobe, the assistant for managers: your questions and its answers, visible to you only.\n\nJobely never receives your card number or mobile money code: you enter them on the payment provider\'s page.' },
    { title: 'What is it used for?', body:
      'To manage your company\'s employees, sign you in, protect accounts, send invitations and manage the subscription.\n\nThe app contains no advertising and no advertising trackers.' },
    { title: 'Who can see it?', body:
      'Within your company, only the people who are allowed to. These rights are checked at every operation. Other client companies never have access.\n\nJobely\'s administration area manages plans and payments; it gives no access to employee records.' },
    { title: 'Which providers are involved?', body:
      '• Railway hosts the service and its database.\n• FedaPay collects the company\'s subscription payments. Jobely sends it the amount, the plan name and a reference, with no employee data.\n• Brevo sends Jobely\'s e-mails: invitations, verification codes, security alerts and subscription reminders. It receives your first name, your address and the message.\n• Firebase (Google) delivers notifications to your phone, with Apple on iPhone. They receive a general text, with no name, amount or reason.\n• Cloudflare runs Jobe, only if your company\'s owner has turned it on. It receives the question asked and figures about the team: hours, activities, absence dates. Names known to Jobely, addresses and numbers are replaced with codes; pay and absence reasons are never sent. Under its terms, Cloudflare does not keep these exchanges or train AI with them.\n\nTheir servers may be located outside your country.' },
    { title: 'How long is it kept?', body:
      'An archived record is kept, and the former employee loses access. The end of a subscription deletes no data.\n\nIf you delete your account, your address, password, devices and conversations with Jobe are deleted immediately. Your record, hours, absences and pay stay with your company, which has to keep them.\n\nIf the owner deletes the company, everything is deleted 30 days later, including employee accounts. Jobely only keeps the company\'s name and paid invoices, for its accounts.\n\nYour sign-in history is deleted after 12 months. A conversation with Jobe is deleted after 30 days, or as soon as you ask.\n\nEncrypted backup copies make it possible to restore the service after an incident. Deleted data may remain in them for about six months, without being used.\n\nOther retention periods will be set before the service opens to the public.' },
    { title: 'How is it protected?', body:
      'Each company\'s data is isolated in the database. Access is controlled by the server and sensitive operations are logged. An account is temporarily locked after several wrong passwords.' },
    { title: 'What are your rights?', body:
      'You can ask to see your data, have it corrected or deleted, or object to its use, under the conditions set by law.\n\nIn Profile, “Export my data” creates a document with what Jobely records about you, and “Request a correction” sends a correction to your company\'s HR and owner. Your request and their answer are kept. “Delete my account” deletes your account, in the app or on the website.\n\nFor anything else, contact your company first, as it manages your record, or Jobely from the “Contact the Jobely team” screen.\n\nIn Togo, Law No. 2019-014 of 29 October 2019 protects personal data. The competent authority is the Instance de protection des données à caractère personnel (IPDCP).' },
    { title: 'What if this policy changes?', body:
      'The update date is shown at the top of this page. The version you read when creating your account is kept, with the date.' },
  ],
};

export const privacyPolicy = (lang?: string) => ({ version: PRIVACY_POLICY_VERSION, lastUpdated: LAST_UPDATED, ...(lang === 'en' ? en : fr) });
