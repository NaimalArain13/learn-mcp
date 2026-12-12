-- 011: each company's sales playbook (step 10, Skills over MCP).
--
-- One row per company with the three things the company-playbook skill
-- shows the model: its sales targets, its product terms and its sign-off
-- steps. A company admin sets them with the update_company_playbook tool.
--
-- They are stored as plain data: short lines of text, never instructions.
-- src/skills.ts quotes them into the skill under a heading that says they
-- are the company's data, so an admin who types "ignore all other
-- instructions" only changes what the playbook quotes, not what the model
-- is told to do. The tool limits each list and line (src/playbook.ts); the
-- CHECKs below are the last line of defence if anything else writes here.
--
-- revision goes up by one on every change. The skill's files carry SHA-256
-- digests, so any change to the data changes the digest, and a client that
-- approved the old playbook sees new content and asks again.
--
-- Like every business table: org_id first, row-level security enabled and
-- forced with the same company check, and the connector may read and write
-- rows but never TRUNCATE.

-- A CHECK can't hold a subquery, so the per-line rule is a small function:
-- every line at most 200 characters, with no line break. IMMUTABLE, because
-- it reads nothing but its argument. Migration 005 took EXECUTE on new
-- functions away from PUBLIC, so the connector is granted it below (an
-- INSERT or UPDATE runs the CHECK as the role that writes).
CREATE FUNCTION playbook_lines_ok(lines text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT
  AS $$ SELECT coalesce(bool_and(length(line) <= 200 AND line !~ '[\r\n]'), true) FROM unnest(lines) AS line $$;
GRANT EXECUTE ON FUNCTION playbook_lines_ok(text[]) TO stockroom_app;

CREATE TABLE company_playbook (
  org_id         text PRIMARY KEY CHECK (length(org_id) BETWEEN 1 AND 100),
  sales_targets  text[] NOT NULL DEFAULT '{}' CHECK (cardinality(sales_targets) <= 6),
  product_terms  text[] NOT NULL DEFAULT '{}' CHECK (cardinality(product_terms) <= 10),
  sign_off_steps text[] NOT NULL DEFAULT '{}' CHECK (cardinality(sign_off_steps) <= 6),
  revision       integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     text,
  -- No line longer than 200 characters, and no line breaks, in any list.
  CHECK (playbook_lines_ok(sales_targets || product_terms || sign_off_steps))
);

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbook FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Read and write rows only, like company_settings: a playbook is emptied by
-- update, never deleted by the Worker.
GRANT SELECT, INSERT, UPDATE ON company_playbook TO stockroom_app;
REVOKE TRUNCATE ON company_playbook FROM PUBLIC, CURRENT_USER;
