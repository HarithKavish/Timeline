-- Lets the hourly vector-pruning pass (src/retention.ts) find topics that still
-- carry an embedding without scanning every topic. Topics whose vectors were
-- already emptied to '[]' are left out of the index, so it stays small.
-- Safe to apply before or after the code: the code works without it, only slower.
CREATE INDEX IF NOT EXISTS idx_topics_with_vector ON topics(last_updated_at) WHERE centroid_json <> '[]';
