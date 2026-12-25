# Stockage compatible S3. Les identifiants passent par l'entrée de curl, jamais par ses arguments (visibles dans la liste des processus).
s3_curl() {
  curl --silent --show-error --fail --retry 3 --retry-delay 5 --connect-timeout 20 --max-time 1800 \
    --aws-sigv4 "aws:amz:${S3_REGION}:s3" -K <(printf 'user = "%s:%s"\n' "$S3_ACCESS_KEY" "$S3_SECRET_KEY") "$@"
}

# s3_put <fichier> <nom> : le serveur refuse un contenu qui ne correspond pas aux empreintes. 5 Go au plus par envoi.
s3_put() {
  s3_curl -o /dev/null -T "$1" -H "x-amz-content-sha256: $(sha256sum "$1" | cut -d' ' -f1)" \
    -H "Content-MD5: $(openssl dgst -md5 -binary "$1" | base64)" -H 'Content-Type: application/octet-stream' "$S3_ENDPOINT/$S3_BUCKET/$2"
}

s3_get() { s3_curl -o "$2" "$S3_ENDPOINT/$S3_BUCKET/$1"; }

# s3_list <préfixe> : « nom taille », un par ligne, du plus ancien au plus récent (la date est dans le nom).
s3_list() {
  local xml
  xml=$(s3_curl "$S3_ENDPOINT/$S3_BUCKET?list-type=2&prefix=${1//\//%2F}") || return 1
  tr -d '\n' <<<"$xml" | sed 's/<Contents>/\n&/g' \
    | sed -nE 's/.*<Contents>.*<Key>([^<]+)<\/Key>.*<Size>([0-9]+)<\/Size>.*/\1 \2/p' | sort
}
