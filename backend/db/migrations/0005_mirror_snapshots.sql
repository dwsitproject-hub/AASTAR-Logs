-- Migration phase 2 (docs/MIGRATION-POSTGRES.md): the Google Sheets copies in PostgreSQL.
--
-- One backend node (the holder of the sync lock) reads Google Sheets, builds each
-- spreadsheet's copy, and publishes it here: one real table per copied range,
-- mirror."<database>__<table>" (all text columns, as in the sheet), plus one row in
-- mirror.snapshots that describes it and carries a version. Every node loads a changed
-- version into its local read cache, so all nodes serve the same data, Google is read
-- once, and a node can start from an empty volume.
--
-- The example tables of migration 0001 were never used: the real tables are created by
-- the sync from the sheets' own headers, so they replace them.

DROP TABLE IF EXISTS mirror.column_map;
DROP TABLE IF EXISTS mirror.database_meta;
DROP TABLE IF EXISTS mirror.db6_vessel_db;
DROP TABLE IF EXISTS mirror.db10_vessel_links_source;

CREATE TABLE mirror.snapshots (
  database_name  text        PRIMARY KEY,            -- DB1 .. DB17
  version        bigint      NOT NULL,               -- +1 on every publish
  source_hash    text        NOT NULL,               -- hash of the sheet data it was built from
  tables         jsonb       NOT NULL,               -- [{ sqlite, pg, columns: [{ sqlite, pg, label }] }]
  meta           jsonb       NOT NULL,               -- the copy's _database_meta rows
  published_at   timestamptz NOT NULL DEFAULT now(),
  published_by   text        NOT NULL DEFAULT '',     -- host name of the syncing node
  CONSTRAINT snapshots_tables_is_array CHECK (jsonb_typeof(tables) = 'array'),
  CONSTRAINT snapshots_meta_is_array CHECK (jsonb_typeof(meta) = 'array')
);
COMMENT ON TABLE mirror.snapshots IS
  'One row per Google Sheets copy (DB1..DB17): its tables in schema mirror, version and source hash. Written by the syncing node only.';

-- The syncing node's latest run: per-copy outcome (Admin -> Sheets Config) and the time of
-- its last good sync (/api/ready on every node).
CREATE TABLE mirror.sync_state (
  id              smallint    PRIMARY KEY CHECK (id = 1),
  databases       jsonb       NOT NULL DEFAULT '{}'::jsonb,
  last_success_at timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      text        NOT NULL DEFAULT ''
);
INSERT INTO mirror.sync_state (id) VALUES (1);

GRANT SELECT, INSERT, UPDATE, DELETE ON mirror.snapshots, mirror.sync_state TO astar_erp_app;
GRANT SELECT ON mirror.snapshots, mirror.sync_state TO astar_erp_read;
