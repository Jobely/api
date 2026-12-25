#!/bin/bash
# Essai complet : copie chiffrée, envoi, restauration dans une base neuve, contrôles, et chaque panne prévue.
# usage : backup/test.sh <réseau Docker : host | container:nom> <image de l'API construite, ou « local »>
# Source : base SOURCE_DB (jobly_e2e) déjà remplie par des tests, sur localhost:5432 dans ce réseau. Rien d'autre n'est touché.
set -Euo pipefail
cd "$(dirname "$0")/.."
NET=$1 API=$2 DB=${SOURCE_DB:-jobly_e2e} ID=jobely-essai-$$ FAILED=0
W=$(mktemp -d); chmod 755 "$W"; mkdir -p "$W/s3/copies" "$W/mails" "$W/cles"; chmod -R 777 "$W/s3" "$W/mails"
trap 'docker rm -f $ID-s3 $ID-cible $ID-mail >/dev/null 2>&1; docker run --rm -v "$W:/w" postgres:18 rm -rf /w/s3 /w/mails; rm -rf "$W"' EXIT
IMAGE=jobely-backup:essai
docker build -q -t $IMAGE -f backup/Dockerfile . >/dev/null || exit 1

ok() { if [ "$1" = "$2" ]; then echo "✓ $3"; else echo "✗ $3 (attendu « $2 », obtenu « $1 »)"; FAILED=1; fi; }
fails() { ok "$([ "$1" != 0 ] && echo échec)" échec "$2"; }
has() { if grep -q -- "$2" <<<"$1"; then echo "✓ $3"; else echo "✗ $3 : $1"; FAILED=1; fi; }
owner() { docker run --rm --network "$NET" postgres:18 psql "postgresql://postgres:postgres@localhost:$1" -At -c "$2"; }

docker run --rm $IMAGE age-keygen > "$W/cles/bonne.txt" 2>/dev/null; docker run --rm $IMAGE age-keygen > "$W/cles/autre.txt" 2>/dev/null
chmod 644 "$W"/cles/*
PUBLIC=$(sed -n 's/^# public key: //p' "$W/cles/bonne.txt")
docker run -d --name $ID-s3 --network "$NET" -v "$W/s3:/data" rclone/rclone serve s3 --addr 127.0.0.1:9100 --auth-key essai,essai-secret /data >/dev/null
docker run -d --name $ID-cible --network "$NET" -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=restauree postgres:18 -c port=5433 >/dev/null
docker run -d --name $ID-mail --network "$NET" -v "$W/mails:/m" node:22-slim node -e '
  require("http").createServer((q,r)=>{let b="";q.on("data",c=>b+=c).on("end",()=>{require("fs").appendFileSync("/m/recus",JSON.stringify(JSON.parse(b))+"\n");r.writeHead(201).end("{}")})}).listen(9200,"127.0.0.1")' >/dev/null
owner 5432/$DB "alter role jobly_backup password 'backup-password-0123456789-abcdef'" >/dev/null
until docker exec $ID-cible pg_isready -q -h 127.0.0.1 -p 5433 -d restauree; do sleep 0.3; done

backup() {
  docker run --rm --network "$NET" -e BACKUP_DATABASE_URL=postgresql://jobly_backup:backup-password-0123456789-abcdef@localhost:5432/$DB \
    -e BACKUP_PUBLIC_KEY="$PUBLIC" -e S3_ENDPOINT=http://127.0.0.1:9100 -e S3_REGION=eu -e S3_BUCKET=copies -e S3_ACCESS_KEY=essai -e S3_SECRET_KEY=essai-secret \
    -e BREVO_API_URL=http://127.0.0.1:9200 -e BREVO_API_KEY=x -e EMAIL_SENDER_ADDRESS=jobely@demo.test -e ALERT_EMAIL=alerte@demo.test "$@" $IMAGE backup.sh 2>&1; }
restore() { # restore <clé> <copie>
  docker run --rm --network "$NET" -v "$W/cles:/cles:ro" -v "$W/s3:/s3:ro" -e BACKUP_KEY_FILE="/cles/$1" -e RESTORE_DATABASE_URL=postgresql://postgres:postgres@localhost:5433/restauree \
    -e S3_ENDPOINT=http://127.0.0.1:9100 -e S3_REGION=eu -e S3_BUCKET=copies -e S3_ACCESS_KEY=essai -e S3_SECRET_KEY=essai-secret $IMAGE restore.sh "$2" 2>&1; }
cle() { head -c 32 /dev/zero | tr '\0' "$(printf '\\%03o' "$1")" | base64; } # clés factices des tests : 32 fois le même octet
check() { # check <clé de paie> [base]
  local env=(RESTORE_DATABASE_URL="postgresql://postgres:postgres@localhost:5433/${2:-restauree}" "PAYROLL_ENCRYPTION_KEY=$1"
    "ACCOUNT_ENCRYPTION_KEY=$(cle 5)" "ADMIN_ENCRYPTION_KEY=$(cle 7)")
  if [ "$API" = local ]; then env "${env[@]}" node scripts/check-restore.js 2>&1; return; fi
  docker run --rm --network "$NET" $(printf -- '-e %s ' "${env[@]}") -v "$PWD/migrations:/app/migrations:ro" -v "$PWD/scripts:/app/scripts:ro" "$API" node scripts/check-restore.js 2>&1; }
files() { ls "$W/s3/copies/$1" 2>/dev/null | wc -l | tr -d ' '; }
mails() { cat "$W/mails/recus" 2>/dev/null | wc -l | tr -d ' '; }

echo '--- Sauvegarder'
out=$(backup); has "$out" 'Sauvegarde réussie' 'copie chiffrée envoyée'
ok "$(files quotidien)/$(files mensuel)" 1/1 'une copie quotidienne et la mensuelle du mois'
sleep 1; backup >/dev/null; ok "$(files quotidien)/$(files mensuel)" 2/1 'la mensuelle ne part qu'"'"'une fois'
copy=$(ls "$W/s3/copies/quotidien" | tail -1)
ok "$(head -c 21 "$W/s3/copies/quotidien/$copy")" age-encryption.org/v1 'fichier chiffré'
ok "$(LC_ALL=C grep -c 'platform.company' "$W/s3/copies/quotidien/$copy")" 0 'aucun texte lisible'
ok "$(owner 5432/$DB "select count(*) from platform.backup_run where object_name = 'quotidien/$copy'")" 1 'réussite enregistrée dans la base'
ok "$(mails)" 0 'aucune alerte quand tout va bien'

echo '--- Pannes de la sauvegarde'
out=$(backup -e S3_SECRET_KEY=faux); fails $? 'stockage refusé : échec'; has "$out" 'envoi de la copie quotidienne' 'étape nommée'
ok "$(mails)" 1 'alerte envoyée'; has "$(cat "$W/mails/recus")" 'alerte@demo.test' 'à la bonne adresse'
out=$(backup -e BACKUP_DATABASE_URL=postgresql://inconnu@localhost:5432/$DB); fails $? 'base refusée : échec'; ok "$(files quotidien)" 2 'aucune copie vide'
out=$(backup -e BACKUP_PUBLIC_KEY="AGE-SECRET-KEY-1X"); has "$out" 'jamais la clé secrète' 'clé secrète refusée sur le serveur'
ok "$(grep -cE 'essai-secret|backup-password' <<<"$out")" 0 'aucun secret dans les journaux'

echo '--- Restaurer'
has "$(restore autre.txt dernier)" 'copie illisible' 'mauvaise clé refusée'
head -c 20000 "$W/s3/copies/quotidien/$copy" > "$W/cles/tronquee.age"
has "$(restore bonne.txt /cles/tronquee.age)" 'copie illisible' 'copie incomplète refusée'
ok "$(owner 5433/restauree "select count(*) from pg_namespace where nspname in ('platform','hr')")" 0 'base restée vide'
started=$SECONDS
out=$(restore bonne.txt dernier); has "$out" 'Base restaurée' "dernière copie restaurée ($((SECONDS - started)) s)"
Q="select (select count(*) from platform.company), (select count(*) from hr.employee), (select count(*) from audit.audit_log), (select count(*) from payroll.compensation_arrangement_version), (select count(*) from pg_policies), (select count(*) from pg_trigger where not tgisinternal), (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname not like 'pg_%')"
ok "$(owner 5433/restauree "$Q")" "$(owner 5432/$DB "$Q")" 'mêmes données, règles d'"'"'isolation, déclencheurs et fonctions'
G="select md5(string_agg(x, '|' order by x)) from (select table_schema||table_name||grantee||privilege_type as x from information_schema.role_table_grants where grantee like 'jobly%' union all select proname||coalesce(proacl::text,'') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where nspname not in ('pg_catalog','information_schema','public') union all select r.rolname||m.rolname||a.inherit_option||a.set_option from pg_auth_members a join pg_roles r on r.oid = a.roleid join pg_roles m on m.oid = a.member where m.rolname like 'jobly%') t"
ok "$(owner 5433/restauree "$G")" "$(owner 5432/$DB "$G")" 'mêmes droits pour chaque rôle'
has "$(restore bonne.txt dernier)" 'contient déjà' 'refuse d'"'"'écrire sur une base qui n'"'"'est pas vide'

echo '--- Contrôler la base restaurée'
out=$(check "$(cle 9)"); ok $? 0 'tous les contrôles passent'; echo "$out" | sed 's/^/    /'
out=$(check "$(cle 0)"); ok $? 1 'mauvaise clé de paie : base refusée'; has "$out" 'illisible' 'et la raison est donnée'

docker exec $ID-cible bash -c 'export PGPORT=5433 PGUSER=postgres; createdb vide && { pg_dump -s restauree; pg_dump -a -t public.pgmigrations restauree; } | psql -q -o /dev/null vide' 2>/dev/null
out=$(check "$(cle 9)" vide); fails $? 'base migrée mais vide : refusée'; has "$out" 'aucune entreprise' 'et la raison est donnée'

[ $FAILED = 0 ] && echo 'Essai réussi.' || { echo 'Essai en échec.'; exit 1; }
