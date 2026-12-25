#!/bin/bash
# Restaure une copie dans une base VIDE. usage : restore.sh dernier | quotidien/<nom> | mensuel/<nom> | /chemin/copie.sql.gz.age
# RESTORE_DATABASE_URL : propriétaire de la base vide ; BACKUP_KEY_FILE : fichier de la clé secrète (age).
set -Eeuo pipefail
umask 077
. "$(dirname "$0")/s3.sh"
fail() { echo "Restauration arrêtée : $1" >&2; exit 1; }
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
started=$SECONDS

[ $# = 1 ] || fail 'indiquez une copie, ou « dernier ».'
[ -n "${RESTORE_DATABASE_URL:-}" ] || fail 'RESTORE_DATABASE_URL manquante.'
[ -r "${BACKUP_KEY_FILE:-}" ] || fail 'BACKUP_KEY_FILE doit désigner le fichier de la clé secrète.'

target() { psql "$RESTORE_DATABASE_URL" -X -v ON_ERROR_STOP=1 "$@"; }
tables=$(target -At -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p') and n.nspname not like 'pg\_%' and n.nspname <> 'information_schema'") \
  || fail 'base de destination injoignable.'
[ "$tables" = 0 ] || fail "la base de destination contient déjà $tables tables. Rien n'a été modifié : utilisez une base vide."

case $1 in
  /*) file=$1; [ -r "$file" ] || fail 'copie introuvable.' ;;
  *)  name=$1
      if [ "$name" = dernier ]; then name=$(s3_list quotidien/ | tail -1 | cut -d' ' -f1); [ -n "$name" ] || fail 'aucune copie dans le stockage.'; fi
      echo "Copie : $name"; file="$WORK/copie"; s3_get "$name" "$file" || fail 'téléchargement impossible.' ;;
esac

# Première lecture complète : une copie abîmée, incomplète ou illisible avec cette clé ne doit rien écrire.
plain() { age --decrypt --identity "$BACKUP_KEY_FILE" "$file" | gunzip; }
plain > /dev/null || fail 'copie illisible (clé différente, ou fichier abîmé). Rien n'"'"'a été modifié.'

echo 'Copie lisible. Écriture en une seule transaction…'
# Un rôle peut déjà exister sur ce serveur. Seul l'en-tête est adapté, jamais les données.
plain | sed -E "1,/^-- jobely: fin des roles$/ s/^CREATE ROLE (jobly_[a-z_]+);$/DO \$r\$ BEGIN CREATE ROLE \1; EXCEPTION WHEN duplicate_object THEN NULL; END \$r\$;/" \
  | cat - "$(dirname "$0")/after-restore.sql" | target -q -o /dev/null --single-transaction || fail 'écriture annulée, la base est restée vide.'
target -q -c analyze
echo "Base restaurée en $((SECONDS - started)) s. Ensuite : mots de passe des rôles, puis scripts/check-restore.js (README, « Restaurer »)."
