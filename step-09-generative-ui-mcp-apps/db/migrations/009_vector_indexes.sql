-- 009: vector indexes (book lesson 19.14).
--
-- Without an index, a search by meaning reads every passage of the company
-- and measures the distance to each one: exact, and fast while a company has
-- a few hundred passages (a few milliseconds). An HNSW index is a graph of
-- near neighbours that finds the closest vectors without reading them all:
-- much faster on large tables, but APPROXIMATE (it can miss a true nearest
-- neighbour), and it costs memory and slower inserts.
--
-- At this bootcamp's size the planner still chooses a sequential scan, which
-- is right: `EXPLAIN` in NOTES.md shows it. The index is here so the step
-- shows how it is made, and it starts to matter at tens of thousands of
-- passages. vector_cosine_ops matches the <=> (cosine distance) operator the
-- searches use; an index built for another operator would never be used.
--
-- Row-level security still applies: the index only finds candidates, and the
-- policy then drops other companies' rows. With many companies in one table
-- that filtering can leave fewer than three results, which is why pgvector
-- 0.8 (on Neon) has iterative index scans (SET hnsw.iterative_scan).

CREATE INDEX policy_passages_embedding_idx ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_idx ON products USING hnsw (description_embedding vector_cosine_ops);
