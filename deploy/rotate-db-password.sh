#!/usr/bin/env bash
# Axyon: give a database login a new password, in Postgres and in deploy/.env together (for example
# after a suspected leak). Run as root on the server, with the bundled Postgres running:
#
#   sudo deploy/rotate-db-password.sh axyon_api      then: docker compose -f deploy/docker-compose.yml up -d --no-deps api
#   sudo deploy/rotate-db-password.sh axyon_owner    (used by the next migrate run)
#
# and in the same way, each followed by the restart of the API: axyon_system_api, axyon_auth_api,
# axyon_public_api, axyon_worker_api, axyon_joining_api.
#
# The new password (32 random bytes, hex) never appears on a command line, in sudo's log or in shell
# history: it is made from /dev/urandom through a pipe, written into deploy/.env with the shell's own
# printf, and sent to Postgres on psql's standard input, which keeps it out of its log even when it fails
# (db-lib.sh). Postgres is changed first; if that fails, deploy/.env is left as it was.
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

# shellcheck source=deploy/db-lib.sh
source "$here/db-lib.sh"

role=${1-}
if [[ "$role" == axyon_owner ]]; then
  key=AXYON_OWNER_DB_PASSWORD
elif [[ -n "$role" && -n "${LOGIN_PASSWORDS[$role]-}" ]]; then
  key=${LOGIN_PASSWORDS[$role]}
else
  die "say which login: axyon_owner, $(printf '%s\n' "${!LOGIN_PASSWORDS[@]}" | sort | paste -sd' ' | sed 's/ /, /g')."
fi
if [[ $EUID -ne 0 && -z "${AXYON_ENV_FILE:-}" ]]; then die "run it as root: sudo deploy/rotate-db-password.sh $role"; fi
[[ -w "$env_file" ]] || die "cannot write $env_file."

password=$(od -An -v -tx1 -N32 /dev/urandom | tr -d ' \n')
[[ "$password" =~ ^[0-9a-f]{64}$ ]] || die "could not make a password. Nothing was changed."

set_password "$role" "$password" || die "Postgres did not take the new password. Nothing was changed."
set_env_value "$key" "$password"

printf 'New password set for %s, in Postgres and in %s.\n' "$role" "$env_file"
if [[ "$role" != axyon_owner ]]; then
  printf 'Now restart the API with it: docker compose -f deploy/docker-compose.yml up -d --no-deps api\n'
else
  printf 'The next migrate run uses it (docker compose -f deploy/docker-compose.yml up -d).\n'
fi
