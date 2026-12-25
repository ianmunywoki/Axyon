#!/usr/bin/env bash
# Axyon restore, used for the restore drill and for disaster recovery (docs/DEPLOY.md).
#
#   deploy/restore.sh --signer SIGNING.pub --identity KEY_FILE [--into DATABASE] BACKUP.dump.age
#   deploy/restore.sh --signer SIGNING.pub --verify-only BACKUP.dump.age
#   age -d -i KEY_FILE BACKUP.dump.age | deploy/restore.sh --signer SIGNING.pub --manifest BACKUP.dump.age.manifest [--into DATABASE] -
#   age -d -i KEY_FILE BACKUP.dump.age | deploy/restore.sh --sha256 DUMP_SHA256 [--into DATABASE] -   (DUMP_SHA256 from --verify-only)
#
# First the backup is checked: its manifest must carry a valid signature from the backup signing key
# (SIGNING.pub, kept offline), and the file must match the size and SHA-256 in it. A backup that
# fails is refused before anything is decrypted. (--unverified skips this, for a backup you made
# yourself by other means; never for one from the backup store.)
#
# Then it is restored into the bundled Postgres (the postgres service of deploy/docker-compose.yml on
# this machine), into DATABASE (default axyon_restore_check), which must not exist yet or must be
# empty: this never writes over data. pg_restore runs as axyon_restore, an ordinary role (not a
# superuser), so a backup can't run anything a superuser could. Then the copy is checked, as that
# role: the migrations and the tables with forced row-level security match the manifest, everything
# belongs to axyon_owner (the client portal's functions to axyon_portal_reader, and closed to everybody
# else), and every journal entry balances. Exits non-zero if anything is wrong.
#
# The third form keeps the private key on your own machine and sends only the decrypted stream (for
# example over ssh), with the manifest and its .sig copied beside it; the stream is held encrypted to
# a one-off key in memory until its SHA-256 matches the signed manifest, and only then restored.
#
# Disaster recovery onto a new server: start only postgres (it creates the roles and an empty axyon
# database), restore with --into axyon, then start everything. AXYON_SECRET_KEY must be the original
# one, or nobody can finish signing in and payment keys can't be opened.
set -Eeuo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() {
  log "RESTORE FAILED: $*" >&2
  exit 1
}
usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"; }

identity='' signer='' manifest='' expected_dump='' target=axyon_restore_check source='' verify_only=false unverified=false
while (($#)); do
  case $1 in
    --identity | --signer | --manifest | --into | --sha256)
      (($# >= 2)) || die "$1 needs a value."
      case $1 in
        --identity) identity=$2 ;;
        --signer) signer=$2 ;;
        --manifest) manifest=$2 ;;
        --into) target=$2 ;;
        --sha256) expected_dump=$2 ;;
      esac
      shift 2
      ;;
    --verify-only) verify_only=true && shift ;;
    --unverified) unverified=true && shift ;;
    -h | --help) usage && exit 0 ;;
    -) source=- && shift ;;
    -*) die "unknown option $1 (see --help)." ;;
    *)
      [[ -z "$source" ]] || die "give one backup file."
      source=$1
      shift
      ;;
  esac
done
[[ -n "$source" ]] || {
  usage >&2
  exit 2
}
[[ "$target" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || die "the database name must be lower-case letters, digits and _ (got \"$target\")."
[[ "$target" != postgres && "$target" != template0 && "$target" != template1 ]] || die "refusing to restore into $target."
[[ -z "$expected_dump" || "$expected_dump" =~ ^[0-9a-f]{64}$ ]] || die "--sha256 must be 64 hex characters."
for tool in age openssl sha256sum; do command -v "$tool" >/dev/null || die "$tool is not installed."; done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# ------------------------------------------------------------------ is it ours?
field() { awk -v k="$1" '$1 == k { print $2; exit }' "$manifest"; }
expected_migrations='' expected_rls=''
if [[ "$source" != - && -z "$manifest" ]]; then manifest="$source.manifest"; fi
if $unverified; then
  log "WARNING: --unverified: the backup's signature is not checked."
  manifest=''
elif [[ "$source" == - && -z "$manifest" && -n "$expected_dump" ]]; then
  # Checked elsewhere with --verify-only, which printed this SHA-256 of the dump inside.
  log "Checking what arrives against --sha256 (from a signed manifest verified with --verify-only)."
else
  [[ -n "$signer" ]] || die "--signer SIGNING.pub (the backup signing key's public half, kept offline) is needed to check the backup. (--unverified skips the check.)"
  [[ -r "$signer" ]] || die "cannot read $signer."
  [[ -r "$manifest" && -r "$manifest.sig" ]] || die "$manifest and $manifest.sig are needed beside the backup."
  openssl pkeyutl -verify -pubin -rawin -inkey "$signer" -in "$manifest" -sigfile "$manifest.sig" >/dev/null 2>&1 ||
    die "the manifest's signature does not match the signing key: this backup was not made by the server (or was changed). Do not restore it."
  [[ "$(head -n 1 "$manifest")" == 'axyon-backup-manifest 1' ]] || die "$manifest is not an Axyon backup manifest."
  expected_migrations=$(field migrations)
  expected_rls=$(field rls-forced-tables)
  [[ -n "$expected_dump" ]] || expected_dump=$(field dump-sha256)
  if [[ "$source" != - ]]; then
    [[ -r "$source" ]] || die "cannot read $source."
    [[ "$(field file)" == "$(basename "$source")" ]] || die "the manifest is for $(field file), not $(basename "$source")."
    [[ "$(stat -c %s "$source")" == "$(field bytes)" ]] || die "$source is not the size its manifest says: damaged or replaced."
    read -r actual _ < <(sha256sum "$source")
    [[ "$actual" == "$(field sha256)" ]] || die "$source does not match the SHA-256 in its signed manifest: damaged or replaced."
  fi
  log "Signature and checksum verified: $(field file), made $(field created), $(field migrations) migrations (newest $(field newest-migration))."
fi
if $verify_only; then
  [[ -n "$manifest" ]] || die "--verify-only needs the signature check."
  log "The dump inside has SHA-256 $(field dump-sha256)."
  exit 0
fi

# ------------------------------------------------------------------ the stream to restore
if [[ "$source" == - ]]; then
  [[ -z "$identity" ]] || die "with - the backup arrives already decrypted: leave out --identity."
  [[ ! -t 0 ]] || die "nothing is being piped in."
  [[ -n "$expected_dump" ]] || $unverified || die "with - the signed manifest (--manifest) is needed, to check what arrives."
  # Hold what arrives encrypted to a one-off key kept in memory, hashing it on the way, so nothing is
  # restored (and nothing readable touches the disk) until it is known to be the signed dump.
  keydir=$(mktemp -d -p /dev/shm 2>/dev/null || mktemp -d)
  trap 'rm -rf "$work" "$keydir"' EXIT
  age-keygen -o "$keydir/key" 2>/dev/null
  mkfifo "$work/in"
  sha256sum <"$work/in" >"$work/in.sha256" &
  hasher=$!
  tee "$work/in" | age --encrypt --recipient "$(age-keygen -y "$keydir/key")" --output "$work/held.age" || die "could not read what was piped in."
  wait "$hasher"
  read -r arrived _ <"$work/in.sha256"
  if [[ -n "$expected_dump" ]]; then
    [[ "$arrived" == "$expected_dump" ]] || die "what arrived (SHA-256 $arrived) is not the dump in the signed manifest. Nothing was restored."
    log "What arrived matches the signed manifest."
  fi
  feed() { age --decrypt --identity "$keydir/key" "$work/held.age"; }
else
  [[ -n "$identity" ]] || die "--identity KEY_FILE is needed to decrypt $source."
  [[ -r "$identity" ]] || die "cannot read the key file $identity."
  feed() { age --decrypt --identity "$identity" "$source"; }
fi

# ------------------------------------------------------------------ restore
compose=(docker compose -f "$here/docker-compose.yml")
# As the administrator: only fixed statements (roles, creating the empty database, grants).
admin() {
  local db=$1
  shift
  "${compose[@]}" exec -T postgres psql --username=postgres --no-password --no-psqlrc --quiet \
    --tuples-only --no-align -v ON_ERROR_STOP=1 --dbname="$db" "$@"
}
# As axyon_restore: anything that touches what the backup contains.
restorer() {
  "${compose[@]}" exec -T postgres psql --username=axyon_restore --no-password --no-psqlrc --quiet \
    --tuples-only --no-align -v ON_ERROR_STOP=1 --dbname="$target" "$@"
}

roles=$(admin postgres -c "select count(*) from pg_roles where rolname in ('axyon_owner', 'axyon_api', 'axyon_app', 'axyon_auth', 'axyon_provisioner', 'axyon_public', 'axyon_worker', 'axyon_portal', 'axyon_portal_reader', 'axyon_portal_api', 'axyon_restore')") ||
  die "could not reach the postgres service. Start it first: docker compose -f deploy/docker-compose.yml up -d postgres"
[[ "$roles" == 11 ]] || die "the Axyon roles (axyon_worker, the client portal's three and axyon_restore included) are missing from this Postgres. Run deploy/postgres/bootstrap.sql and restore-role.sql first (the bundled Postgres does both on its first start; on one made before one of them existed, run both again)."

if [[ "$(admin postgres -c "select count(*) from pg_database where datname = '$target'")" == 1 ]]; then
  tables=$(admin "$target" -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public'")
  [[ "$tables" == 0 ]] || die "database $target already has tables. Refusing to restore over it: pick another name, or drop it yourself if you are sure."
else
  admin postgres -c "create database \"$target\"" >/dev/null
fi
admin "$target" -c "alter schema public owner to axyon_owner" -c "revoke create on schema public from public" >/dev/null
admin postgres -c "revoke all on database \"$target\" from public" -c "grant connect on database \"$target\" to axyon_owner, axyon_api, axyon_portal_api, axyon_restore" >/dev/null
# The client portal's functions belong to a role of their own (migration 0074). PostgreSQL hands one over
# only to a role that may create in the schema: for the length of the restore, and never after it.
admin "$target" -c "grant create on schema public to axyon_portal_reader" >/dev/null
close_reader() { admin "$target" -c "revoke create on schema public from axyon_portal_reader" >/dev/null; }

log "Restoring into database $target, as axyon_restore …"
SECONDS=0
feed | "${compose[@]}" exec -T postgres pg_restore --username=axyon_restore --no-password --dbname="$target" \
  --exit-on-error --single-transaction || {
  close_reader || true
  die "pg_restore failed (see above). It ran as one transaction, so nothing was kept in $target."
}
took=$SECONDS
close_reader || die "could not take back the right to create that axyon_portal_reader had during the restore. Do it by hand in $target: revoke create on schema public from axyon_portal_reader;"

# ------------------------------------------------------------------ check the copy
migrations=$(restorer -c "select count(*) || ' ' || coalesce(max(name), 'none') from axyon_schema_migrations") ||
  die "the restored database has no migration record (axyon_schema_migrations): not a backup of an Axyon production database."
rls=$(restorer -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and c.relforcerowsecurity")
strangers=$(restorer -c "select count(*) from (
    select c.relowner as o from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public'
    union all select p.proowner from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public') x
  where o <> 'axyon_owner'::regrole")
strangers=$((strangers - $(restorer -c "select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proowner = 'axyon_portal_reader'::regrole and p.proname like 'portal\\_%'")))
# A function with its owner's rights that everybody may call: a restore without the reader's rights leaves
# the portal's functions so, and PostgreSQL only warns.
wide_open=$(restorer -c "select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and (p.prosecdef or p.proowner = 'axyon_portal_reader'::regrole)
  and p.prorettype <> 'trigger'::regtype and exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0)")
counts=$(restorer -c "select (select count(*) from companies) || ' companies, ' || (select count(*) from users) || ' people, ' ||
  (select count(*) from invoices) || ' invoices, ' || (select count(*) from journal_entries) || ' journal entries'")
unbalanced=$(restorer -c "select count(*) from (select entry_id from journal_lines group by entry_id having sum(debit_minor) <> sum(credit_minor)) as x")
if [[ "$target" != axyon ]]; then admin postgres -c "revoke connect on database \"$target\" from axyon_restore" >/dev/null || true; fi

log "Restored in ${took}s. Migrations: ${migrations% *} (newest ${migrations#* }). Tables with forced row-level security: $rls. Contents: $counts."
[[ "$strangers" == 0 ]] || die "$strangers objects in the restored schema don't belong to axyon_owner."
[[ "$wide_open" == 0 ]] || die "$wide_open functions that run with their owner's rights can be called by everybody in the restored copy. Run restore-role.sql again and restore once more."
[[ -z "$expected_migrations" || "${migrations% *}" == "$expected_migrations" ]] || die "the copy has ${migrations% *} migrations; the manifest says $expected_migrations."
[[ -z "$expected_rls" || "$rls" == "$expected_rls" ]] || die "the copy has $rls tables with forced row-level security; the manifest says $expected_rls."
[[ "$unbalanced" == 0 ]] || die "$unbalanced journal entries don't balance in the restored copy."
log "Everything belongs to its owner, the schema matches the manifest, and every journal entry balances. Restore check passed."
if [[ "$target" == axyon ]]; then
  admin postgres -c "revoke connect on database axyon from axyon_restore" >/dev/null || true
else
  log "When you have finished looking: docker compose -f deploy/docker-compose.yml exec postgres dropdb --username=postgres $target"
fi
