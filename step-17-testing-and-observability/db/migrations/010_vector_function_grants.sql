-- 010: let the connector use pgvector's functions.
--
-- Migration 005 turned off the default EXECUTE right on new functions
-- (ALTER DEFAULT PRIVILEGES ... REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC), so
-- that a function added later is never callable by the connector by
-- accident. pgvector is made of functions too: the vector type's input
-- function and the <=> operator are functions. Where the owner role itself
-- ran CREATE EXTENSION in migration 008 (a superuser owner, as in CI), those
-- functions were created without EXECUTE for anyone, and every search as
-- stockroom_app failed with "permission denied for function vector".
-- (On Neon the extension is installed with higher rights, so the default
-- didn't apply and the functions kept EXECUTE for PUBLIC; this migration
-- changes nothing there.)
--
-- The fix grants EXECUTE on exactly the extension's own functions, found
-- from the catalog, and nothing else: no other function becomes callable.
-- Migration 008 is not edited, because a migration that has already run must
-- never change; a new numbered file fixes it.

DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure
      FROM pg_proc p
      JOIN pg_depend d ON d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      JOIN pg_extension e ON e.oid = d.refobjid
     WHERE e.extname = 'vector'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO stockroom_app', f);
  END LOOP;
END
$$;
