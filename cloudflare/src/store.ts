/**
 * Everything that reads or writes D1, shared by the app's API and the MCP
 * endpoint. Every function takes the acting user and only touches what they
 * own or what was shared with them.
 */

import { allowedEmails, HttpError } from "./http";

// D1 can't store a value bigger than 2 MB, so neither a drawing's scene nor
// one image can go past it
export const MAX_SCENE_BYTES = 1_900_000;
export const MAX_FILE_BYTES = 2_000_000;

export type Access = "owner" | "shared";

export type FolderMeta = {
  id: string;
  name: string;
  owner: string;
  createdAt: number;
  updatedAt: number;
};

export type DrawingMeta = {
  id: string;
  name: string;
  folderId: string | null;
  owner: string;
  createdAt: number;
  updatedAt: number;
  updatedBy: string | null;
};

export type Scene = {
  elements: unknown[];
  appState: Record<string, unknown>;
  /**
   * Additions made without a browser (by AI through MCP) that the app lays
   * out and merges into the scene the next time the drawing is open.
   */
  pending?: PendingOp[];
};

export type PendingOp = {
  /**
   * Becomes the prefix of the ids of the elements made from it, so every
   * browser that lays it out makes the same elements and they merge as one.
   */
  id: string;
} & (
  | { kind: "elements"; elements: unknown[] }
  | { kind: "mermaid"; definition: string }
);

type Row = Record<string, unknown>;

const toFolder = (row: Row): FolderMeta => ({
  id: row.id as string,
  name: row.name as string,
  owner: row.owner as string,
  createdAt: row.created_at as number,
  updatedAt: row.updated_at as number,
});

const toDrawing = (row: Row): DrawingMeta => ({
  id: row.id as string,
  name: row.name as string,
  folderId: (row.folder_id as string | null) ?? null,
  owner: row.owner as string,
  createdAt: row.created_at as number,
  updatedAt: row.updated_at as number,
  updatedBy: (row.updated_by as string | null) ?? null,
});

export const cleanName = (name: unknown, fallback: string) => {
  if (typeof name !== "string") {
    return fallback;
  }
  const trimmed = name.trim().slice(0, 200);
  return trimmed || fallback;
};

export const sceneToText = (data: unknown) => {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new HttpError(400, "Invalid drawing data");
  }
  const scene = data as Scene;
  if (!Array.isArray(scene.elements)) {
    throw new HttpError(400, "Invalid drawing data");
  }
  const text = JSON.stringify({
    elements: scene.elements,
    appState:
      scene.appState && typeof scene.appState === "object"
        ? scene.appState
        : {},
    ...(scene.pending?.length ? { pending: scene.pending } : {}),
  });
  if (new TextEncoder().encode(text).length > MAX_SCENE_BYTES) {
    throw new HttpError(413, "Drawing is too large to save");
  }
  return text;
};

// -----------------------------------------------------------------------------
// access
// -----------------------------------------------------------------------------

/** a drawing is shared with `user` directly or through its folder */
const SHARED_DRAWING = `EXISTS (
  SELECT 1 FROM shares s WHERE s.shared_with = ?1 AND (
    (s.resource_type = 'drawing' AND s.resource_id = d.id) OR
    (s.resource_type = 'folder' AND s.resource_id = d.folder_id)
  )
)`;

export const getDrawing = async (env: Env, user: string, id: string) => {
  const row = await env.DB.prepare(
    `SELECT d.* FROM drawings d WHERE d.id = ?2 AND (d.owner = ?1 OR ${SHARED_DRAWING})`,
  )
    .bind(user, id)
    .first<Row>();
  if (!row) {
    throw new HttpError(404, "Drawing not found");
  }
  const access: Access = row.owner === user ? "owner" : "shared";
  return { row, meta: toDrawing(row), access };
};

const getFolder = async (env: Env, user: string, id: string) => {
  const row = await env.DB.prepare(
    `SELECT f.* FROM folders f WHERE f.id = ?2 AND (f.owner = ?1 OR EXISTS (
      SELECT 1 FROM shares s WHERE s.shared_with = ?1
        AND s.resource_type = 'folder' AND s.resource_id = f.id
    ))`,
  )
    .bind(user, id)
    .first<Row>();
  if (!row) {
    throw new HttpError(404, "Folder not found");
  }
  const access: Access = row.owner === user ? "owner" : "shared";
  return { meta: toFolder(row), access };
};

const assertOwner = (access: Access, what: string) => {
  if (access !== "owner") {
    throw new HttpError(403, `Only the owner can ${what}`);
  }
};

// -----------------------------------------------------------------------------
// folders
// -----------------------------------------------------------------------------

export const listOwnFolders = async (env: Env, user: string) => {
  const { results } = await env.DB.prepare(
    "SELECT * FROM folders WHERE owner = ? ORDER BY name COLLATE NOCASE",
  )
    .bind(user)
    .all<Row>();
  return results.map(toFolder);
};

export const createFolder = async (env: Env, user: string, name: unknown) => {
  const now = Date.now();
  const folder: FolderMeta = {
    id: crypto.randomUUID(),
    name: cleanName(name, "New folder"),
    owner: user,
    createdAt: now,
    updatedAt: now,
  };
  await env.DB.prepare(
    "INSERT INTO folders (id, owner, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(folder.id, user, folder.name, now, now)
    .run();
  return folder;
};

export const renameFolder = async (
  env: Env,
  user: string,
  id: string,
  name: unknown,
) => {
  const result = await env.DB.prepare(
    "UPDATE folders SET name = ?, updated_at = ? WHERE id = ? AND owner = ?",
  )
    .bind(cleanName(name, "New folder"), Date.now(), id, user)
    .run();
  if (!result.meta.changes) {
    throw new HttpError(404, "Folder not found");
  }
};

export const deleteFolder = async (env: Env, user: string, id: string) => {
  // drawings in the folder aren't deleted: they move out to the top level
  const results = await env.DB.batch([
    env.DB.prepare(
      "UPDATE drawings SET folder_id = NULL WHERE folder_id = ? AND owner = ?",
    ).bind(id, user),
    env.DB.prepare(
      "DELETE FROM shares WHERE resource_type = 'folder' AND resource_id = ? AND owner = ?",
    ).bind(id, user),
    env.DB.prepare("DELETE FROM folders WHERE id = ? AND owner = ?").bind(
      id,
      user,
    ),
  ]);
  if (!results[2].meta.changes) {
    throw new HttpError(404, "Folder not found");
  }
};

// -----------------------------------------------------------------------------
// drawings
// -----------------------------------------------------------------------------

const DRAWING_META_COLUMNS =
  "d.id, d.name, d.folder_id, d.owner, d.created_at, d.updated_at, d.updated_by";

export const listOwnDrawings = async (env: Env, user: string) => {
  const { results } = await env.DB.prepare(
    `SELECT ${DRAWING_META_COLUMNS} FROM drawings d WHERE d.owner = ? ORDER BY d.updated_at DESC`,
  )
    .bind(user)
    .all<Row>();
  return results.map(toDrawing);
};

/** folders and drawings other users shared with `user` */
export const listShared = async (env: Env, user: string) => {
  const [folders, drawings] = await env.DB.batch<Row>([
    env.DB.prepare(
      `SELECT f.* FROM folders f JOIN shares s
        ON s.resource_type = 'folder' AND s.resource_id = f.id
      WHERE s.shared_with = ?1 ORDER BY f.name COLLATE NOCASE`,
    ).bind(user),
    env.DB.prepare(
      `SELECT ${DRAWING_META_COLUMNS} FROM drawings d
      WHERE d.owner != ?1 AND ${SHARED_DRAWING} ORDER BY d.updated_at DESC`,
    ).bind(user),
  ]);
  return {
    folders: folders.results.map(toFolder),
    drawings: drawings.results.map(toDrawing),
  };
};

export const createDrawing = async (
  env: Env,
  user: string,
  input: { name?: unknown; folderId?: unknown; data?: unknown },
  actor = user,
) => {
  // a drawing made in a folder shared with the user belongs to the folder's
  // owner, so it stays in that folder for both
  let owner = user;
  let folderId: string | null = null;
  if (input.folderId !== null && input.folderId !== undefined) {
    if (typeof input.folderId !== "string") {
      throw new HttpError(400, "Invalid folder");
    }
    const folder = await getFolder(env, user, input.folderId);
    owner = folder.meta.owner;
    folderId = folder.meta.id;
  }
  const now = Date.now();
  const drawing: DrawingMeta = {
    id: crypto.randomUUID(),
    name: cleanName(input.name, "Untitled"),
    folderId,
    owner,
    createdAt: now,
    updatedAt: now,
    updatedBy: actor,
  };
  await env.DB.prepare(
    "INSERT INTO drawings (id, owner, folder_id, name, data, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      drawing.id,
      owner,
      folderId,
      drawing.name,
      sceneToText(input.data ?? { elements: [], appState: {} }),
      now,
      now,
      actor,
    )
    .run();
  return drawing;
};

export const readDrawing = async (env: Env, user: string, id: string) => {
  const { row, meta, access } = await getDrawing(env, user, id);
  return {
    ...meta,
    access,
    data: JSON.parse(row.data as string) as Scene,
  };
};

export const updateDrawing = async (
  env: Env,
  user: string,
  id: string,
  patch: {
    name?: unknown;
    folderId?: unknown;
    data?: unknown;
    /** saves only if nobody saved since this version; 409 otherwise */
    baseUpdatedAt?: unknown;
  },
  actor = user,
) => {
  const { meta, access } = await getDrawing(env, user, id);
  const sets: string[] = [];
  const values: unknown[] = [];

  if (patch.name !== undefined) {
    sets.push("name = ?");
    values.push(cleanName(patch.name, "Untitled"));
  }
  if (patch.folderId !== undefined) {
    assertOwner(access, "move a drawing");
    let folderId: string | null = null;
    if (patch.folderId !== null) {
      if (typeof patch.folderId !== "string") {
        throw new HttpError(400, "Invalid folder");
      }
      const folder = await getFolder(env, user, patch.folderId);
      assertOwner(folder.access, "move drawings into this folder");
      folderId = folder.meta.id;
    }
    sets.push("folder_id = ?");
    values.push(folderId);
  }
  if (patch.data !== undefined) {
    sets.push("data = ?");
    values.push(sceneToText(patch.data));
  }
  if (!sets.length) {
    throw new HttpError(400, "Nothing to update");
  }

  // updated_at only goes up, so two saves in the same millisecond still
  // tell apart
  const now = Math.max(Date.now(), meta.updatedAt + 1);
  sets.push("updated_at = ?", "updated_by = ?");
  values.push(now, actor);

  let where = "id = ?";
  values.push(id);
  if (typeof patch.baseUpdatedAt === "number") {
    where += " AND updated_at = ?";
    values.push(patch.baseUpdatedAt);
  }

  const result = await env.DB.prepare(
    `UPDATE drawings SET ${sets.join(", ")} WHERE ${where}`,
  )
    .bind(...values)
    .run();
  if (!result.meta.changes) {
    if (typeof patch.baseUpdatedAt === "number") {
      // someone else saved first: send back what they saved to merge with
      throw new HttpError(
        409,
        "The drawing changed",
        await readDrawing(env, user, id),
      );
    }
    throw new HttpError(404, "Drawing not found");
  }
  return { updatedAt: now, updatedBy: actor };
};

export const deleteDrawing = async (env: Env, user: string, id: string) => {
  const { access } = await getDrawing(env, user, id);
  assertOwner(access, "delete a drawing");
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM shares WHERE resource_type = 'drawing' AND resource_id = ?",
    ).bind(id),
    env.DB.prepare("DELETE FROM drawings WHERE id = ? AND owner = ?").bind(
      id,
      user,
    ),
  ]);
};

/** queues additions for the app to lay out (see Scene.pending) */
export const addPending = async (
  env: Env,
  user: string,
  id: string,
  op: PendingOp,
  actor: string,
) => {
  // retried when a save lands in between
  for (let attempt = 0; attempt < 5; attempt++) {
    const drawing = await readDrawing(env, user, id);
    const data: Scene = {
      ...drawing.data,
      pending: [...(drawing.data.pending ?? []), op],
    };
    try {
      return await updateDrawing(
        env,
        user,
        id,
        { data, baseUpdatedAt: drawing.updatedAt },
        actor,
      );
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 409)) {
        throw error;
      }
    }
  }
  throw new HttpError(409, "The drawing keeps changing, try again");
};

// -----------------------------------------------------------------------------
// sharing
// -----------------------------------------------------------------------------

export type Share = {
  id: string;
  resourceType: "folder" | "drawing";
  resourceId: string;
  sharedWith: string;
  createdAt: number;
};

const toShare = (row: Row): Share => ({
  id: row.id as string,
  resourceType: row.resource_type as Share["resourceType"],
  resourceId: row.resource_id as string,
  sharedWith: row.shared_with as string,
  createdAt: row.created_at as number,
});

const assertOwnsResource = async (
  env: Env,
  user: string,
  type: unknown,
  id: unknown,
) => {
  if (typeof id !== "string") {
    throw new HttpError(400, "Invalid id");
  }
  if (type === "folder") {
    const folder = await getFolder(env, user, id);
    assertOwner(folder.access, "share this folder");
    return "folder" as const;
  }
  if (type === "drawing") {
    const drawing = await getDrawing(env, user, id);
    assertOwner(drawing.access, "share this drawing");
    return "drawing" as const;
  }
  throw new HttpError(400, "Invalid type");
};

export const listShares = async (
  env: Env,
  user: string,
  type: unknown,
  id: unknown,
) => {
  const resourceType = await assertOwnsResource(env, user, type, id);
  const { results } = await env.DB.prepare(
    "SELECT * FROM shares WHERE owner = ? AND resource_type = ? AND resource_id = ? ORDER BY created_at",
  )
    .bind(user, resourceType, id)
    .all<Row>();
  return results.map(toShare);
};

export const createShare = async (
  env: Env,
  user: string,
  input: { type?: unknown; id?: unknown; email?: unknown },
) => {
  const resourceType = await assertOwnsResource(
    env,
    user,
    input.type,
    input.id,
  );
  const email =
    typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Enter a valid email address");
  }
  if (email === user) {
    throw new HttpError(400, "That's your own email");
  }
  const allowed = allowedEmails(env);
  if (allowed.length && !allowed.includes(email)) {
    throw new HttpError(
      400,
      "That person can't sign in here. Add them to the Access policy and ALLOWED_EMAILS first.",
    );
  }
  const share: Share = {
    id: crypto.randomUUID(),
    resourceType,
    resourceId: input.id as string,
    sharedWith: email,
    createdAt: Date.now(),
  };
  await env.DB.prepare(
    "INSERT OR IGNORE INTO shares (id, owner, resource_type, resource_id, shared_with, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(
      share.id,
      user,
      resourceType,
      share.resourceId,
      email,
      share.createdAt,
    )
    .run();
  return share;
};

export const deleteShare = async (env: Env, user: string, id: string) => {
  // the owner stops sharing, or the person it was shared with leaves it
  const result = await env.DB.prepare(
    "DELETE FROM shares WHERE id = ? AND (owner = ?2 OR shared_with = ?2)",
  )
    .bind(id, user)
    .run();
  if (!result.meta.changes) {
    throw new HttpError(404, "Share not found");
  }
};

// -----------------------------------------------------------------------------
// images
// -----------------------------------------------------------------------------

/**
 * Images are stored under the drawing owner's name, so everyone the drawing
 * is shared with can load them.
 */
export const fileOwnerFor = async (
  env: Env,
  user: string,
  drawingId: string | null,
) => (drawingId ? (await getDrawing(env, user, drawingId)).meta.owner : user);

// -----------------------------------------------------------------------------
// AI tokens
// -----------------------------------------------------------------------------

const sha256 = async (text: string) => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

export const listTokens = async (env: Env, user: string) => {
  const { results } = await env.DB.prepare(
    "SELECT id, name, created_at, last_used_at FROM api_tokens WHERE owner = ? ORDER BY created_at DESC",
  )
    .bind(user)
    .all<Row>();
  return results.map((row) => ({
    id: row.id as string,
    name: row.name as string,
    createdAt: row.created_at as number,
    lastUsedAt: (row.last_used_at as number | null) ?? null,
  }));
};

export const createToken = async (env: Env, user: string, name: unknown) => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = `exd_${btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")}`;
  const row = {
    id: crypto.randomUUID(),
    name: cleanName(name, "AI token"),
    createdAt: Date.now(),
  };
  await env.DB.prepare(
    "INSERT INTO api_tokens (id, owner, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(row.id, user, row.name, await sha256(token), row.createdAt)
    .run();
  // the only time the token itself is ever shown
  return { ...row, token };
};

export const deleteToken = async (env: Env, user: string, id: string) => {
  const result = await env.DB.prepare(
    "DELETE FROM api_tokens WHERE id = ? AND owner = ?",
  )
    .bind(id, user)
    .run();
  if (!result.meta.changes) {
    throw new HttpError(404, "Token not found");
  }
};

/** the token's owner, or null for an unknown token */
export const userForToken = async (env: Env, token: string) => {
  const hash = await sha256(token);
  const row = await env.DB.prepare(
    "SELECT id, owner FROM api_tokens WHERE token_hash = ?",
  )
    .bind(hash)
    .first<{ id: string; owner: string }>();
  if (!row) {
    return null;
  }
  await env.DB.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?")
    .bind(Date.now(), row.id)
    .run();
  return row.owner;
};

// -----------------------------------------------------------------------------
// AI edits: saved with a snapshot of what they replace
// -----------------------------------------------------------------------------

const KEPT_VERSIONS = 10;

/**
 * Saves an AI edit if nobody saved since `baseUpdatedAt` (409 otherwise),
 * keeping the drawing as it was before so it can be undone.
 */
export const saveWithSnapshot = async (
  env: Env,
  user: string,
  id: string,
  data: Scene,
  baseUpdatedAt: number,
  actor: string,
) => {
  await getDrawing(env, user, id);
  const text = sceneToText(data);
  const now = Math.max(Date.now(), baseUpdatedAt + 1);
  const [, update] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO drawing_versions (drawing_id, data, created_at, created_by)
       SELECT id, data, ?3, ?4 FROM drawings WHERE id = ?1 AND updated_at = ?2`,
    ).bind(id, baseUpdatedAt, now, actor),
    env.DB.prepare(
      "UPDATE drawings SET data = ?, updated_at = ?, updated_by = ? WHERE id = ? AND updated_at = ?",
    ).bind(text, now, actor, id, baseUpdatedAt),
    env.DB.prepare(
      `DELETE FROM drawing_versions WHERE drawing_id = ?1 AND id NOT IN (
        SELECT id FROM drawing_versions WHERE drawing_id = ?1 ORDER BY id DESC LIMIT ${KEPT_VERSIONS}
      )`,
    ).bind(id),
  ]);
  if (!update.meta.changes) {
    throw new HttpError(409, "The drawing changed");
  }
  return { updatedAt: now };
};

/** the latest snapshot, removed so the next undo goes one further back */
export const popSnapshot = async (env: Env, user: string, id: string) => {
  await getDrawing(env, user, id);
  const row = await env.DB.prepare(
    "SELECT id, data, created_at FROM drawing_versions WHERE drawing_id = ? ORDER BY id DESC LIMIT 1",
  )
    .bind(id)
    .first<{ id: number; data: string; created_at: number }>();
  if (!row) {
    return null;
  }
  await env.DB.prepare("DELETE FROM drawing_versions WHERE id = ?")
    .bind(row.id)
    .run();
  return { data: JSON.parse(row.data) as Scene, createdAt: row.created_at };
};

// -----------------------------------------------------------------------------
// search
// -----------------------------------------------------------------------------

export type FoundDrawing = DrawingMeta & {
  elementCount: number;
  match: string | null;
};

/**
 * The user's own and shared drawings, newest first; with `query`, those whose
 * name or text contains it.
 */
export const findDrawings = async (
  env: Env,
  user: string,
  opts: { query?: string; folderId?: string; limit?: number },
): Promise<FoundDrawing[]> => {
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
  const where = [`(d.owner = ?1 OR ${SHARED_DRAWING})`];
  const values: unknown[] = [user];
  if (opts.folderId) {
    values.push(opts.folderId);
    where.push(`d.folder_id = ?${values.length}`);
  }
  const query = opts.query?.trim();
  if (query) {
    values.push(`%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(
      `(d.name LIKE ?${values.length} ESCAPE '\\' OR d.data LIKE ?${values.length} ESCAPE '\\')`,
    );
  }
  values.push(limit);
  const { results } = await env.DB.prepare(
    `SELECT ${DRAWING_META_COLUMNS},
       json_array_length(d.data, '$.elements') AS element_count
       ${query ? ", d.data" : ""}
     FROM drawings d WHERE ${where.join(" AND ")}
     ORDER BY d.updated_at DESC LIMIT ?${values.length}`,
  )
    .bind(...values)
    .all<Row>();

  return results.map((row) => {
    let match: string | null = null;
    if (query && typeof row.data === "string") {
      // the first text in the drawing that contains the query
      const lower = query.toLowerCase();
      try {
        const scene = JSON.parse(row.data) as Scene;
        for (const element of scene.elements as any[]) {
          const text = element?.isDeleted ? null : element?.text;
          const at =
            typeof text === "string" ? text.toLowerCase().indexOf(lower) : -1;
          if (at >= 0) {
            const flat = text.replace(/\s+/g, " ");
            match = `…${flat.slice(
              Math.max(0, at - 20),
              at + query.length + 20,
            )}…`;
            break;
          }
        }
      } catch {
        // unreadable data: no snippet
      }
    }
    return {
      ...toDrawing(row),
      elementCount: (row.element_count as number) ?? 0,
      match,
    };
  });
};
