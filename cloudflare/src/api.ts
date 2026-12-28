/** The app's API, under /api. `user` is the signed-in Access user. */

import { HttpError, json, readJSON } from "./http";
import {
  acceptGzippedScene,
  encodeScene,
  MAX_STORED_SCENE_BYTES,
  storedValue,
} from "./scene";
import {
  createDrawing,
  createFolder,
  createShare,
  createToken,
  deleteDrawing,
  deleteFolder,
  deleteShare,
  deleteToken,
  fileOwnerFor,
  getDrawing,
  listOwnDrawings,
  listOwnFolders,
  listShared,
  listShares,
  listTokens,
  MAX_FILE_BYTES,
  MAX_JSON_SCENE_BYTES,
  readDrawing,
  renameFolder,
  updateDrawing,
} from "./store";

const SMALL = 10_000;

const dataURLToBytes = (dataURL: string) => {
  const match = dataURL.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (!match || !match[2]) {
    throw new HttpError(400, "Invalid image data");
  }
  const binary = atob(match[3]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

export const handleApi = async (
  request: Request,
  env: Env,
  user: string,
  url: URL,
): Promise<Response> => {
  const method = request.method;
  const [resource, id, sub] = url.pathname
    .slice("/api/".length)
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);

  if (resource === "me" && !id && method === "GET") {
    return json({ email: user });
  }

  // --- folders ---------------------------------------------------------------
  if (resource === "folders") {
    if (!id && method === "GET") {
      return json(await listOwnFolders(env, user));
    }
    if (!id && method === "POST") {
      const body = await readJSON<{ name?: string }>(request, SMALL);
      return json(await createFolder(env, user, body.name), 201);
    }
    if (id && method === "PATCH") {
      const body = await readJSON<{ name?: string }>(request, SMALL);
      await renameFolder(env, user, id, body.name);
      return json({ ok: true });
    }
    if (id && method === "DELETE") {
      await deleteFolder(env, user, id);
      return json({ ok: true });
    }
  }

  // --- drawings --------------------------------------------------------------
  if (resource === "drawings") {
    if (!id && method === "GET") {
      return json(await listOwnDrawings(env, user));
    }
    if (!id && method === "POST") {
      const body = await readJSON<Record<string, unknown>>(
        request,
        MAX_JSON_SCENE_BYTES + SMALL,
      );
      return json(await createDrawing(env, user, body), 201);
    }
    if (id && sub === "version" && method === "GET") {
      // polled by an open drawing to notice someone else's save
      const { meta } = await getDrawing(env, user, id);
      return json({ updatedAt: meta.updatedAt, updatedBy: meta.updatedBy });
    }
    if (id && !sub && method === "GET") {
      return json(await readDrawing(env, user, id));
    }
    if (id && sub === "data" && method === "GET") {
      // the scene as stored (gzipped, which the browser unzips), with the
      // drawing's details in a header so both come from the same read
      const { row, meta, access } = await getDrawing(env, user, id, {
        withData: true,
      });
      const stored = storedValue(row.data);
      const headers = new Headers({
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-drawing": encodeURIComponent(JSON.stringify({ ...meta, access })),
      });
      if (typeof stored === "string") {
        return new Response(stored, { headers });
      }
      headers.set("content-encoding", "gzip");
      return new Response(stored, { headers, encodeBody: "manual" });
    }
    if (id && sub === "data" && method === "PUT") {
      // a scene save: gzipped by the app, or JSON when it had no time to zip
      // (as the page closes)
      const base = url.searchParams.get("base");
      const gzipped = (request.headers.get("content-type") ?? "").includes(
        "gzip",
      );
      let stored;
      if (gzipped) {
        const length = Number(request.headers.get("content-length") ?? 0);
        if (length > MAX_STORED_SCENE_BYTES) {
          throw new HttpError(
            413,
            "Drawing is too large to save, even compressed (max 1.9 MB)",
          );
        }
        stored = await acceptGzippedScene(
          new Uint8Array(await request.arrayBuffer()),
        );
      } else {
        stored = await encodeScene(
          await readJSON(request, MAX_JSON_SCENE_BYTES + SMALL),
        );
      }
      return json({
        ok: true,
        ...(await updateDrawing(env, user, id, {
          stored,
          ...(base ? { baseUpdatedAt: Number(base) } : {}),
        })),
      });
    }
    if (id && !sub && method === "PATCH") {
      const body = await readJSON<Record<string, unknown>>(
        request,
        MAX_JSON_SCENE_BYTES + SMALL,
      );
      return json({ ok: true, ...(await updateDrawing(env, user, id, body)) });
    }
    if (id && !sub && method === "DELETE") {
      await deleteDrawing(env, user, id);
      return json({ ok: true });
    }
  }

  // --- sharing ---------------------------------------------------------------
  if (resource === "shared" && !id && method === "GET") {
    return json(await listShared(env, user));
  }
  if (resource === "shares") {
    if (!id && method === "GET") {
      return json(
        await listShares(
          env,
          user,
          url.searchParams.get("type"),
          url.searchParams.get("id"),
        ),
      );
    }
    if (!id && method === "POST") {
      const body = await readJSON<Record<string, unknown>>(request, SMALL);
      return json(await createShare(env, user, body), 201);
    }
    if (id && method === "DELETE") {
      await deleteShare(env, user, id);
      return json({ ok: true });
    }
  }

  // --- AI tokens -------------------------------------------------------------
  if (resource === "tokens") {
    if (!id && method === "GET") {
      return json(await listTokens(env, user));
    }
    if (!id && method === "POST") {
      const body = await readJSON<{ name?: string }>(request, SMALL);
      return json(await createToken(env, user, body.name), 201);
    }
    if (id && method === "DELETE") {
      await deleteToken(env, user, id);
      return json({ ok: true });
    }
  }

  // --- images ----------------------------------------------------------------
  if (resource === "files" && id) {
    // the drawing the image is in decides whose images it's stored with
    const owner = await fileOwnerFor(
      env,
      user,
      url.searchParams.get("drawing"),
    );
    if (method === "PUT") {
      const body = await readJSON<{ mimeType?: string; dataURL?: string }>(
        request,
        Math.ceil((MAX_FILE_BYTES * 4) / 3) + SMALL,
      );
      if (
        typeof body.mimeType !== "string" ||
        typeof body.dataURL !== "string"
      ) {
        throw new HttpError(400, "Invalid image");
      }
      const bytes = dataURLToBytes(body.dataURL);
      if (bytes.length > MAX_FILE_BYTES) {
        throw new HttpError(413, "Image is too large to save (max 2 MB)");
      }
      // same id = same content, so an existing row needs no update
      await env.DB.prepare(
        "INSERT OR IGNORE INTO files (owner, id, mime_type, data, created_at) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(owner, id, body.mimeType.slice(0, 100), bytes, Date.now())
        .run();
      return json({ ok: true });
    }
    if (method === "GET") {
      const row = await env.DB.prepare(
        "SELECT mime_type, data, created_at FROM files WHERE owner = ? AND id = ?",
      )
        .bind(owner, id)
        .first<{ mime_type: string; data: ArrayBuffer; created_at: number }>();
      if (!row) {
        throw new HttpError(404, "Image not found");
      }
      return new Response(new Uint8Array(row.data), {
        headers: {
          "content-type": row.mime_type,
          "x-file-created": String(row.created_at),
          // the id is a hash of the content, so it never changes
          "cache-control": "private, max-age=31536000, immutable",
        },
      });
    }
  }

  throw new HttpError(404, "Not found");
};
