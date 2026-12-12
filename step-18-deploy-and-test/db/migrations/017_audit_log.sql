-- 017: the audit log (step 16): who called which tool, when, with what result.
--
-- One row per tool call, written by the server after the tool answered
-- (src/audit.ts). It answers a client's security team's first question
-- after an incident, "who did what, for which company?" (book lesson 18.16),
-- without holding anything worth stealing:
-- - who: the user id and the AI app's client id (from the verified token),
--   never a name, an email or the token;
-- - what: the tool's name and the outcome (ok, error, refused, confirm),
--   never the arguments (they can hold customer names, emails, CSV rows)
--   and never the result;
-- - when and how long.
--
-- Like every business table: org_id first and in every key, row-level
-- security enabled and forced with the same company check. The connector
-- may only ADD and READ rows: no UPDATE, no DELETE, no TRUNCATE, so a bug or
-- an injected instruction can't rewrite history through the server.

CREATE TABLE audit_log (
  org_id      text        NOT NULL CHECK (length(org_id) BETWEEN 1 AND 100),
  seq         bigint      GENERATED ALWAYS AS IDENTITY,
  at          timestamptz NOT NULL DEFAULT now(),
  user_id     text        NOT NULL CHECK (length(user_id) BETWEEN 1 AND 200),
  client_id   text        NOT NULL CHECK (length(client_id) BETWEEN 1 AND 500),
  request_id  text        NOT NULL CHECK (length(request_id) BETWEEN 1 AND 100),
  tool        text        NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
  outcome     text        NOT NULL CHECK (outcome IN ('ok', 'error', 'refused', 'confirm')),
  duration_ms integer     NOT NULL CHECK (duration_ms >= 0),
  PRIMARY KEY (org_id, seq)
);

-- list_audit_log: one company's newest calls first, optionally one tool's.
CREATE INDEX audit_log_org_at_idx ON audit_log (org_id, at DESC);
CREATE INDEX audit_log_org_tool_at_idx ON audit_log (org_id, tool, at DESC);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log FOR ALL TO PUBLIC
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Add and read only: the log is append-only for the server.
GRANT SELECT, INSERT ON audit_log TO stockroom_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM stockroom_app;
REVOKE TRUNCATE ON audit_log FROM PUBLIC, CURRENT_USER;
