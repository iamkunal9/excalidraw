/**
 * An MCP server (streamable HTTP, stateless JSON responses) at /mcp, so AI
 * tools can read and draw in the user's drawings. Each request carries one of
 * the user's AI tokens (`Authorization: Bearer exd_…`), made in the app.
 *
 * Four tools on purpose: every tool and description costs the model context,
 * so one read tool has views, and one edit tool takes a batch of ops.
 * Responses are compact text rather than pretty JSON for the same reason.
 */

import { applyOps, COLOR_NAMES, MAX_OPS, OpError } from "./drawing/edit";
import {
  elementsView,
  jsonView,
  shortIdFor,
  summaryView,
} from "./drawing/describe";
import { allowedEmails, HttpError, json, readJSON } from "./http";
import {
  createDrawing,
  createFolder,
  createShare,
  deleteFolder,
  deleteShare,
  findDrawings,
  listOwnFolders,
  listShared,
  listShares,
  popSnapshot,
  readDrawing,
  renameFolder,
  saveWithSnapshot,
  updateDrawing,
  userForToken,
} from "./store";

import type { Op } from "./drawing/edit";
import type { Scene } from "./store";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
};

const INSTRUCTIONS =
  "The user's own saved Excalidraw drawings, also open in their browser app. Use for diagrams, flowcharts, architecture sketches and whiteboards they want to keep and edit. Flow: find_drawings → read_drawing (summary first; you need ids to edit) → edit_drawing (several ops in one call). edit_drawing returns ids, sizes and warnings, so don't re-read after editing; fix warnings with another edit. Changes show in the open app within about 5 seconds.";

const EDIT_DESCRIPTION = `Creates a drawing or changes one, in one atomic call. ops run in order and may use ids made by earlier ops. Returns final ids, positions, sizes and layout warnings.

Ops
- add: {op, type, id?, text?, x?, y?, w?, h?, place?, color?, frame?, style?}. type: rectangle (default), ellipse, diamond, text, sticky, frame, line
- connect: {op, from, to, text?, id?, elbow?, heads?, color?, style?}: an arrow attached to both shapes
- update: {op, id | ids, text?, x?, y?, dx?, dy?, w?, h?, place?, color?, frame?, style?}
- delete: {op, ids}: also removes their labels and attached arrows
- mermaid: {op, definition}: a flowchart/sequence/class/ER/state diagram as editable shapes, laid out below the drawing when it's next open in the app (ids not known until then)

Ids: give your own short ids on add (e.g. "api") to refer to them later; existing elements can be referred to by id, a 4+ character id prefix, or their exact text.

Position: x,y are absolute canvas px, y down. Or place: {below | right_of | above | left_of: id, gap?, align?: start|center|end}. With neither, a shape goes right of the previous one in this call; the first goes below everything in the drawing.

Style. Defaults are good, so set little: 200×80 rounded boxes, 20px hand-drawn text, black outline.
- Text wraps to the shape's width and the shape grows taller. About 18 characters fit per line in a 200px box. A diamond fits half that and an ellipse about 70%, so make them wider (diamond 240×140).
- Font sizes: 16 small, 20 body, 28 heading, 36 title. Titles are standalone text, not boxes.
- color (${COLOR_NAMES.join(
  ", ",
)}): one name sets outline and pale fill. Use 2 to 4 colors, for meaning.
- Spacing: gap 80 between shapes, 180 or more where an arrow has a label. Give peers the same size; flow left to right or top to bottom.
- frame: a titled region. Add type "frame" with text (title) and ids (children), or set frame on a shape. Frames grow to fit their children.
- sticky: a 250×250 note for comments; its text shrinks to fit.
- style, rarely: {strokeStyle: dashed|dotted, strokeWidth: 1|2|4, fill: solid|hachure|cross-hatch, sharp: true, opacity: 0-100, roughness: 0|1|2, fontSize, textAlign, strokeColor, backgroundColor}.
- Use mermaid for a standard diagram of 8+ nodes. Use ops to place things precisely or to change what exists.`;

const TOOLS = [
  {
    name: "find_drawings",
    description:
      "Lists the user's folders and drawings (own and shared with them), newest first. With query, searches drawing names and the text inside drawings.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        folder_id: { type: "string" },
        limit: { type: "integer", default: 30, maximum: 100 },
      },
    },
    annotations: {
      title: "Find drawings",
      readOnlyHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "read_drawing",
    description:
      'Reads one drawing. view: "summary" (default: shapes with ids and text, connections, frames, layout warnings), "elements" (adds position, size and style per element; 100 per page from offset), "json" (the raw .excalidraw file). ids limits summary/elements to those elements.',
    inputSchema: {
      type: "object",
      required: ["drawing_id"],
      properties: {
        drawing_id: { type: "string" },
        view: { enum: ["summary", "elements", "json"], default: "summary" },
        ids: { type: "array", items: { type: "string" } },
        offset: { type: "integer", default: 0 },
      },
    },
    annotations: {
      title: "Read drawing",
      readOnlyHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "edit_drawing",
    description: EDIT_DESCRIPTION,
    inputSchema: {
      type: "object",
      required: ["ops"],
      properties: {
        drawing_id: {
          type: "string",
          description: "Omit to create a drawing (give name).",
        },
        name: { type: "string" },
        folder_id: { type: "string" },
        ops: {
          type: "array",
          minItems: 1,
          maxItems: MAX_OPS,
          items: {
            type: "object",
            required: ["op"],
            properties: {
              op: { enum: ["add", "connect", "update", "delete", "mermaid"] },
              id: { type: "string" },
              ids: { type: "array", items: { type: "string" } },
              type: {
                enum: [
                  "rectangle",
                  "ellipse",
                  "diamond",
                  "text",
                  "sticky",
                  "frame",
                  "line",
                ],
              },
              text: { type: "string" },
              x: { type: "number" },
              y: { type: "number" },
              w: { type: "number" },
              h: { type: "number" },
              dx: { type: "number" },
              dy: { type: "number" },
              place: {
                type: "object",
                properties: {
                  below: { type: "string" },
                  right_of: { type: "string" },
                  above: { type: "string" },
                  left_of: { type: "string" },
                  gap: { type: "number" },
                  align: { enum: ["start", "center", "end"] },
                },
              },
              from: { type: "string" },
              to: { type: "string" },
              elbow: { type: "boolean" },
              heads: { enum: ["end", "both", "none"] },
              color: { enum: COLOR_NAMES },
              frame: { type: ["string", "null"] },
              style: { type: "object" },
              definition: { type: "string" },
            },
          },
        },
      },
    },
    annotations: {
      title: "Draw / edit",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "organize",
    description:
      'Changes a folder or drawing. type "drawing" with id: rename (name), move (folder_id; null for top level), share (share_with: the full list of emails; [] stops sharing), undo (revert: true restores the drawing as it was before the last AI edit; repeat to go further back). type "folder": with no id creates one (name); with id: rename (name), share (share_with), delete (delete: true; its drawings move to the top level).',
    inputSchema: {
      type: "object",
      required: ["type"],
      properties: {
        type: { enum: ["drawing", "folder"] },
        id: { type: "string" },
        name: { type: "string" },
        folder_id: { type: ["string", "null"] },
        share_with: { type: "array", items: { type: "string" } },
        revert: { type: "boolean" },
        delete: { type: "boolean" },
      },
    },
    annotations: {
      title: "Organize",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

class ToolError extends Error {}

const asString = (value: unknown, name: string) => {
  if (typeof value !== "string" || !value.trim()) {
    throw new ToolError(`${name} is required`);
  }
  return value.trim();
};

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

// -----------------------------------------------------------------------------
// tools
// -----------------------------------------------------------------------------

const findTool = async (env: Env, user: string, args: Record<string, any>) => {
  const [folders, shared, drawings] = await Promise.all([
    listOwnFolders(env, user),
    listShared(env, user),
    findDrawings(env, user, {
      query: typeof args.query === "string" ? args.query : undefined,
      folderId: typeof args.folder_id === "string" ? args.folder_id : undefined,
      limit: typeof args.limit === "number" ? args.limit : undefined,
    }),
  ]);
  const allFolders = [...folders, ...shared.folders];
  const folderName = new Map(allFolders.map((f) => [f.id, f.name]));
  const lines: string[] = [];
  if (allFolders.length) {
    lines.push(
      `folders: ${allFolders
        .map(
          (f) =>
            `${f.id.slice(0, 8)} "${f.name}"${
              f.owner !== user ? ` (shared by ${f.owner})` : ""
            }`,
        )
        .join(" | ")}`,
    );
  }
  lines.push(
    `drawings (${drawings.length}${
      args.query ? ` matching "${args.query}"` : ""
    }, newest first):`,
  );
  for (const d of drawings) {
    lines.push(
      `${d.id.slice(0, 8)} "${d.name}"${
        d.folderId
          ? ` in ${folderName.get(d.folderId) ?? d.folderId.slice(0, 8)}`
          : ""
      } · ${day(d.updatedAt)} · ${d.elementCount} elements${
        d.owner !== user ? ` · shared by ${d.owner}` : ""
      }${d.match ? ` · match: "${d.match}"` : ""}`,
    );
  }
  if (!drawings.length) {
    lines.push("(none)");
  }
  return lines.join("\n");
};

/** finds a drawing by full id or an 8-character prefix as find_drawings shows */
const resolveDrawingId = async (env: Env, user: string, ref: unknown) => {
  const id = asString(ref, "drawing_id");
  if (id.length >= 32) {
    return id;
  }
  const matches = (await findDrawings(env, user, { limit: 100 })).filter((d) =>
    d.id.startsWith(id),
  );
  if (matches.length !== 1) {
    throw new ToolError(
      matches.length
        ? `drawing id "${id}" is ambiguous`
        : `no drawing "${id}" (use find_drawings)`,
    );
  }
  return matches[0].id;
};

const resolveFolderId = async (env: Env, user: string, ref: unknown) => {
  if (ref === null || ref === undefined) {
    return null;
  }
  const id = asString(ref, "folder_id");
  const folders = [
    ...(await listOwnFolders(env, user)),
    ...(await listShared(env, user)).folders,
  ];
  const match = folders.filter((f) => f.id === id || f.id.startsWith(id));
  if (match.length !== 1) {
    throw new ToolError(`no folder "${id}" (use find_drawings)`);
  }
  return match[0].id;
};

const readTool = async (env: Env, user: string, args: Record<string, any>) => {
  const id = await resolveDrawingId(env, user, args.drawing_id);
  const drawing = await readDrawing(env, user, id);
  const elements = drawing.data.elements as any[];
  const ids = Array.isArray(args.ids) ? (args.ids as string[]) : undefined;
  switch (args.view ?? "summary") {
    case "summary":
      return summaryView(
        drawing,
        elements,
        drawing.data.pending?.length ?? 0,
        ids,
      );
    case "elements":
      return elementsView(elements, Number(args.offset) || 0, ids);
    case "json":
      return jsonView(drawing.data as any);
  }
  throw new ToolError('view is "summary", "elements" or "json"');
};

const editTool = async (env: Env, user: string, args: Record<string, any>) => {
  const actor = `mcp:${user}`;
  const ops = args.ops as Op[];
  if (!Array.isArray(ops) || !ops.length) {
    throw new ToolError("ops must be a non-empty list");
  }

  let id: string;
  let created = false;
  if (args.drawing_id) {
    id = await resolveDrawingId(env, user, args.drawing_id);
  } else {
    // a mistake in the ops shouldn't leave an empty drawing behind
    applyOps([], ops);
    const drawing = await createDrawing(
      env,
      user,
      {
        name: asString(args.name, "name (or drawing_id)"),
        folderId: await resolveFolderId(env, user, args.folder_id),
      },
      actor,
    );
    id = drawing.id;
    created = true;
  }

  // re-applied on a fresh copy if someone saves in between
  for (let attempt = 0; attempt < 4; attempt++) {
    const drawing = await readDrawing(env, user, id);
    const result = applyOps(drawing.data.elements as any[], ops);
    const data: Scene = {
      ...drawing.data,
      elements: result.elements,
      pending: [...(drawing.data.pending ?? []), ...result.pending],
    };
    try {
      await saveWithSnapshot(env, user, id, data, drawing.updatedAt, actor);
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) {
        continue;
      }
      throw error;
    }

    const live = result.elements.filter((e) => !e.isDeleted);
    const byId = new Map(live.map((e) => [e.id, e]));
    const short = (eid: string) => shortIdFor(eid, live);
    const describe = (eid: string) => {
      const e = byId.get(eid);
      if (!e || (e.type === "text" && e.containerId)) {
        return null;
      }
      if (e.type === "arrow") {
        return `${short(eid)} arrow ${
          e.startBinding ? short(e.startBinding.elementId) : "·"
        }→${e.endBinding ? short(e.endBinding.elementId) : "·"}`;
      }
      return `${short(eid)} ${
        e.type === "stickynote" ? "sticky" : e.type
      } ${Math.round(e.x)},${Math.round(e.y)} ${Math.round(
        e.width,
      )}×${Math.round(e.height)}`;
    };
    const added = result.added.map(describe).filter(Boolean);
    const updated = result.updated.map(describe).filter(Boolean);
    const lines = [
      `ok ${id.slice(0, 8)} "${drawing.name}"${created ? " (new)" : ""}: ${
        added.length
      } added, ${updated.length} updated, ${
        result.deleted.filter(
          (d) => !result.elements.find((e) => e.id === d)?.containerId,
        ).length
      } deleted${
        result.pending.length ? `, ${result.pending.length} Mermaid queued` : ""
      }`,
    ];
    if (added.length) {
      lines.push(`added: ${added.join(" | ")}`);
    }
    if (updated.length) {
      lines.push(`updated: ${updated.join(" | ")}`);
    }
    if (result.pending.length) {
      lines.push(
        "mermaid: laid out below the drawing when it's next open in the app; read it after that for its ids",
      );
    }
    lines.push(
      result.warnings.length
        ? `warnings: ${result.warnings.join(" | ")}`
        : "warnings: none",
    );
    return lines.join("\n");
  }
  throw new ToolError("the drawing keeps changing; try again");
};

const syncShares = async (
  env: Env,
  user: string,
  type: "folder" | "drawing",
  id: string,
  emails: unknown,
) => {
  if (!Array.isArray(emails)) {
    throw new ToolError("share_with must be a list of emails");
  }
  const wanted = new Set(
    emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean),
  );
  const current = await listShares(env, user, type, id);
  for (const share of current) {
    if (!wanted.has(share.sharedWith)) {
      await deleteShare(env, user, share.id);
    }
  }
  const have = new Set(current.map((s) => s.sharedWith));
  for (const email of wanted) {
    if (!have.has(email)) {
      await createShare(env, user, { type, id, email });
    }
  }
  return wanted.size ? `shared with ${[...wanted].join(", ")}` : "not shared";
};

/** writes a snapshot back with versions above the current ones, so open apps take it */
const revertDrawing = async (env: Env, user: string, id: string) => {
  const snapshot = await popSnapshot(env, user, id);
  if (!snapshot) {
    throw new ToolError("no earlier AI edit to undo");
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const drawing = await readDrawing(env, user, id);
    const current = new Map(
      (drawing.data.elements as any[]).map((e) => [e.id, e]),
    );
    const restored = (snapshot.data.elements as any[]).map((e) => ({
      ...e,
      version: Math.max(e.version ?? 1, current.get(e.id)?.version ?? 0) + 1,
      versionNonce: Math.floor(Math.random() * 2 ** 31),
      updated: Date.now(),
    }));
    const restoredIds = new Set(restored.map((e) => e.id));
    for (const e of current.values()) {
      if (!restoredIds.has(e.id)) {
        // added after the snapshot: deleted, so open apps drop it too
        restored.push({
          ...e,
          isDeleted: true,
          version: (e.version ?? 1) + 1,
          updated: Date.now(),
        });
      }
    }
    try {
      await updateDrawing(
        env,
        user,
        id,
        {
          data: { ...snapshot.data, elements: restored },
          baseUpdatedAt: drawing.updatedAt,
        },
        `mcp:${user}`,
      );
      return `ok: restored as of ${new Date(snapshot.createdAt)
        .toISOString()
        .slice(0, 16)}`;
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 409)) {
        throw error;
      }
    }
  }
  throw new ToolError("the drawing keeps changing; try again");
};

const organizeTool = async (
  env: Env,
  user: string,
  args: Record<string, any>,
) => {
  const done: string[] = [];
  if (args.type === "folder") {
    if (!args.id) {
      const folder = await createFolder(env, user, asString(args.name, "name"));
      done.push(`created folder ${folder.id.slice(0, 8)} "${folder.name}"`);
      if (args.share_with) {
        done.push(
          await syncShares(env, user, "folder", folder.id, args.share_with),
        );
      }
      return `ok ${done.join(" · ")}`;
    }
    const id = (await resolveFolderId(env, user, args.id))!;
    if (args.delete) {
      await deleteFolder(env, user, id);
      return `ok deleted folder ${id.slice(
        0,
        8,
      )}; its drawings moved to the top level`;
    }
    if (args.name !== undefined) {
      await renameFolder(env, user, id, asString(args.name, "name"));
      done.push(`renamed to "${args.name}"`);
    }
    if (args.share_with !== undefined) {
      done.push(await syncShares(env, user, "folder", id, args.share_with));
    }
    if (!done.length) {
      throw new ToolError("nothing to change: give name, share_with or delete");
    }
    return `ok folder ${id.slice(0, 8)} · ${done.join(" · ")}`;
  }

  if (args.type !== "drawing") {
    throw new ToolError('type is "drawing" or "folder"');
  }
  const id = await resolveDrawingId(env, user, args.id);
  if (args.delete) {
    throw new ToolError("drawings can only be deleted in the app");
  }
  if (args.revert) {
    return revertDrawing(env, user, id);
  }
  if (args.name !== undefined) {
    await updateDrawing(
      env,
      user,
      id,
      { name: asString(args.name, "name") },
      `mcp:${user}`,
    );
    done.push(`renamed to "${args.name}"`);
  }
  if ("folder_id" in args) {
    const folderId = await resolveFolderId(env, user, args.folder_id);
    await updateDrawing(env, user, id, { folderId }, `mcp:${user}`);
    done.push(
      folderId
        ? `moved to folder ${folderId.slice(0, 8)}`
        : "moved to the top level",
    );
  }
  if (args.share_with !== undefined) {
    done.push(await syncShares(env, user, "drawing", id, args.share_with));
  }
  if (!done.length) {
    throw new ToolError(
      "nothing to change: give name, folder_id, share_with or revert",
    );
  }
  return `ok drawing ${id.slice(0, 8)} · ${done.join(" · ")}`;
};

const callTool = async (
  env: Env,
  user: string,
  name: string,
  args: Record<string, any>,
): Promise<string> => {
  switch (name) {
    case "find_drawings":
      return findTool(env, user, args);
    case "read_drawing":
      return readTool(env, user, args);
    case "edit_drawing":
      return editTool(env, user, args);
    case "organize":
      return organizeTool(env, user, args);
  }
  throw new ToolError(`Unknown tool: ${name}`);
};

// -----------------------------------------------------------------------------
// JSON-RPC
// -----------------------------------------------------------------------------

const handleMessage = async (
  env: Env,
  user: string,
  message: JsonRpcRequest,
) => {
  const reply = (result: unknown) => ({
    jsonrpc: "2.0",
    id: message.id ?? null,
    result,
  });
  const error = (code: number, text: string) => ({
    jsonrpc: "2.0",
    id: message.id ?? null,
    error: { code, message: text },
  });

  if (
    !message ||
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string"
  ) {
    return error(-32600, "Invalid request");
  }
  // notifications get no response
  if (message.id === undefined) {
    return null;
  }

  switch (message.method) {
    case "initialize": {
      const requested = message.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "excalidraw", version: "2.0.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = message.params?.name;
      const args = (message.params?.arguments ?? {}) as Record<string, any>;
      try {
        const text = await callTool(env, user, String(name), args);
        return reply({ content: [{ type: "text", text }] });
      } catch (e) {
        if (
          e instanceof ToolError ||
          e instanceof HttpError ||
          e instanceof OpError
        ) {
          return reply({
            content: [{ type: "text", text: e.message }],
            isError: true,
          });
        }
        throw e;
      }
    }
  }
  return error(-32601, `Method not found: ${message.method}`);
};

export const handleMcp = async (request: Request, env: Env) => {
  if (request.method !== "POST") {
    // no server-sent event stream: every response comes back as JSON
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "POST" },
    });
  }

  const token = request.headers
    .get("authorization")
    ?.match(/^Bearer\s+(exd_[A-Za-z0-9_-]+)$/)?.[1];
  const user = token ? await userForToken(env, token) : null;
  const allowed = allowedEmails(env);
  if (!user || (allowed.length && !allowed.includes(user))) {
    return json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32001,
          message:
            "Missing or invalid token. Make one in the app: My drawings → AI access.",
        },
      },
      401,
    );
  }

  const body = await readJSON<JsonRpcRequest | JsonRpcRequest[]>(
    request,
    2_000_000,
  );
  if (Array.isArray(body)) {
    // one at a time: two edits to one drawing mustn't race
    const replies = [];
    for (const message of body) {
      const response = await handleMessage(env, user, message);
      if (response) {
        replies.push(response);
      }
    }
    return replies.length ? json(replies) : new Response(null, { status: 202 });
  }
  const response = await handleMessage(env, user, body);
  return response ? json(response) : new Response(null, { status: 202 });
};
