-- HA (docs/HA-READINESS.md §3 A, F): Google Sheets writes from several backend nodes.
--
-- The write endpoints pick rows and IDs from the node's local copy of the sheets. With two
-- nodes, a node must never do that from a copy older than the last write made anywhere:
--   write_seq         +1 before every sheet write, on any node;
--   synced_write_seq  the write_seq the syncing node had read when its last Google sync
--                     started (its copies include every write up to it);
--   sync_requested_at a node asking the syncing node to sync now instead of in 15 s.
ALTER TABLE mirror.sync_state
  ADD COLUMN write_seq bigint NOT NULL DEFAULT 0,
  ADD COLUMN synced_write_seq bigint NOT NULL DEFAULT 0,
  ADD COLUMN sync_requested_at timestamptz;
