-- 008: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- Policies are split into PASSAGES, one rule each, stored with the document
-- and line they came from so every answer can cite its source. Each passage
-- has an EMBEDDING: 1,024 numbers from the bge-m3 model on Workers AI, so the
-- column is vector(1024). A vector of any other length is refused by Postgres
-- itself, which is what we want: a model with other dimensions can't slip in.
--
-- Products get a one-sentence description, an embedding of it, and a stock
-- code (sku) for search by words: embeddings are poor at exact codes.
--
-- Everything is a business table like the others: org_id first in every key,
-- row-level security enabled and forced with the same company check, the
-- connector may read and write rows but never TRUNCATE. No new database, no
-- separate vector store: one set of rules covers rows and vectors alike.

-- pgvector. On Neon the owner role may create it; it is created once per
-- database, so each tenant database (shared and dedicated) gets it here.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per document per company: its id (a short slug such as
-- "discounts", which is what citations name), its title and a version that
-- goes up each time an admin replaces it.
CREATE TABLE policy_documents (
  org_id      text    NOT NULL CHECK (length(org_id) BETWEEN 1 AND 100),
  document_id text    NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,59}$'),
  title       text    NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  version     integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text,
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule. line is the rule's line number in the document, so a
-- citation (document_id, line) points at exactly one place a person can check.
-- model records which model made the embedding: a search compares only
-- vectors from the model it embedded the question with (vectors from two
-- models are not comparable, even at the same length).
CREATE TABLE policy_passages (
  org_id      text    NOT NULL,
  document_id text    NOT NULL,
  line        integer NOT NULL CHECK (line >= 1),
  content     text    NOT NULL CHECK (length(content) BETWEEN 1 AND 1000),
  embedding   vector(1024) NOT NULL,
  model       text    NOT NULL CHECK (length(model) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products: a stock code, a plain description and its embedding. The
-- embedding stays NULL until `npm run embed` fills it, and is cleared
-- whenever the description changes (the trigger below), so a stale vector
-- never describes a new text.
ALTER TABLE products
  ADD COLUMN sku text CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,29}$'),
  ADD COLUMN description text CHECK (length(description) BETWEEN 1 AND 500),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model text,
  -- Search by words: name, code and description as words, kept up to date by
  -- Postgres. 'simple' keeps words as typed (no English stemming), which is
  -- right for codes like RIC-BAS-05K and for Urdu product names.
  ADD COLUMN search_words tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', name || ' ' || coalesce(sku, '') || ' ' || coalesce(description, ''))
  ) STORED,
  ADD CONSTRAINT products_sku_unique UNIQUE (org_id, sku),
  ADD CONSTRAINT products_embedding_has_model CHECK ((description_embedding IS NULL) = (description_model IS NULL));

CREATE INDEX products_search_words_idx ON products USING gin (search_words);

CREATE FUNCTION products_clear_stale_embedding() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.description IS DISTINCT FROM OLD.description AND NEW.description_embedding IS NOT DISTINCT FROM OLD.description_embedding THEN
    NEW.description_embedding := NULL;
    NEW.description_model := NULL;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER products_clear_stale_embedding BEFORE UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION products_clear_stale_embedding();

-- Row-level security on the two new tables, exactly like migration 006.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO PUBLIC
         USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))
         WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      t);
  END LOOP;
END
$$;

-- The connector reads both and writes them for add_policy_document, which
-- replaces a document's passages (so it needs DELETE on passages too).
GRANT SELECT, INSERT, UPDATE ON policy_documents TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, CURRENT_USER;

-- The sample catalog's codes and descriptions, one plain sentence each.
-- Every company that was seeded from the demo company has the same products,
-- so they all get them. Row-level security is forced on products, even for
-- the owner, and a migration acts for no company, so for this one statement
-- the owner switches FORCE off (as the table's owner it then skips the
-- policy) and switches it straight back on. Both happen inside this
-- migration's transaction: no other connection ever sees FORCE off.
CREATE TEMP TABLE catalog_text (name text PRIMARY KEY, sku text NOT NULL, description text NOT NULL) ON COMMIT DROP;
INSERT INTO catalog_text (name, sku, description) VALUES
  ('Banaspati Ghee 1kg',   'OIL-GHE-01K', 'Vegetable ghee for frying, parathas and sweets; keep in a cool, dry place away from sunlight.'),
  ('Basmati Rice 5kg',     'RIC-BAS-05K', 'Long-grain aged basmati rice that cooks fluffy and fragrant, the usual choice for biryani and pulao.'),
  ('Black Tea 900g',       'BEV-BLT-900', 'Strong loose black tea leaves for everyday doodh patti and chai made with milk.'),
  ('Brown Rice 2kg',       'RIC-BRN-02K', 'Whole-grain brown rice with the bran left on, higher in fibre and slower to digest than white rice.'),
  ('Chakki Atta 10kg',     'FLR-ATA-10K', 'Stone-ground whole wheat flour for soft roti, chapati and paratha.'),
  ('Chickpeas 1kg',        'PUL-CHK-01K', 'Dried white chickpeas (kabuli chana) to soak overnight for chana chaat and curry.'),
  ('Cooking Oil 5L',       'OIL-COK-05L', 'Refined canola cooking oil in a five-litre bottle for deep frying and daily cooking.'),
  ('Green Tea 100 bags',   'BEV-GRT-100', 'Light green tea in bags, caffeine-light and often drunk after meals to help digestion.'),
  ('Instant Coffee 200g',  'BEV-COF-200', 'Freeze-dried instant coffee granules: stir into hot water or milk for a quick caffeine boost.'),
  ('Maida 5kg',            'FLR-MAI-05K', 'Fine refined white flour for baking cakes, naan, samosa wrappers and bakery goods.'),
  ('Mung Beans 1kg',       'PUL-MUN-01K', 'Whole green mung beans for sprouting, khichdi and light, easy-to-digest dal.'),
  ('Olive Oil 1L',         'OIL-OLV-01L', 'Extra virgin olive oil for salad dressings and low-heat cooking, sealed against light.'),
  ('Red Lentils 1kg',      'PUL-RLN-01K', 'Split red lentils (masoor dal) that cook soft in twenty minutes without soaking.'),
  ('Sella Rice 5kg',       'RIC-SEL-05K', 'Parboiled sella rice whose grains stay separate and firm, good for large-pot cooking at weddings and restaurants.'),
  ('Sooji 1kg',            'FLR-SOO-01K', 'Semolina for halwa, upma and crisp coatings, a breakfast staple.');

ALTER TABLE products NO FORCE ROW LEVEL SECURITY;
UPDATE products p SET sku = c.sku, description = c.description FROM catalog_text c WHERE c.name = p.name;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
