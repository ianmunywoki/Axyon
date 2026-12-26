-- Axyon: the two roles for backups: one makes them, one restores them. Run by a superuser, after
-- bootstrap.sql (the bundled Postgres runs both on its first start). Safe to run again.
--
--   axyon_backup   LOGIN but with no password, so it can sign in only over the Postgres container's own
--                  socket, never over the network: deploy/backup.sh dumps as it. It may read everything and
--                  write nothing: not a row, not a file, and it can't run a program. BYPASSRLS, because
--                  row-level security is forced on Axyon's tables and pg_dump stops without it.
--   axyon_restore  LOGIN but with no password, so it can sign in only over the Postgres container's
--                  own socket, never over the network. Not a superuser: a restore as this role can't
--                  run programs, read the server's files or change other roles, so neither can a
--                  forged or damaged backup. BYPASSRLS, to read back every company's rows when
--                  checking a restored copy (row-level security is forced on Axyon's tables). A
--                  member of axyon_owner, to create the schema's objects and hand them over to it.
--
-- Whoever reaches that socket can be the administrator too: both are a guard against a mistake, not against
-- someone on the server. Creating a BYPASSRLS role needs a superuser. On a managed Postgres where that isn't possible,
-- restore with the provider's own tools instead, and run the checks in docs/DEPLOY.md by hand.

\set ON_ERROR_STOP on

select 'create role axyon_restore login bypassrls'
 where not exists (select from pg_roles where rolname = 'axyon_restore') \gexec
alter role axyon_restore login bypassrls nosuperuser nocreatedb nocreaterole noreplication password null;

select current_setting('server_version_num')::int >= 160000 as pg16 \gset
\if :pg16
grant axyon_owner to axyon_restore with inherit true, set true;
\else
grant axyon_owner to axyon_restore;
\endif

select 'create role axyon_backup login bypassrls'
 where not exists (select from pg_roles where rolname = 'axyon_backup') \gexec
alter role axyon_backup login bypassrls nosuperuser nocreatedb nocreaterole noreplication password null;
alter role axyon_backup set default_transaction_read_only = on;
grant pg_read_all_data to axyon_backup;
select format('grant connect on database %I to axyon_backup', current_database()) \gexec
