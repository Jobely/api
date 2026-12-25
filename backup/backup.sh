#!/bin/bash
# Copie chiffrée de toute la base, envoyée hors de l'hébergeur. Lancée chaque nuit ; se termine en erreur au moindre doute.
# Le contenu n'est jamais écrit en clair sur le disque, et ce service ne possède pas la clé qui permet de le relire.
set -Eeuo pipefail
umask 077
. "$(dirname "$0")/s3.sh"

STEP='configuration'
WORK=$(mktemp -d)

alert() {
  [ -n "${BREVO_API_KEY:-}" ] && [ -n "${EMAIL_SENDER_ADDRESS:-}" ] && [ -n "${ALERT_EMAIL:-}" ] || { echo 'Alerte non envoyée : e-mail non configuré.' >&2; return; }
  curl --silent --fail --max-time 20 -o /dev/null -X POST "${BREVO_API_URL:-https://api.brevo.com}/v3/smtp/email" \
    -K <(printf 'header = "api-key: %s"\n' "$BREVO_API_KEY") -H 'content-type: application/json' --data-binary @- <<JSON || echo 'Alerte non envoyée.' >&2
{"sender":{"email":"$EMAIL_SENDER_ADDRESS","name":"Jobely"},"to":[{"email":"$ALERT_EMAIL"}],
 "subject":"La sauvegarde de Jobely a échoué",
 "textContent":"La sauvegarde de cette nuit a échoué.\n\nÉtape : $STEP.\n\nLes copies précédentes ne sont pas touchées. Consultez les journaux du service de sauvegarde, corrigez, puis relancez-le."}
JSON
}
finish() {
  local code=$?
  rm -rf "$WORK"
  [ "$code" = 0 ] && return
  echo "Sauvegarde échouée. Étape : $STEP." >&2
  alert
  exit "$code"
}
trap finish EXIT

for name in BACKUP_DATABASE_URL BACKUP_PUBLIC_KEY S3_ENDPOINT S3_REGION S3_BUCKET S3_ACCESS_KEY S3_SECRET_KEY; do
  [ -n "${!name:-}" ] || { echo "Variable manquante : $name" >&2; exit 1; }
done
[[ $BACKUP_PUBLIC_KEY == age1* ]] || { echo 'BACKUP_PUBLIC_KEY doit être la clé publique (age1…), jamais la clé secrète.' >&2; exit 1; }

# Les rôles ne font pas partie d'une copie de base : ils sont placés en tête, sans mot de passe.
dump() {
  { pg_dumpall --dbname="$BACKUP_DATABASE_URL" --roles-only --no-role-passwords > "$WORK/roles" \
      && grep -E '^((CREATE|ALTER) ROLE jobly_|GRANT .*jobly_)' "$WORK/roles" && echo '-- jobely: fin des roles' \
      && pg_dump --dbname="$BACKUP_DATABASE_URL" --format=plain; }
}

STEP='connexion à la base'
# Au démarrage d'une tâche planifiée, le réseau privé de l'hébergeur peut prendre quelques secondes.
for _ in $(seq 1 30); do pg_isready -q -d "$BACKUP_DATABASE_URL" && break; sleep 2; done
STEP='lecture et chiffrement de la base'
file="$WORK/copie"
dump | gzip | age --encrypt --recipient "$BACKUP_PUBLIC_KEY" --output "$file"
size=$(stat -c %s "$file")
name="jobely-$(date -u +%Y-%m-%dT%H%M%SZ).sql.gz.age"

send() { # l'envoi n'est cru qu'après avoir relu la taille dans la liste du stockage
  s3_put "$file" "$1/$name"
  [ "$(s3_list "$1/$name")" = "$1/$name $size" ] || { echo "Copie absente ou incomplète dans $1/." >&2; return 1; }
}
STEP='envoi de la copie quotidienne'
send quotidien
STEP='envoi de la copie mensuelle'
monthly=$(s3_list "mensuel/jobely-$(date -u +%Y-%m)")
[ -n "$monthly" ] || send mensuel

STEP='enregistrement de la réussite'
PGOPTIONS='-c default_transaction_read_only=off' psql "$BACKUP_DATABASE_URL" -v ON_ERROR_STOP=1 -v name="quotidien/$name" -v size="$size" -q -o /dev/null \
  <<<"select platform.record_backup(:'name', :'size')"
echo "Sauvegarde réussie : quotidien/$name ($((size / 1024)) Ko)."
