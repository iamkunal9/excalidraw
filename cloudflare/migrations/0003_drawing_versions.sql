-- The drawing as it was before each AI edit (through MCP), so the AI's last
-- changes can be undone. Only the latest few per drawing are kept.
CREATE TABLE drawing_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drawing_id TEXT NOT NULL REFERENCES drawings (id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT
);
CREATE INDEX drawing_versions_drawing ON drawing_versions (drawing_id, id DESC);
