-- 0002: the tenant table, the server's list of which companies live where.
--
-- It holds no business data, only a company's isolation tier and the
-- Hyperdrive binding that reaches its database, which is sign-in time
-- information (it is read in the same query as the member's role, on every
-- request). So it sits beside Better Auth's organization and member tables in
-- D1, not in Neon: the router has to know WHICH database to open before it
-- can open one.
--
-- A company with no row here is on the shared tier (binding HYPERDRIVE).
-- An enterprise company gets a row pointing at its own TENANT_DB_<NAME>
-- binding, added by the operator when the company is set up, before any of
-- its data is loaded:
--   INSERT INTO "tenant" ("organizationId", "tier", "databaseBinding")
--   VALUES ('<org id>', 'dedicated', 'TENANT_DB_ENTERPRISE');
create table "tenant" (
  "organizationId" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null check ("tier" in ('shared', 'dedicated')),
  "databaseBinding" text not null,
  "createdAt" date not null default current_timestamp,
  -- Shared means the shared binding; dedicated means a TENANT_DB_ binding.
  check (("tier" = 'shared' and "databaseBinding" = 'HYPERDRIVE')
      or ("tier" = 'dedicated' and "databaseBinding" like 'TENANT\_DB\_%' escape '\'))
);
