/**
 * Talks to the self-hosted Worker in `cloudflare/`. Cloudflare Access signs
 * the user in before the app loads, and its cookie goes along with every
 * request, so there's no token handling here.
 */

import type { ExcalidrawElement, FileId } from "@excalidraw/element/types";
import type { AppState, BinaryFileData } from "@excalidraw/excalidraw/types";

export const isSelfHosted = import.meta.env.VITE_APP_SELF_HOSTED === "true";

export type CloudFolder = {
  id: string;
  name: string;
  owner: string;
  createdAt: number;
  updatedAt: number;
};

export type CloudDrawingMeta = {
  id: string;
  name: string;
  folderId: string | null;
  owner: string;
  createdAt: number;
  updatedAt: number;
  updatedBy: string | null;
};

/** an addition AI made through MCP, for the app to lay out */
export type PendingOp = { id: string } & (
  | { kind: "elements"; elements: unknown[] }
  | { kind: "mermaid"; definition: string }
);

export type CloudScene = {
  elements: readonly ExcalidrawElement[];
  appState: Partial<AppState>;
  pending?: PendingOp[];
};

export type CloudDrawing = CloudDrawingMeta & {
  access: "owner" | "shared";
  data: CloudScene;
};

export type CloudShare = {
  id: string;
  resourceType: "folder" | "drawing";
  resourceId: string;
  sharedWith: string;
  createdAt: number;
};

export type CloudToken = {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
};

export class CloudError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const toCloudError = async (response: Response) => {
  let message = response.statusText;
  try {
    const data = await response.json();
    message = data.error || message;
  } catch {
    // not JSON (e.g. the Access sign-in page after the session expired)
  }
  return new CloudError(response.status, message);
};

/** gzips a scene in the browser, so big hand-drawn boards fit the server */
const gzipJSON = (value: unknown) =>
  new Response(
    new Blob([JSON.stringify(value)])
      .stream()
      .pipeThrough(new CompressionStream("gzip")),
  ).blob();

const request = async <T>(
  method: string,
  path: string,
  body?: unknown,
  opts?: { keepalive?: boolean },
): Promise<T> => {
  const response = await fetch(`/api/${path}`, {
    method,
    credentials: "same-origin",
    keepalive: opts?.keepalive,
    headers: {
      // the Worker refuses writes without it (see cloudflare/src/index.ts)
      "x-requested-with": "excalidraw",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    throw await toCloudError(response);
  }
  return response.json();
};

const fileQuery = (drawingId: string | null) =>
  drawingId ? `?drawing=${encodeURIComponent(drawingId)}` : "";

export const cloudApi = {
  me: () => request<{ email: string }>("GET", "me"),

  listFolders: () => request<CloudFolder[]>("GET", "folders"),
  createFolder: (name: string) =>
    request<CloudFolder>("POST", "folders", { name }),
  renameFolder: (id: string, name: string) =>
    request<{ ok: true }>("PATCH", `folders/${id}`, { name }),
  deleteFolder: (id: string) =>
    request<{ ok: true }>("DELETE", `folders/${id}`),

  listDrawings: () => request<CloudDrawingMeta[]>("GET", "drawings"),
  listShared: () =>
    request<{ folders: CloudFolder[]; drawings: CloudDrawingMeta[] }>(
      "GET",
      "shared",
    ),
  /** an empty drawing; its scene goes up with saveScene */
  createDrawing: (input: { name: string; folderId: string | null }) =>
    request<CloudDrawingMeta>("POST", "drawings", input),
  /** the scene comes gzipped (the browser unzips it), the details in a header */
  getDrawing: async (id: string): Promise<CloudDrawing> => {
    const response = await fetch(`/api/drawings/${id}/data`, {
      credentials: "same-origin",
    });
    if (!response.ok) {
      throw await toCloudError(response);
    }
    const meta = JSON.parse(
      decodeURIComponent(response.headers.get("x-drawing") ?? ""),
    );
    return { ...meta, data: await response.json() };
  },
  /**
   * Saves a drawing's scene, gzipped. Refused with 409 if someone saved since
   * `baseUpdatedAt`. With `keepalive` (the page is closing) there's no time
   * to zip, so it goes as JSON.
   */
  saveScene: async (
    id: string,
    scene: CloudScene,
    baseUpdatedAt: number | null,
    opts?: { keepalive?: boolean },
  ): Promise<{ ok: true; updatedAt: number; updatedBy: string }> => {
    const body = opts?.keepalive
      ? JSON.stringify(scene)
      : await gzipJSON(scene);
    const response = await fetch(
      `/api/drawings/${id}/data${
        baseUpdatedAt !== null ? `?base=${baseUpdatedAt}` : ""
      }`,
      {
        method: "PUT",
        credentials: "same-origin",
        keepalive: opts?.keepalive,
        headers: {
          "x-requested-with": "excalidraw",
          "content-type": opts?.keepalive
            ? "application/json"
            : "application/gzip",
        },
        body,
      },
    );
    if (!response.ok) {
      throw await toCloudError(response);
    }
    return response.json();
  },
  getVersion: (id: string) =>
    request<{ updatedAt: number; updatedBy: string | null }>(
      "GET",
      `drawings/${id}/version`,
    ),
  updateDrawing: (
    id: string,
    patch: {
      name?: string;
      folderId?: string | null;
    },
    opts?: { keepalive?: boolean },
  ) =>
    request<{ ok: true; updatedAt: number; updatedBy: string }>(
      "PATCH",
      `drawings/${id}`,
      patch,
      opts,
    ),
  deleteDrawing: (id: string) =>
    request<{ ok: true }>("DELETE", `drawings/${id}`),

  listShares: (type: "folder" | "drawing", id: string) =>
    request<CloudShare[]>(
      "GET",
      `shares?type=${type}&id=${encodeURIComponent(id)}`,
    ),
  share: (type: "folder" | "drawing", id: string, email: string) =>
    request<CloudShare>("POST", "shares", { type, id, email }),
  unshare: (shareId: string) =>
    request<{ ok: true }>("DELETE", `shares/${shareId}`),

  listTokens: () => request<CloudToken[]>("GET", "tokens"),
  createToken: (name: string) =>
    request<CloudToken & { token: string }>("POST", "tokens", { name }),
  deleteToken: (id: string) => request<{ ok: true }>("DELETE", `tokens/${id}`),

  uploadFile: (file: BinaryFileData, drawingId: string | null) =>
    request<{ ok: true }>(
      "PUT",
      `files/${encodeURIComponent(file.id)}${fileQuery(drawingId)}`,
      { mimeType: file.mimeType, dataURL: file.dataURL },
    ),
  getFile: async (
    id: FileId,
    drawingId: string | null,
  ): Promise<BinaryFileData> => {
    const response = await fetch(
      `/api/files/${encodeURIComponent(id)}${fileQuery(drawingId)}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) {
      throw new CloudError(response.status, "Couldn't load image");
    }
    const blob = await response.blob();
    const dataURL = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return {
      id,
      mimeType: blob.type as BinaryFileData["mimeType"],
      dataURL: dataURL as BinaryFileData["dataURL"],
      created: Number(response.headers.get("x-file-created")) || Date.now(),
    };
  },
};
