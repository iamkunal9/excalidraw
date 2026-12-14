-- A folder or drawing shared by its owner with another user. Sharing a
-- folder shares every drawing in it, including ones added later.
CREATE TABLE shares (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('folder', 'drawing')),
  resource_id TEXT NOT NULL,
  shared_with TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (resource_type, resource_id, shared_with)
);
CREATE INDEX shares_shared_with ON shares (shared_with);
CREATE INDEX shares_resource ON shares (resource_type, resource_id);

-- Who saved a drawing last, so an open copy can tell someone else's save
-- from its own.
ALTER TABLE drawings ADD COLUMN updated_by TEXT;

-- Personal tokens AI tools use to reach /mcp. Only a SHA-256 hash of each
-- token is kept.
CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX api_tokens_owner ON api_tokens (owner);
