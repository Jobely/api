import type { Content } from './privacy-policy';

/**
 * Conditions d'utilisation servies au site et à l'application. Elles décrivent ce que Jobely fait vraiment.
 * BROUILLON : à faire relire par un avocat avant l'ouverture au public. À compléter : raison sociale, adresse et immatriculation de
 * l'éditeur, droit applicable, tribunal, plafond de responsabilité.
 * Tout changement de fond exige une nouvelle version : chacun accepte cette version précise (platform.consent_record).
 */
export const TERMS_VERSION = '2026-12-26-brouillon-1';
const LAST_UPDATED = '2026-12-26';

const fr: Content = {
  summary: 'Version provisoire. Ces conditions seront relues par un avocat et complétées avant l\'ouverture du service au public.',
  sections: [
    { title: 'À quoi servent ces conditions ?', body:
      'Elles fixent les règles entre Jobely et les personnes qui utilisent le site ou l\'application mobile. En créant un compte ou en utilisant Jobely, vous les acceptez.\n\nLa personne qui crée l\'espace d\'une entreprise confirme qu\'elle a le droit de l\'engager.\n\nLe nom complet, l\'adresse et l\'immatriculation de l\'éditeur de Jobely seront ajoutés ici avant l\'ouverture au public.' },
    { title: 'Que fait Jobely ?', body:
      'Jobely aide une entreprise à gérer son équipe :\n• déclarer et contrôler les heures de travail ;\n• demander, accorder et suivre les absences ;\n• préparer la paie et noter les versements faits ;\n• comparer les heures et les absences d\'une période à l\'autre.\n\nJobely ne verse pas les salaires, ne déclare pas les cotisations et ne remplace ni un comptable, ni un avocat.' },
    { title: 'Votre compte', body:
      '• Donnez des informations exactes et gardez-les à jour.\n• Votre compte est personnel : ne partagez ni votre mot de passe, ni vos codes de sécurité.\n• Prévenez-nous et changez votre mot de passe si vous pensez que quelqu\'un d\'autre l\'utilise.\n\nUn employé reçoit son accès de son entreprise, qui peut aussi le retirer.' },
    { title: 'Les responsabilités de l\'entreprise', body:
      'L\'entreprise reste l\'employeur. Elle doit :\n• respecter le droit du travail et les règles de paie de son pays ;\n• informer son équipe que Jobely est utilisé, et pourquoi ;\n• donner à chacun seulement les droits dont il a besoin ;\n• vérifier les heures, les soldes et les montants avant de les valider ou de payer.\n\nLes calculs de Jobely dépendent des informations et des règles saisies par l\'entreprise.' },
    { title: 'Ce qui est interdit', body:
      '• Utiliser Jobely pour une activité illégale ou pour nuire à quelqu\'un.\n• Essayer de voir les données d\'une autre entreprise ou de contourner les protections.\n• Enregistrer des informations sans rapport avec le travail, par exemple des détails médicaux.\n• Copier, revendre ou perturber le service.\n\nSi vous trouvez une faille de sécurité, écrivez-nous avant d\'en parler à d\'autres.' },
    { title: 'Essai gratuit et abonnement', body:
      'L\'essai est gratuit et ne demande pas de moyen de paiement. Sa date de fin est affichée dans votre espace.\n\nEnsuite, l\'entreprise choisit une formule au mois ou à l\'année, selon le nombre de personnes. Le montant exact est affiché avant chaque paiement.\n\nAucun prélèvement n\'est automatique : chaque période se paie à la demande. Le paiement se fait sur la page d\'un prestataire ; Jobely ne reçoit jamais votre numéro de carte ni votre code mobile money.' },
    { title: 'Changer de formule ou arrêter', body:
      '• Une formule supérieure commence tout de suite ; le temps déjà payé et non utilisé est déduit.\n• Une formule inférieure commence à la période suivante.\n• Vous pouvez arrêter à tout moment. L\'accès continue jusqu\'à la date déjà payée.\n• Une période commencée n\'est pas remboursée, sauf si la loi l\'exige.\n• Un changement de prix ne touche jamais une période déjà payée.\n\nSans paiement à l\'échéance, l\'accès se ferme après un délai de grâce. Les données sont conservées et l\'espace rouvre au paiement suivant.' },
    { title: 'Jobe, l\'assistant', body:
      'Jobe utilise l\'intelligence artificielle. Il fonctionne seulement si le propriétaire de l\'entreprise l\'a activé.\n\nIl peut se tromper. Ses réponses sont des conseils : vérifiez-les avant de décider, surtout si la décision concerne une personne. Jobe ne valide et ne modifie rien à votre place.' },
    { title: 'Vos données', body:
      'Les informations saisies par une entreprise lui appartiennent. Jobely les utilise seulement pour faire fonctionner le service.\n\nLa politique de confidentialité explique quelles données sont enregistrées, qui peut les voir et quels sont vos droits.' },
    { title: 'Disponibilité du service', body:
      'Nous faisons de notre mieux pour que Jobely soit toujours accessible, mais une panne ou une mise à jour peut l\'interrompre. Gardez une copie des documents importants, comme les récapitulatifs de paie.\n\nJobely évolue : une fonction peut être ajoutée, modifiée ou retirée.' },
    { title: 'Fermeture d\'un accès', body:
      'Nous pouvons suspendre un compte ou une entreprise qui ne respecte pas ces conditions, ou pour protéger le service. Sauf urgence, nous prévenons d\'abord.\n\nDe votre côté, vous pouvez supprimer votre compte à tout moment, dans l\'application ou sur le site :\n• votre compte est effacé aussitôt, mais votre fiche, vos heures et votre paie restent à votre entreprise ;\n• si vous êtes le seul propriétaire d\'une entreprise, elle est supprimée avec votre compte, 30 jours plus tard. Vous pouvez annuler jusque-là.\n\nUne période déjà payée n\'est pas remboursée. Exportez avant ce que vous devez garder.' },
    { title: 'Notre responsabilité', body:
      'Jobely répond du bon fonctionnement du service dans les limites prévues par la loi. Nous ne répondons pas des décisions prises par une entreprise, d\'une information fausse saisie par ses membres, ni d\'une panne qui ne dépend pas de nous.\n\nLes limites précises seront fixées ici après la relecture par un avocat.' },
    { title: 'Marque et contenu', body:
      'Le nom Jobely, le logo, le site et l\'application appartiennent à leur éditeur. L\'abonnement donne le droit de les utiliser, pas de les copier ni de les revendre.' },
    { title: 'Modification de ces conditions', body:
      'Si ces conditions changent, la date en haut de la page change aussi. Un changement important est annoncé aux entreprises avant de s\'appliquer.' },
    { title: 'Droit applicable et désaccord', body:
      'En cas de désaccord, écrivez-nous d\'abord : nous cherchons une solution ensemble.\n\nLe droit applicable et le tribunal compétent seront précisés ici après la relecture par un avocat.' },
  ],
};

const en: Content = {
  summary: 'Provisional version. These terms will be reviewed by a lawyer and completed before the service opens to the public.',
  sections: [
    { title: 'What are these terms for?', body:
      'They set the rules between Jobely and the people who use the site or the mobile app. By creating an account or using Jobely, you accept them.\n\nThe person who creates a company\'s workspace confirms that they are entitled to act for it.\n\nThe full name, address and registration of Jobely\'s publisher will be added here before the service opens to the public.' },
    { title: 'What does Jobely do?', body:
      'Jobely helps a company manage its team:\n• report and review working hours;\n• request, approve and follow absences;\n• prepare pay and note the payments made;\n• compare hours and absences from one period to another.\n\nJobely does not pay salaries, does not declare contributions and does not replace an accountant or a lawyer.' },
    { title: 'Your account', body:
      '• Give accurate information and keep it up to date.\n• Your account is personal: never share your password or your security codes.\n• Tell us and change your password if you think someone else is using it.\n\nEmployees receive their access from their company, which can also remove it.' },
    { title: 'The company\'s responsibilities', body:
      'The company remains the employer. It must:\n• follow the labour law and pay rules of its country;\n• tell its team that Jobely is used, and why;\n• give each person only the rights they need;\n• check hours, balances and amounts before approving them or paying.\n\nJobely\'s calculations depend on the information and rules entered by the company.' },
    { title: 'What is not allowed', body:
      '• Using Jobely for an illegal activity or to harm someone.\n• Trying to see another company\'s data or to get around the protections.\n• Recording information unrelated to work, such as medical details.\n• Copying, reselling or disrupting the service.\n\nIf you find a security flaw, write to us before telling anyone else.' },
    { title: 'Free trial and subscription', body:
      'The trial is free and requires no payment method. Its end date is shown in your workspace.\n\nThe company then chooses a monthly or yearly plan, based on the number of people. The exact amount is shown before each payment.\n\nNothing is charged automatically: each period is paid on request. Payment takes place on a provider\'s page; Jobely never receives your card number or your mobile money code.' },
    { title: 'Changing plan or stopping', body:
      '• A higher plan starts right away; time already paid for and not used is deducted.\n• A lower plan starts with the next period.\n• You can stop at any time. Access continues until the date already paid for.\n• A period that has started is not refunded, unless the law requires it.\n• A price change never affects a period already paid for.\n\nIf payment is not made when due, access closes after a grace period. Data is kept and the workspace reopens with the next payment.' },
    { title: 'Jobe, the assistant', body:
      'Jobe uses artificial intelligence. It only works if the company\'s owner has turned it on.\n\nIt can be wrong. Its answers are advice: check them before deciding, especially when the decision concerns a person. Jobe approves and changes nothing on your behalf.' },
    { title: 'Your data', body:
      'The information entered by a company belongs to it. Jobely uses it only to run the service.\n\nThe privacy policy explains what data is recorded, who can see it and what your rights are.' },
    { title: 'Availability of the service', body:
      'We do our best to keep Jobely available at all times, but a failure or an update may interrupt it. Keep a copy of important documents, such as pay summaries.\n\nJobely evolves: a feature may be added, changed or removed.' },
    { title: 'Closing an access', body:
      'We may suspend an account or a company that does not follow these terms, or to protect the service. Except in an emergency, we give notice first.\n\nFor your part, you can delete your account at any time, in the app or on the website:\n• your account is deleted immediately, but your record, hours and pay stay with your company;\n• if you are the only owner of a company, it is deleted with your account, 30 days later. You can cancel until then.\n\nA period already paid is not refunded. Export what you need to keep beforehand.' },
    { title: 'Our liability', body:
      'Jobely is responsible for the proper working of the service within the limits set by law. We are not responsible for decisions made by a company, for wrong information entered by its members, or for a failure beyond our control.\n\nThe exact limits will be set here after review by a lawyer.' },
    { title: 'Brand and content', body:
      'The Jobely name, logo, site and app belong to their publisher. The subscription gives the right to use them, not to copy or resell them.' },
    { title: 'Changes to these terms', body:
      'If these terms change, the date at the top of the page changes too. An important change is announced to companies before it applies.' },
    { title: 'Applicable law and disagreements', body:
      'If there is a disagreement, write to us first: we will look for a solution together.\n\nThe applicable law and the competent court will be specified here after review by a lawyer.' },
  ],
};

export const terms = (lang?: string) => ({ version: TERMS_VERSION, lastUpdated: LAST_UPDATED, ...(lang === 'en' ? en : fr) });
