/**
 * How a drawing's scene is stored: gzipped JSON in a BLOB. Pen strokes are
 * long lists of numbers that shrink about 4x, which keeps big hand-drawn
 * boards under D1's 2 MB limit per value. Drawings saved before compression
 * are plain JSON text and are still read as they are.
 *
 * The app gzips scenes itself before uploading them, and reads them back
 * gzipped, so the Worker only unzips to check a save and never zips a big
 * scene on the app's path (CPU time is short on the free plan).
 */

import { HttpError } from "./http";

import type { Scene } from "./store";

// D1 can't store a value bigger than 2 MB
export const MAX_STORED_SCENE_BYTES = 1_900_000;
/** a scene unzipped bigger than this is refused (and can't blow up memory) */
export const MAX_SCENE_JSON_BYTES = 40_000_000;
/** the text kept for search; enough to find a drawing by its words */
const MAX_SEARCH_TEXT = 20_000;

export type StoredScene = {
  /** gzipped scene JSON */
  bytes: Uint8Array;
  elementCount: number;
  searchText: string;
};

const isGzip = (bytes: Uint8Array) =>
  bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

const collect = async (stream: ReadableStream<Uint8Array>, max: number) => {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    length += value.length;
    if (length > max) {
      await reader.cancel();
      throw new HttpError(413, "Drawing is too large to save");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
};

export const gzip = (text: string) =>
  collect(
    new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
    Infinity,
  );

const gunzip = async (bytes: Uint8Array) => {
  try {
    const out = await collect(
      new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
      MAX_SCENE_JSON_BYTES,
    );
    return new TextDecoder().decode(out);
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(400, "Invalid drawing data");
  }
};

/** a stored `data` value as bytes (gzip) or text (older drawings) */
export const storedValue = (value: unknown): Uint8Array | string => {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value as number[]);
  }
  throw new HttpError(500, "Unreadable drawing data");
};

export const decodeScene = async (value: unknown): Promise<Scene> => {
  const stored = storedValue(value);
  const text = typeof stored === "string" ? stored : await gunzip(stored);
  return JSON.parse(text) as Scene;
};

/** checks a scene and keeps only what's saved of it */
export const cleanScene = (data: unknown): Scene => {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new HttpError(400, "Invalid drawing data");
  }
  const scene = data as Scene;
  if (!Array.isArray(scene.elements)) {
    throw new HttpError(400, "Invalid drawing data");
  }
  return {
    elements: scene.elements,
    appState:
      scene.appState && typeof scene.appState === "object"
        ? scene.appState
        : {},
    ...(scene.pending?.length ? { pending: scene.pending } : {}),
  };
};

const sceneInfo = (scene: Scene) => {
  let searchText = "";
  for (const element of scene.elements as any[]) {
    if (
      element &&
      !element.isDeleted &&
      typeof element.text === "string" &&
      element.text
    ) {
      searchText += `${element.text}\n`;
      if (searchText.length > MAX_SEARCH_TEXT) {
        searchText = searchText.slice(0, MAX_SEARCH_TEXT);
        break;
      }
    }
  }
  return { elementCount: scene.elements.length, searchText };
};

const checkStoredSize = (bytes: Uint8Array) => {
  if (bytes.length > MAX_STORED_SCENE_BYTES) {
    throw new HttpError(
      413,
      "Drawing is too large to save, even compressed (max 1.9 MB)",
    );
  }
};

/** zips a scene the Worker made or got as JSON (MCP, small app requests) */
export const encodeScene = async (data: unknown): Promise<StoredScene> => {
  const scene = cleanScene(data);
  const text = JSON.stringify(scene);
  if (text.length > MAX_SCENE_JSON_BYTES) {
    throw new HttpError(413, "Drawing is too large to save");
  }
  const bytes = await gzip(text);
  checkStoredSize(bytes);
  return { bytes, ...sceneInfo(scene) };
};

/**
 * Takes a scene the app gzipped: checks it unzips to a scene, and stores the
 * bytes as they came.
 */
export const acceptGzippedScene = async (
  bytes: Uint8Array,
): Promise<StoredScene> => {
  if (!isGzip(bytes)) {
    throw new HttpError(400, "Invalid drawing data");
  }
  checkStoredSize(bytes);
  let scene: Scene;
  try {
    scene = cleanScene(JSON.parse(await gunzip(bytes)));
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(400, "Invalid drawing data");
  }
  return { bytes, ...sceneInfo(scene) };
};
