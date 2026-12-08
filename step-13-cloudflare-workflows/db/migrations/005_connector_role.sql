-- 005: the connector role, the least-privileged role the Worker connects as.
--
-- Two roles from now on:
-- - the OWNER role (neondb_owner on Neon) owns the tables and runs these
--   migrations and the seed script. The Worker never uses it.
-- - stockroom_app, the CONNECTOR role, is the only role Hyperdrive logs in
--   as. It can read and write business rows, and nothing else: it can't
--   create, alter or drop a table, can't read schema_migrations, and has no
--   BYPASSRLS, so row-level security (migration 006) always applies to it.
--
-- Why in SQL and not in the Neon console: a role made in the console or the
-- API joins neon_superuser and gets BYPASSRLS, which skips every policy.
-- A role created here gets only what we grant below.
--
-- The role has no password yet, because a password must never be committed.
-- Set one with `npm run db:app-password` (scripts/app-password.ts) on each
-- branch the Worker connects to.
--
-- Roles belong to the whole Postgres server, not to one database, so the
-- role may already exist (another test database on the same server, or a
-- branch made from one that has it). Then it's left as it is.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
      CONNECTION LIMIT 50;
  END IF;
END
$$;

-- Reach the two schemas, but create nothing in them.
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;

-- The business tables: read and write rows. No TRUNCATE (row-level security
-- doesn't apply to TRUNCATE, so it would empty every company's rows at once),
-- no REFERENCES and no TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE
   ON customers, categories, products, orders, order_items
   TO stockroom_app;

-- compare_designs reads the old flat sheet. The other staging tables are
-- history the tools never read, so the connector can't see them at all.
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- The owner may not TRUNCATE either: a slip in a script would wipe every
-- company. (Owners can grant themselves the right back, which is a
-- deliberate act, not an accident.)
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC, CURRENT_USER;

-- Functions are callable by everyone by default. Turn that off for new
-- functions, so a SECURITY DEFINER function added later (which runs with its
-- owner's rights and can skip row-level security) isn't reachable by the
-- connector unless someone grants it on purpose.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
