#!/usr/bin/env bash
# Axyon: the API's database logins, one for each kind of work (docs/DEPLOY.md, "Database roles" and
# "Updating"). Run as root on the server, with the bundled Postgres running:
#
#   sudo deploy/db-logins.sh --make       make every login that is missing, give each its password from
#                                         deploy/.env, and leave the API enough connections. The API that is
#                                         running isn't touched. On a new server, and before an update.
#   sudo deploy/db-logins.sh --separate   each login keeps its own role and no other. The API must be stopped.
#   sudo deploy/db-logins.sh --rejoin     back to one login for everything, before going back to a version from
#                                         before separate logins. The API must be stopped.
#   sudo deploy/db-logins.sh --check      say what each login may take, and exit 1 if any may take more or less.
#
# Each is safe to run again. deploy/gen-secrets.sh makes the passwords first. The SQL is in deploy/postgres/,
# for a managed Postgres too: bootstrap.sql, separate-logins.sql, rejoin-logins.sql, check-logins.sql.
#
#   AXYON_ENV_FILE  the env file (default: deploy/.env next to this script)
set -Eeuo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
env_file=${AXYON_ENV_FILE:-$here/.env}
die() {
  printf 'db-logins: %s\n' "$*" >&2
  exit 1
}
# shellcheck source=deploy/db-lib.sh
source "$here/db-lib.sh"

(($# == 1)) || die "say what to do: --make, --separate, --rejoin or --check."
if [[ $EUID -ne 0 && -z "${AXYON_ENV_FILE:-}" ]]; then die "run it as root: sudo deploy/db-logins.sh $1"; fi
[[ -r "$env_file" ]] || die "cannot read $env_file. Make it with: sudo deploy/gen-secrets.sh"

# The most connections the API opens unless deploy/.env says otherwise (db-logins.ts, DEFAULT_DB_CONNECTIONS).
CONNECTIONS=15

api_stopped() {
  local running
  running=$(docker compose -f "$here/docker-compose.yml" ps --status running --quiet api) || die "could not ask Docker whether the API is running. Nothing was changed."
  [[ -z "$running" ]] || die "the API is running. Stop it first: docker compose -f deploy/docker-compose.yml stop api. Nothing was changed."
}

check() {
  local wrong strays
  wrong=$(admin_sql <"$here/postgres/check-logins.sql") || die "could not ask the database."
  # The two that sign in over the container's own socket have no password, so that nobody can over the network.
  strays=$(admin_sql <<<"select rolname || ' has a password, and must have none. Run: alter role ' || rolname || ' password null;' from pg_authid where rolname in ('axyon_backup', 'axyon_restore') and rolpassword is not null order by 1;") || die "could not ask the database."
  if [[ -n "$wrong$strays" ]]; then
    printf '%s\n' "$wrong" "$strays" | sed '/^$/d; s/^/  - /' >&2
    return 1
  fi
  admin_sql <<<"select m.rolname || ' takes ' || string_agg(r.rolname, ', ' order by r.rolname) from pg_auth_members a join pg_roles r on r.oid = a.roleid join pg_roles m on m.oid = a.member where a.set_option and m.rolname like 'axyon\\_%\\_api' or a.set_option and m.rolname = 'axyon_api' group by m.rolname order by m.rolname;"
}

case $1 in
  --make)
    for role in "${!LOGIN_PASSWORDS[@]}"; do
      [[ "$(env_value "${LOGIN_PASSWORDS[$role]}")" =~ ^[A-Za-z0-9._~-]{24,}$ ]] ||
        die "${LOGIN_PASSWORDS[$role]} is missing in $env_file, or can't be used in an address. Run: sudo deploy/gen-secrets.sh. Nothing was changed."
    done
    admin_sql <"$here/postgres/bootstrap.sql" >/dev/null || die "bootstrap.sql failed (see above)."
    admin_sql <"$here/postgres/restore-role.sql" >/dev/null || die "restore-role.sql failed (see above)."
    for role in "${!LOGIN_PASSWORDS[@]}"; do
      set_password "$role" "$(env_value "${LOGIN_PASSWORDS[$role]}")" || die "Postgres did not take the password of $role. Run this again."
    done
    printf 'Made, each with its password from %s: %s\n' "$env_file" "$(printf '%s\n' "${!LOGIN_PASSWORDS[@]}" | sort | paste -sd' ')"
    # Raised where it is too low for every login to have its share, and never lowered.
    connections=$(env_value AXYON_DB_CONNECTIONS)
    if [[ ! "$connections" =~ ^[0-9]{1,3}$ ]] || ((10#$connections < CONNECTIONS)); then
      set_env_value AXYON_DB_CONNECTIONS "$CONNECTIONS"
      printf 'AXYON_DB_CONNECTIONS is now %s (it was %s).\n' "$CONNECTIONS" "${connections:-not set}"
    fi
    if check >/dev/null 2>&1; then
      printf 'Every login may take its own role and no other.\n'
    else
      printf 'axyon_api may still take every role, so the version that is running carries on. Once the API is stopped: sudo deploy/db-logins.sh --separate\n'
    fi
    ;;
  --separate)
    api_stopped
    admin_sql <"$here/postgres/separate-logins.sql" >/dev/null || die "separate-logins.sql failed (see above). It is one transaction, so nothing was changed. Were the logins made (--make)?"
    check || die "the logins are not as they should be (above)."
    ;;
  --rejoin)
    api_stopped
    admin_sql <"$here/postgres/rejoin-logins.sql" >/dev/null || die "rejoin-logins.sql failed (see above). It is one transaction, so nothing was changed."
    printf 'axyon_api may take every role again, and the other logins are shut. Now check out the older version and start it.\n'
    ;;
  --check)
    check || die "the logins are not as they should be (above)."
    ;;
  *) die "say what to do: --make, --separate, --rejoin or --check." ;;
esac
