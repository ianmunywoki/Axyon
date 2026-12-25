-- Axyon: the role deploy/restore.sh restores backups as. Run once by a superuser, after
-- bootstrap.sql (the bundled Postgres runs both on its first start). Safe to run again.
--
--   axyon_restore  LOGIN but with no password, so it can sign in only over the Postgres container's
--                  own socket, never over the network. Not a superuser: a restore as this role can't
--                  run programs, read the server's files or change other roles, so neither can a
--                  forged or damaged backup. BYPASSRLS, to read back every company's rows when
--                  checking a restored copy (row-level security is forced on Axyon's tables). A
--                  member of axyon_owner, to create the schema's objects and hand them over to it, and
--                  of axyon_portal_reader, which owns the client portal's functions (0074): only with its
--                  rights can a restore close those functions to everybody else again. PostgreSQL
--                  only warns otherwise, and leaves them open.
--
-- Creating a BYPASSRLS role needs a superuser. On a managed Postgres where that isn't possible,
-- restore with the provider's own tools instead, and run the checks in docs/DEPLOY.md by hand.

\set ON_ERROR_STOP on

select 'create role axyon_restore login bypassrls'
 where not exists (select from pg_roles where rolname = 'axyon_restore') \gexec
alter role axyon_restore login bypassrls nosuperuser nocreatedb nocreaterole noreplication password null;

select current_setting('server_version_num')::int >= 160000 as pg16 \gset
\if :pg16
grant axyon_owner to axyon_restore with inherit true, set true;
grant axyon_portal_reader to axyon_restore with inherit true, set true;
\else
grant axyon_owner to axyon_restore;
grant axyon_portal_reader to axyon_restore;
\endif
