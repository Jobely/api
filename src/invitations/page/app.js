'use strict';
/* Page web de l'invitation. Le jeton est lu dans le fragment de l'adresse et envoyé dans le corps des requêtes. */
(() => {
  const $ = (id) => document.getElementById(id);
  const token = new URLSearchParams(location.hash.slice(1)).get('token') || '';
  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/.test(navigator.userAgent);
  const APP_LINK = 'jobely://app/login';
  let invitation;

  const MESSAGES = {
    invalid_credentials: 'Mot de passe incorrect.',
    rate_limited: 'Trop de tentatives. Patientez quelques minutes, puis réessayez.',
    account_not_active: 'Ce compte est désactivé.',
    password_change_required: 'Vous avez reçu un mot de passe provisoire pour une autre entreprise. Connectez-vous d\'abord à l\'application et choisissez votre mot de passe, puis rouvrez ce lien.',
    temporary_password_expired: 'Votre mot de passe provisoire a expiré. Rouvrez l\'invitation de l\'entreprise qui vous l\'a donné, ou demandez-lui de vous inviter de nouveau.',
    already_member: 'Vous avez déjà accès à cette entreprise.',
    subscription_restricted: 'Cette entreprise ne peut pas accueillir de nouveaux membres pour le moment. Contactez votre responsable.',
    network: 'Connexion impossible. Vérifiez votre accès à Internet, puis réessayez.',
  };
  const message = (code) => MESSAGES[code] || 'Une erreur est survenue. Réessayez dans un instant.';

  async function request(path, body) {
    let response;
    try {
      response = await fetch(path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    } catch { throw new Error('network'); }
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(json.code || 'unknown');
    return json;
  }

  function show(id) {
    for (const s of ['loading', 'failure', 'invitation', 'done']) $(s).hidden = s !== id;
    const title = $(`${id === 'invitation' ? '' : `${id}-`}title`);
    if (title) title.focus();
    scrollTo(0, 0);
  }

  function fail(code) {
    const invalid = code === 'invitation_invalid' || code === 'validation_error';
    $('failure-title').textContent = invalid ? 'Ce lien n\'est plus valable' : 'Invitation indisponible';
    $('failure-text').textContent = invalid
      ? 'Il a expiré, a été remplacé par un lien plus récent, ou a déjà servi. Si vous avez choisi votre mot de passe, connectez-vous dans l\'application Jobely. Sinon, demandez une nouvelle invitation à votre entreprise.'
      : message(code);
    $('retry').hidden = invalid;
    show('failure');
  }

  async function load() {
    show('loading');
    try {
      invitation = await request('/invitations/preview', { token });
    } catch (e) { return fail(token.length < 20 ? 'invitation_invalid' : e.message); }
    const { companyName, firstName, email, accountExists, passwordPending } = invitation;
    document.querySelectorAll('.email').forEach((n) => { n.textContent = email; });
    $('hello').textContent = `Bonjour ${firstName},`;
    $('title').textContent = passwordPending ? 'Obtenez un nouveau mot de passe provisoire' : `${companyName} vous invite sur Jobely`;
    $('intro').textContent = passwordPending
      ? `Vous avez déjà accepté l'invitation de ${companyName}, sans choisir votre mot de passe. Le mot de passe provisoire précédent ne fonctionnera plus.`
      : accountExists
        ? 'Vous avez déjà un compte Jobely. Saisissez son mot de passe pour rejoindre cette entreprise.'
        : 'Acceptez l\'invitation pour créer votre accès et recevoir votre mot de passe provisoire.';
    $('password-field').hidden = !accountExists || passwordPending;
    $('submit').textContent = passwordPending ? 'Obtenir un mot de passe' : 'Accepter l\'invitation';
    show('invitation');
  }

  function error(text) {
    $('error').textContent = text;
    $('error').hidden = !text;
  }

  async function accept(event) {
    event.preventDefault();
    const needsPassword = !$('password-field').hidden;
    if (needsPassword && !$('password').value) { error('Saisissez votre mot de passe.'); return $('password').focus(); }
    if (!$('read').checked) { error('Cochez la case après avoir lu les conditions d\'utilisation et la politique de confidentialité.'); return $('read').focus(); }
    error('');
    $('submit').disabled = true;
    try {
      done(await request('/invitations/confirm', {
        token, privacyPolicyVersion: invitation.privacyPolicyVersion, termsVersion: invitation.termsVersion, ...(needsPassword && { password: $('password').value }),
      }));
    } catch (e) {
      if (e.message === 'invitation_invalid') fail(e.message);
      else if (e.message === 'privacy_policy_changed' || e.message === 'terms_changed') {
        $('read').checked = false;
        await load();
        error('Ces textes viennent de changer. Relisez-les, puis cochez la case de nouveau.');
      } else error(message(e.message));
    } finally { $('submit').disabled = false; }
  }

  function done({ temporaryPassword, expiresAt }) {
    $('password').value = '';
    $('done-title').textContent = `Bienvenue chez ${invitation.companyName}`;
    $('step-password').hidden = !temporaryPassword;
    $('temporary').textContent = temporaryPassword || '';
    if (expiresAt) $('until').textContent = new Date(expiresAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
    $('login-text').textContent = temporaryPassword
      ? 'Utilisez le mot de passe provisoire. L\'application vous demandera aussitôt de choisir le vôtre.'
      : 'Utilisez votre mot de passe habituel, puis choisissez l\'entreprise si l\'application vous le demande.';
    appStep(Boolean(temporaryPassword));
    show('done');
  }

  /** Android ouvre l'application si elle est installée, sinon Google Play. iOS ne permet pas de le savoir : deux boutons. */
  function appStep(hasPassword) {
    const { ios, android } = invitation.apps;
    const buttons = $('app-buttons');
    buttons.replaceChildren();
    const add = (label, href, secondary) => {
      const a = document.createElement('a');
      a.className = secondary ? 'button secondary' : 'button';
      a.textContent = label;
      a.href = href;
      if (hasPassword) a.addEventListener('click', copy);
      buttons.append(a);
    };
    const store = isIos ? ios : android;
    let text;
    if (isIos || isAndroid) {
      const packageName = isAndroid && store && new URL(store).searchParams.get('id');
      if (packageName) {
        add('Ouvrir ou installer Jobely', `intent://app/login#Intent;scheme=jobely;package=${encodeURIComponent(packageName)};S.browser_fallback_url=${encodeURIComponent(store)};end`);
        text = 'Si l\'application n\'est pas installée, Google Play s\'ouvrira.';
      } else {
        if (store) add(isIos ? 'Télécharger sur l\'App Store' : 'Télécharger l\'application', store);
        add('J\'ai déjà l\'application', APP_LINK, Boolean(store));
        text = store ? 'Installez-la, ou ouvrez-la si vous l\'avez déjà.' : null;
      }
    } else {
      if (ios) add('App Store (iPhone)', ios);
      if (android) add('Google Play (Android)', android);
      text = ios || android ? 'Installez-la sur votre téléphone.' : null;
    }
    $('app-text').textContent = text
      || `L'application n'est pas encore disponible en téléchargement public. Demandez à ${invitation.companyName} comment l'installer.`;
  }

  /** L'API du presse-papiers exige https : repli sur la sélection, pour les essais en http local. */
  function copy() {
    const text = $('temporary').textContent;
    const fallback = () => {
      const range = document.createRange();
      range.selectNodeContents($('temporary'));
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return document.execCommand('copy');
    };
    const report = (ok) => { $('copy').textContent = ok ? 'Copié' : 'Sélectionné'; };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => report(true), () => report(fallback()));
    else report(fallback());
  }

  async function openText({ currentTarget }) {
    const name = currentTarget.dataset.text;
    try {
      const policy = await request(`/legal/${name}?lang=fr`);
      $('policy-title').textContent = name === 'terms' ? 'Conditions d\'utilisation' : 'Politique de confidentialité';
      const add = (tag, text) => { const n = document.createElement(tag); n.textContent = text; $('policy-body').append(n); };
      $('policy-body').replaceChildren();
      add('p', policy.summary);
      for (const s of policy.sections) { add('h3', s.title); add('p', s.body); }
      $('policy').showModal();
      $('policy').scrollTop = 0;
    } catch (e) { error(message(e.message)); }
  }

  $('form').addEventListener('submit', accept);
  $('retry').addEventListener('click', load);
  $('copy').addEventListener('click', copy);
  document.querySelectorAll('[data-text]').forEach((b) => b.addEventListener('click', openText));
  $('close-policy').addEventListener('click', () => $('policy').close());
  addEventListener('hashchange', () => location.reload()); // autre invitation ouverte dans le même onglet
  load();
})();
