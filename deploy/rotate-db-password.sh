#!/usr/bin/env bash
# Axyon: give a database login a new password, in Postgres and in deploy/.env together (for example
# after a suspected leak). Run as root on the server, with the bundled Postgres running:
#
#   sudo deploy/rotate-db-password.sh axyon_api      then: docker compose -f deploy/docker-compose.yml up -d --no-deps api
#   sudo deploy/rotate-db-password.sh axyon_owner    (used by the next migrate run)
#   sudo deploy/rotate-db-password.sh axyon_portal_api    then restart the API, as for axyon_api
#
# The new password (32 random bytes, hex) never appears on a command line, in sudo's log or in shell
# history: it is made from /dev/urandom through a pipe, written into deploy/.env with the shell's own
# printf, and sent to Postgres on psql's standard input. Postgres is changed first; if that fails,
# deploy/.env is left as it was.
#
#   AXYON_ENV_FILE  the env file (default: deploy/.env next to this script)
set -Eeuo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
env_file=${AXYON_ENV_FILE:-$here/.env}
die() {
  printf 'rotate-db-password: %s\n' "$*" >&2
  exit 1
}

case "${1-}" in
  axyon_api) key=AXYON_API_DB_PASSWORD ;;
  axyon_owner) key=AXYON_OWNER_DB_PASSWORD ;;
  axyon_portal_api) key=AXYON_PORTAL_DB_PASSWORD ;;
  *) die "say which login: axyon_api, axyon_owner or axyon_portal_api." ;;
esac
role=$1
if [[ $EUID -ne 0 && -z "${AXYON_ENV_FILE:-}" ]]; then die "run it as root: sudo deploy/rotate-db-password.sh $role"; fi
[[ -w "$env_file" ]] || die "cannot write $env_file."

password=$(od -An -v -tx1 -N32 /dev/urandom | tr -d ' \n')
[[ "$password" =~ ^[0-9a-f]{64}$ ]] || die "could not make a password. Nothing was changed."

# Hex only, so it needs no quoting inside the SQL literal.
printf "alter role %s password '%s';\n" "$role" "$password" |
  docker compose -f "$here/docker-compose.yml" exec -T postgres psql --username=postgres --dbname=axyon \
    --no-psqlrc --quiet -v ON_ERROR_STOP=1 >/dev/null ||
  die "Postgres did not take the new password. Nothing was changed."

tmp=$(mktemp "$env_file.XXXXXX")
trap 'rm -f "$tmp"' EXIT
found=false
while IFS= read -r line || [[ -n "$line" ]]; do
  if [[ "$line" == "$key="* ]]; then
    printf '%s=%s\n' "$key" "$password" >>"$tmp"
    found=true
  else
    printf '%s\n' "$line" >>"$tmp"
  fi
done <"$env_file"
$found || printf '%s=%s\n' "$key" "$password" >>"$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$env_file"
trap - EXIT

printf 'New password set for %s, in Postgres and in %s.\n' "$role" "$env_file"
if [[ "$role" != axyon_owner ]]; then
  printf 'Now restart the API with it: docker compose -f deploy/docker-compose.yml up -d --no-deps api\n'
else
  printf 'The next migrate run uses it (docker compose -f deploy/docker-compose.yml up -d).\n'
fi
