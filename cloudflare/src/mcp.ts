/**
 * An MCP server (streamable HTTP, stateless JSON responses) at /mcp, so AI
 * tools can read and draw in the user's drawings. Each request carries one of
 * the user's AI tokens (`Authorization: Bearer exd_…`), made in the app.
 *
 * AI can't lay out Excalidraw elements the way the editor does, so what it
 * adds is queued on the drawing (Scene.pending) as simple shapes or a Mermaid
 * diagram, and the app turns them into real elements the next time the
 * drawing is open (within seconds if it's open already).
 */

import { allowedEmails, HttpError, json, readJSON } from "./http";
import {
  addPending,
  createDrawing,
  createFolder,
  listOwnDrawings,
  listOwnFolders,
  listShared,
  readDrawing,
  updateDrawing,
  userForToken,
} from "./store";

import type { PendingOp } from "./store";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_ELEMENTS = 300;
const MAX_MERMAID = 20_000;

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
};

const SHAPE_TYPES = [
  "rectangle",
  "ellipse",
  "diamond",
  "text",
  "arrow",
  "line",
] as const;

const elementsSchema = {
  type: "array",
  maxItems: MAX_ELEMENTS,
  description:
    "Shapes to add, as Excalidraw element skeletons. Coordinates are in pixels, x to the right and y down; a typical box is 160x80. They're placed below what's already in the drawing, keeping their positions relative to each other.",
  items: {
    type: "object",
    required: ["type"],
    properties: {
      type: { type: "string", enum: SHAPE_TYPES },
      id: {
        type: "string",
        description: "Your own id, so arrows can point at this shape",
      },
      x: { type: "number" },
      y: { type: "number" },
      width: { type: "number" },
      height: { type: "number" },
      text: { type: "string", description: "For type text: the text" },
      label: {
        type: "object",
        description: "Text inside a shape or on an arrow",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      start: {
        type: "object",
        description: "For arrows: the shape it starts at",
        properties: { id: { type: "string" } },
      },
      end: {
        type: "object",
        description: "For arrows: the shape it points to",
        properties: { id: { type: "string" } },
      },
      points: {
        type: "array",
        description:
          "For arrows and lines without start/end: points relative to x,y, e.g. [[0,0],[200,0]]",
        items: { type: "array", items: { type: "number" } },
      },
      strokeColor: { type: "string", description: "e.g. #1e1e1e" },
      backgroundColor: { type: "string", description: "e.g. #a5d8ff" },
      fillStyle: { type: "string", enum: ["solid", "hachure", "cross-hatch"] },
      fontSize: { type: "number" },
    },
  },
};

const mermaidSchema = {
  type: "string",
  description:
    "A Mermaid diagram definition (flowchart, sequenceDiagram, classDiagram, …), turned into editable shapes. Usually the easiest way to draw a diagram.",
};

const TOOLS = [
  {
    name: "list_drawings",
    description:
      "Lists the user's folders and drawings, and the ones others shared with them.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_drawing",
    description:
      "Reads a drawing: its name, folder, and a summary of every shape (type, position, size, text, colors, what arrows connect).",
    inputSchema: {
      type: "object",
      required: ["drawing_id"],
      properties: { drawing_id: { type: "string" } },
    },
  },
  {
    name: "create_drawing",
    description:
      "Creates a drawing, optionally in a folder and with shapes or a Mermaid diagram in it. Returns its id.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        folder_id: { type: "string" },
        elements: elementsSchema,
        mermaid: mermaidSchema,
      },
    },
  },
  {
    name: "add_to_drawing",
    description:
      "Adds shapes and/or a Mermaid diagram to an existing drawing, below what's there.",
    inputSchema: {
      type: "object",
      required: ["drawing_id"],
      properties: {
        drawing_id: { type: "string" },
        elements: elementsSchema,
        mermaid: mermaidSchema,
      },
    },
  },
  {
    name: "create_folder",
    description: "Creates a folder. Returns its id.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: { name: { type: "string" } },
    },
  },
  {
    name: "rename_drawing",
    description: "Renames a drawing.",
    inputSchema: {
      type: "object",
      required: ["drawing_id", "name"],
      properties: { drawing_id: { type: "string" }, name: { type: "string" } },
    },
  },
  {
    name: "move_drawing",
    description:
      "Moves one of the user's own drawings into a folder, or out of any folder with folder_id null.",
    inputSchema: {
      type: "object",
      required: ["drawing_id", "folder_id"],
      properties: {
        drawing_id: { type: "string" },
        folder_id: { type: ["string", "null"] },
      },
    },
  },
];

class ToolError extends Error {}

const opId = () => `ai-${crypto.randomUUID().slice(0, 8)}`;

const asString = (value: unknown, name: string) => {
  if (typeof value !== "string" || !value.trim()) {
    throw new ToolError(`${name} is required`);
  }
  return value;
};

const pendingOps = (args: Record<string, unknown>): PendingOp[] => {
  const ops: PendingOp[] = [];
  if (args.elements !== undefined) {
    if (!Array.isArray(args.elements)) {
      throw new ToolError("elements must be an array");
    }
    if (args.elements.length > MAX_ELEMENTS) {
      throw new ToolError(`at most ${MAX_ELEMENTS} elements at a time`);
    }
    for (const element of args.elements) {
      if (
        !element ||
        typeof element !== "object" ||
        !SHAPE_TYPES.includes((element as { type?: any }).type)
      ) {
        throw new ToolError(
          `every element needs a type: one of ${SHAPE_TYPES.join(", ")}`,
        );
      }
    }
    if (args.elements.length) {
      ops.push({ id: opId(), kind: "elements", elements: args.elements });
    }
  }
  if (args.mermaid !== undefined) {
    if (typeof args.mermaid !== "string" || !args.mermaid.trim()) {
      throw new ToolError("mermaid must be a non-empty string");
    }
    if (args.mermaid.length > MAX_MERMAID) {
      throw new ToolError("mermaid definition is too long");
    }
    ops.push({ id: opId(), kind: "mermaid", definition: args.mermaid });
  }
  return ops;
};

/** a compact, AI-readable view of a drawing's elements */
const summarize = (elements: any[]) => {
  const live = elements.filter((e) => e && !e.isDeleted);
  const textById = new Map<string, string>();
  for (const e of live) {
    if (e.type === "text" && e.containerId) {
      textById.set(e.containerId, e.text);
    }
  }
  const round = (n: unknown) =>
    typeof n === "number" ? Math.round(n) : undefined;
  return live
    .filter((e) => !(e.type === "text" && e.containerId))
    .slice(0, 1000)
    .map((e) => ({
      id: e.id,
      type: e.type,
      x: round(e.x),
      y: round(e.y),
      width: round(e.width),
      height: round(e.height),
      text: e.type === "text" ? e.text : textById.get(e.id),
      strokeColor: e.strokeColor,
      backgroundColor:
        e.backgroundColor === "transparent" ? undefined : e.backgroundColor,
      from: e.startBinding?.elementId,
      to: e.endBinding?.elementId,
      frame: e.frameId ?? undefined,
    }));
};

const callTool = async (
  env: Env,
  user: string,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> => {
  const actor = `mcp:${user}`;
  switch (name) {
    case "list_drawings": {
      const [folders, drawings, shared] = await Promise.all([
        listOwnFolders(env, user),
        listOwnDrawings(env, user),
        listShared(env, user),
      ]);
      const slim = (d: {
        id: string;
        name: string;
        folderId: string | null;
        updatedAt: number;
      }) => ({
        id: d.id,
        name: d.name,
        folder_id: d.folderId,
        updated_at: new Date(d.updatedAt).toISOString(),
      });
      return {
        folders: folders.map((f) => ({ id: f.id, name: f.name })),
        drawings: drawings.map(slim),
        shared_with_me: {
          folders: shared.folders.map((f) => ({
            id: f.id,
            name: f.name,
            owner: f.owner,
          })),
          drawings: shared.drawings.map((d) => ({
            ...slim(d),
            owner: d.owner,
          })),
        },
      };
    }
    case "get_drawing": {
      const drawing = await readDrawing(
        env,
        user,
        asString(args.drawing_id, "drawing_id"),
      );
      return {
        id: drawing.id,
        name: drawing.name,
        folder_id: drawing.folderId,
        owner: drawing.owner,
        updated_at: new Date(drawing.updatedAt).toISOString(),
        elements: summarize(drawing.data.elements),
        not_laid_out_yet: drawing.data.pending?.length
          ? {
              note: "Added by AI and waiting for the app to open the drawing and lay them out.",
              additions: drawing.data.pending,
            }
          : undefined,
      };
    }
    case "create_drawing": {
      const ops = pendingOps(args);
      const drawing = await createDrawing(
        env,
        user,
        {
          name: asString(args.name, "name"),
          folderId: args.folder_id ?? null,
          data: { elements: [], appState: {}, pending: ops },
        },
        actor,
      );
      return {
        id: drawing.id,
        name: drawing.name,
        note: ops.length
          ? "Created. The shapes appear when the drawing is opened in the app."
          : "Created.",
      };
    }
    case "add_to_drawing": {
      const id = asString(args.drawing_id, "drawing_id");
      const ops = pendingOps(args);
      if (!ops.length) {
        throw new ToolError("give elements and/or mermaid");
      }
      for (const op of ops) {
        await addPending(env, user, id, op, actor);
      }
      return {
        ok: true,
        note: "Added. If the drawing is open in the app it shows up within a few seconds; otherwise when it's next opened.",
      };
    }
    case "create_folder": {
      const folder = await createFolder(env, user, asString(args.name, "name"));
      return { id: folder.id, name: folder.name };
    }
    case "rename_drawing": {
      await updateDrawing(
        env,
        user,
        asString(args.drawing_id, "drawing_id"),
        { name: asString(args.name, "name") },
        actor,
      );
      return { ok: true };
    }
    case "move_drawing": {
      await updateDrawing(
        env,
        user,
        asString(args.drawing_id, "drawing_id"),
        { folderId: args.folder_id ?? null },
        actor,
      );
      return { ok: true };
    }
  }
  throw new ToolError(`Unknown tool: ${name}`);
};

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
        serverInfo: { name: "excalidraw", version: "1.0.0" },
        instructions:
          "The user's Excalidraw drawings. Use list_drawings to find drawings, get_drawing to read one, and create_drawing / add_to_drawing to draw. For diagrams, prefer the mermaid argument; use elements for free-form layouts.",
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = message.params?.name;
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const result = await callTool(env, user, String(name), args);
        return reply({
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        });
      } catch (e) {
        if (e instanceof ToolError || e instanceof HttpError) {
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
    const replies = (
      await Promise.all(body.map((m) => handleMessage(env, user, m)))
    ).filter(Boolean);
    return replies.length ? json(replies) : new Response(null, { status: 202 });
  }
  const response = await handleMessage(env, user, body);
  return response ? json(response) : new Response(null, { status: 202 });
};
