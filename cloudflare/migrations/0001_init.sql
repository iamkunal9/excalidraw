-- Every row belongs to one user (`owner` = the email Cloudflare Access
-- signed in), and every query filters on it, so each user only ever sees
-- their own folders, drawings and images.

CREATE TABLE folders (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX folders_owner ON folders (owner);

CREATE TABLE drawings (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  folder_id TEXT REFERENCES folders (id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  -- the scene (elements + appState) as Excalidraw JSON, without images
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX drawings_owner ON drawings (owner, updated_at DESC);

-- Images pasted into drawings. Excalidraw ids files by a hash of their
-- content, so one row serves every drawing of the owner that uses it.
CREATE TABLE files (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner, id)
);
