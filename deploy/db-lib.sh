# shellcheck shell=bash
# Axyon: what the scripts that change database logins share (db-logins.sh, rotate-db-password.sh). Sourced,
# never run. The script that sources it sets `here`, `env_file` and `die`.
#
# No password is ever an argument, printed, or written to a log. PostgreSQL writes a statement that fails to its
# log whole, `alter role … password '…'` included, so each one runs in a transaction that has switched that
# off (set_password). Only the administrator may, and this is the administrator, inside the container.

# The API's logins, and the line of deploy/.env that holds each one's password. As packages/api/src/db-logins.ts
# has them (held to it by test/db-logins.test.ts).
declare -A LOGIN_PASSWORDS=(
  [axyon_api]=AXYON_API_DB_PASSWORD
  [axyon_system_api]=AXYON_SYSTEM_DB_PASSWORD
  [axyon_auth_api]=AXYON_AUTH_DB_PASSWORD
  [axyon_public_api]=AXYON_PUBLIC_DB_PASSWORD
  [axyon_worker_api]=AXYON_WORKER_DB_PASSWORD
  [axyon_joining_api]=AXYON_JOINING_DB_PASSWORD
)

# SQL from standard input, as the administrator, in the bundled Postgres. From the host's own file and never by a
# path inside the container: a file bound into a container stays the one it was started with when git replaces it.
# `env -u`: the container still holds the passwords it was first started with, and bootstrap.sql would set one again.
admin_sql() {
  docker compose -f "$here/docker-compose.yml" exec -T postgres \
    env -u AXYON_OWNER_DB_PASSWORD -u AXYON_API_DB_PASSWORD \
    psql --username=postgres --dbname=axyon --no-psqlrc --quiet --tuples-only --no-align -v ON_ERROR_STOP=1 -v VERBOSITY=terse
}

# A setting's value in the env file: its last line, without quotes. Empty if there is none.
env_value() {
  local line value=''
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" == "$1="* ]] && value=${line#"$1="}
  done <"$env_file"
  value=${value%$'\r'}
  value=${value#\"} && value=${value%\"}
  value=${value#\'} && value=${value%\'}
  printf '%s' "$value"
}

# Write one setting into the env file: over its line, or as a new one. The file stays readable by root alone.
set_env_value() {
  local key=$1 value=$2 line found=false tmp
  tmp=$(mktemp "$env_file.XXXXXX")
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "$key="* ]]; then
      printf '%s=%s\n' "$key" "$value" >>"$tmp"
      found=true
    else
      printf '%s\n' "$line" >>"$tmp"
    fi
  done <"$env_file"
  $found || printf '%s=%s\n' "$key" "$value" >>"$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$env_file"
}

# Give a login its password. Letters, digits and - . _ ~ only, so it needs no quoting, here or in an address.
set_password() {
  local role=$1 password=$2
  [[ "$password" =~ ^[A-Za-z0-9._~-]{24,}$ ]] || return 3
  printf "begin;\nset local log_min_error_statement = 'panic';\nset local log_statement = 'none';\nset local log_min_duration_statement = -1;\nalter role %s password '%s';\ncommit;\n" "$role" "$password" |
    admin_sql >/dev/null
}
