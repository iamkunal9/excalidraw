/**
 * Keeps the canvas in sync with the user's drawings on the self-hosted
 * Worker.
 *
 * The browser's local copy (LocalData) stays the working copy, as on
 * excalidraw.com. On top of it, the open drawing's id is kept in
 * localStorage, and every change to the canvas is saved to that drawing on
 * the server a moment later. Until the server confirms a save, the drawing is
 * marked dirty in localStorage, so a reload before then keeps the local copy
 * (and saves it) instead of loading the older one from the server.
 *
 * A drawing can be open in several places at once (shared with someone, or
 * changed by AI through MCP). Every save says which version it builds on; if
 * someone else saved in between, the server refuses it and sends their
 * version, which is merged with the local one element by element (as live
 * collaboration does) before saving again. Scenes go up and come down
 * gzipped, so big hand-drawn boards fit. An open drawing also checks every
 * few seconds for someone else's save and merges it in.
 */

import { CaptureUpdateAction, reconcileElements } from "@excalidraw/excalidraw";
import {
  restoreAppState,
  restoreElements,
} from "@excalidraw/excalidraw/data/restore";
import { cleanAppStateForExport } from "@excalidraw/excalidraw/appState";
import {
  getNonDeletedElements,
  hashElementsVersion,
  isInitializedImageElement,
} from "@excalidraw/element";

import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type {
  ExcalidrawElement,
  FileId,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";

import { appJotaiStore, atom } from "../app-jotai";
import { LocalData } from "../data/LocalData";
import { updateStaleImageStatuses } from "../data/FileManager";

import { CloudError, cloudApi } from "./api";
import { layOutPendingOps } from "./pendingOps";

import type {
  CloudDrawing,
  CloudDrawingMeta,
  CloudFolder,
  CloudScene,
  PendingOp,
} from "./api";

const CURRENT_KEY = "excalidraw-cloud-current-drawing";
const DIRTY_KEY = "excalidraw-cloud-dirty-drawing";
const SAVE_DELAY = 1500;
const POLL_INTERVAL = 5000;

export type SaveStatus =
  | { type: "idle" }
  | { type: "saving" }
  | { type: "saved"; at: number }
  | { type: "error"; message: string };

// Each tab has its own open drawing. localStorage holds the one whose scene
// is in the local copy, which is what a reload or another tab picks up.
let currentId: string | null = localStorage.getItem(CURRENT_KEY);
/** the server version the canvas builds on; saves are checked against it */
let baseVersion: number | null = null;

export const saveStatusAtom = atom<SaveStatus>({ type: "idle" });
export const currentDrawingIdAtom = atom<string | null>(currentId);
export const drawingsAtom = atom<CloudDrawingMeta[] | null>(null);
export const foldersAtom = atom<CloudFolder[] | null>(null);
export const sharedAtom = atom<{
  folders: CloudFolder[];
  drawings: CloudDrawingMeta[];
} | null>(null);
export const userEmailAtom = atom<string | null>(null);

// -----------------------------------------------------------------------------
// state
// -----------------------------------------------------------------------------

const getCurrentId = () => currentId;

const setCurrentId = (id: string | null, version: number | null = null) => {
  currentId = id;
  baseVersion = version;
  if (id) {
    localStorage.setItem(CURRENT_KEY, id);
  } else {
    localStorage.removeItem(CURRENT_KEY);
  }
  appJotaiStore.set(currentDrawingIdAtom, id);
};

const markDirty = (id: string) => localStorage.setItem(DIRTY_KEY, id);
const clearDirty = (id: string) => {
  if (localStorage.getItem(DIRTY_KEY) === id) {
    localStorage.removeItem(DIRTY_KEY);
  }
};

const setStatus = (status: SaveStatus) =>
  appJotaiStore.set(saveStatusAtom, status);

/** what the server has for each drawing, to skip saves that change nothing */
const savedSignatures = new Map<string, string>();
/** images the server already has, per drawing */
const uploadedFiles = new Set<string>();
/** images the server refused (too big), so they aren't retried every save */
const rejectedFiles = new Set<FileId>();
/** AI additions this tab already laid out */
const appliedOps = new Set<string>();

const fileKey = (drawingId: string | null, fileId: FileId) =>
  `${drawingId}:${fileId}`;

const signatureOf = (
  elements: readonly ExcalidrawElement[],
  appState: Partial<AppState>,
) =>
  [
    hashElementsVersion(elements),
    appState.viewBackgroundColor,
    appState.gridSize,
    appState.gridModeEnabled,
  ].join("|");

const toCloudScene = (
  elements: readonly ExcalidrawElement[],
  appState: Partial<AppState>,
): CloudScene => ({
  // deleted elements are kept so a deletion wins over an older copy of the
  // element when merging with someone else's save
  elements,
  appState: cleanAppStateForExport(appState),
});

const errorMessage = (error: unknown) => {
  if (error instanceof CloudError) {
    if (error.status === 401) {
      return "Signed out. Reload the page to sign in again.";
    }
    return error.message;
  }
  // a fetch that Access redirected to its sign-in page fails as a network
  // error, as does being offline
  return "Can't reach the server. Changes are kept in this browser.";
};

/**
 * Called when this tab takes the local copy another tab saved, so it also
 * takes the drawing that copy belongs to.
 */
export const adoptStoredDrawingId = () => {
  const stored = localStorage.getItem(CURRENT_KEY);
  if (stored !== currentId) {
    pending = null;
    if (saveTimer) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
    // the version is unknown, so the next save is merged with the server's
    setCurrentId(stored, null);
  }
};

// -----------------------------------------------------------------------------
// lists
// -----------------------------------------------------------------------------

export const refreshLists = async () => {
  const [folders, drawings, shared, me] = await Promise.all([
    cloudApi.listFolders(),
    cloudApi.listDrawings(),
    cloudApi.listShared(),
    appJotaiStore.get(userEmailAtom) ? null : cloudApi.me(),
  ]);
  if (me) {
    appJotaiStore.set(userEmailAtom, me.email);
  }
  appJotaiStore.set(foldersAtom, folders);
  appJotaiStore.set(drawingsAtom, drawings);
  appJotaiStore.set(sharedAtom, shared);
};

const touchDrawingInList = (id: string, patch: Partial<CloudDrawingMeta>) => {
  const update = (list: CloudDrawingMeta[]) =>
    list
      .map((d) => (d.id === id ? { ...d, ...patch } : d))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  const drawings = appJotaiStore.get(drawingsAtom);
  if (drawings) {
    appJotaiStore.set(drawingsAtom, update(drawings));
  }
  const shared = appJotaiStore.get(sharedAtom);
  if (shared) {
    appJotaiStore.set(sharedAtom, {
      ...shared,
      drawings: update(shared.drawings),
    });
  }
};

// -----------------------------------------------------------------------------
// merging someone else's save
// -----------------------------------------------------------------------------

let apiRef: ExcalidrawImperativeAPI | null = null;
let switching = false;

const withSwitch = async (fn: () => Promise<void> | void) => {
  switching = true;
  try {
    await fn();
  } finally {
    // let the onChange from the scene update go by first
    window.setTimeout(() => {
      switching = false;
    });
  }
};

/**
 * Merges the server's copy of the open drawing into the canvas, and lays out
 * anything AI added to it.
 */
const mergeFromServer = async (
  api: ExcalidrawImperativeAPI,
  drawing: CloudDrawing,
) => {
  if (drawing.id !== getCurrentId()) {
    return;
  }
  const remote = restoreElements(drawing.data.elements, null, {
    repairBindings: true,
  }) as RemoteExcalidrawElement[];
  let elements: readonly ExcalidrawElement[] = reconcileElements(
    api.getSceneElementsIncludingDeleted(),
    remote,
    api.getAppState(),
  );

  const ops = (drawing.data.pending ?? []).filter(
    (op) => !appliedOps.has(op.id),
  );
  let files: BinaryFiles = {};
  let showAdded: readonly ExcalidrawElement[] | null = null;
  if (ops.length) {
    const laidOut = await layOutPendingOps(ops, elements);
    ops.forEach((op) => appliedOps.add(op.id));
    elements = [...elements, ...laidOut.elements];
    files = laidOut.files;
    for (const message of laidOut.errors) {
      api.setToast({ message, closable: true, duration: 8000 });
    }
    if (laidOut.elements.length) {
      api.setToast({ message: "AI added to this drawing", duration: 3000 });
      showAdded = laidOut.elements;
    }
  }

  baseVersion = drawing.updatedAt;
  await withSwitch(() => {
    if (Object.keys(files).length) {
      api.addFiles(Object.values(files));
    }
    api.updateScene({
      elements,
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  });
  if (showAdded) {
    // bring what AI added into view
    api.setViewport({
      target: api.getSceneElements(),
      fit: "scale-down",
      animation: true,
      offsets: { ui: true },
    });
  }
  touchDrawingInList(drawing.id, {
    updatedAt: drawing.updatedAt,
    updatedBy: drawing.updatedBy,
    name: drawing.name,
  });
  loadFiles(api, api.getSceneElements());

  const merged = api.getSceneElementsIncludingDeleted();
  if (
    ops.length ||
    hashElementsVersion(merged) !== hashElementsVersion(remote)
  ) {
    // the canvas now has something the server doesn't (local changes, or
    // the laid-out AI additions, which also clears them from the queue)
    queueSave(api, merged, api.getAppState(), api.getFiles(), 0);
  } else {
    savedSignatures.set(drawing.id, signatureOf(merged, api.getAppState()));
  }
};

// -----------------------------------------------------------------------------
// saving
// -----------------------------------------------------------------------------

let pending: {
  /** the drawing the change belongs to; null until the first save makes one */
  id: string | null;
  elements: readonly ExcalidrawElement[];
  appState: AppState;
  files: BinaryFiles;
} | null = null;
let saveTimer: number | null = null;
let saving: Promise<void> | null = null;
let creating: Promise<string> | null = null;

const uploadFiles = async (
  drawingId: string | null,
  elements: readonly ExcalidrawElement[],
  files: BinaryFiles,
  api: ExcalidrawImperativeAPI | null,
) => {
  for (const element of elements) {
    if (
      !isInitializedImageElement(element) ||
      element.isDeleted ||
      uploadedFiles.has(fileKey(drawingId, element.fileId)) ||
      rejectedFiles.has(element.fileId)
    ) {
      continue;
    }
    const file = files[element.fileId];
    if (!file) {
      continue;
    }
    try {
      await cloudApi.uploadFile(file, drawingId);
      uploadedFiles.add(fileKey(drawingId, file.id));
    } catch (error) {
      if (error instanceof CloudError && error.status === 413) {
        rejectedFiles.add(file.id);
        api?.setToast({
          message:
            "An image is too large to save to your drawings (max 2 MB). It stays in this browser only.",
          closable: true,
          duration: 8000,
        });
      } else {
        throw error;
      }
    }
  }
};

const ensureDrawing = (name: string, scene: CloudScene) => {
  if (!creating) {
    creating = cloudApi
      .createDrawing({ name, folderId: null })
      .then(async (drawing) => {
        // the canvas is this drawing from now on, even if the scene doesn't
        // make it up this time (the next save tries again)
        setCurrentId(drawing.id, drawing.updatedAt);
        const drawings = appJotaiStore.get(drawingsAtom);
        if (drawings) {
          appJotaiStore.set(drawingsAtom, [drawing, ...drawings]);
        }
        markDirty(drawing.id);
        const { updatedAt, updatedBy } = await cloudApi.saveScene(
          drawing.id,
          scene,
          drawing.updatedAt,
        );
        if (drawing.id === getCurrentId()) {
          baseVersion = updatedAt;
        }
        touchDrawingInList(drawing.id, { updatedAt, updatedBy });
        return drawing.id;
      })
      .finally(() => {
        creating = null;
      });
  }
  return creating;
};

const runSave = async (api: ExcalidrawImperativeAPI | null) => {
  // one save at a time; changes made meanwhile are picked up after
  while (saving) {
    await saving;
  }
  const next = pending;
  pending = null;
  if (!next) {
    return;
  }

  saving = (async () => {
    const { elements, appState, files } = next;
    const scene = toCloudScene(elements, appState);
    const signature = signatureOf(elements, appState);
    setStatus({ type: "saving" });
    try {
      // a change made before the canvas had a drawing goes to the one an
      // earlier save made, or to a new one
      let id = next.id ?? getCurrentId();
      if (id && id === getCurrentId() && baseVersion === null && api) {
        // the canvas came from the local copy, not the server: merge with
        // the server's copy first (which saves again)
        await mergeFromServer(api, await cloudApi.getDrawing(id));
        return;
      }
      await uploadFiles(id, elements, files, api);
      if (id) {
        const { updatedAt, updatedBy } = await cloudApi.saveScene(
          id,
          scene,
          id === getCurrentId() ? baseVersion : null,
        );
        if (id === getCurrentId()) {
          baseVersion = updatedAt;
        }
        touchDrawingInList(id, { updatedAt, updatedBy });
      } else {
        id = await ensureDrawing(api?.getName() || "Untitled", scene);
      }
      savedSignatures.set(id, signature);
      // only clear the flag if nothing changed while saving
      if (!pending) {
        clearDirty(id);
      }
      setStatus({ type: "saved", at: Date.now() });
    } catch (error) {
      let failure = error;
      const id = getCurrentId();
      if (error instanceof CloudError && error.status === 409 && api && id) {
        // someone else saved first: merge theirs in, which saves again
        try {
          await mergeFromServer(api, await cloudApi.getDrawing(id));
          return;
        } catch (mergeError) {
          failure = mergeError;
        }
      }
      console.error(failure);
      setStatus({ type: "error", message: errorMessage(failure) });
    }
  })();

  try {
    await saving;
  } finally {
    saving = null;
  }
};

const queueSave = (
  api: ExcalidrawImperativeAPI | null,
  elements: readonly ExcalidrawElement[],
  appState: AppState,
  files: BinaryFiles,
  delay = SAVE_DELAY,
) => {
  const id = getCurrentId();
  if (id) {
    // the local copy LocalData saves now is this drawing's
    localStorage.setItem(CURRENT_KEY, id);
    markDirty(id);
  }
  pending = { id, elements, appState, files };
  if (saveTimer) {
    window.clearTimeout(saveTimer);
  }
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    runSave(api);
  }, delay);
};

/** Called on every canvas change. */
export const onSceneChange = (
  api: ExcalidrawImperativeAPI | null,
  elements: readonly OrderedExcalidrawElement[],
  appState: AppState,
  files: BinaryFiles,
) => {
  apiRef = api;
  if (switching) {
    return;
  }
  const id = getCurrentId();
  if (!id && !getNonDeletedElements(elements).length) {
    // nothing drawn yet: don't create an empty drawing
    return;
  }
  if (id && savedSignatures.get(id) === signatureOf(elements, appState)) {
    return;
  }
  queueSave(api, elements, appState, files);
};

/** Saves now whatever is waiting to be saved. */
export const flushSave = async (api: ExcalidrawImperativeAPI | null) => {
  if (saveTimer) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
  }
  await runSave(api);
  while (saving) {
    await saving;
  }
};

/** Best effort when the page closes; the dirty flag covers the rest. */
export const flushOnUnload = () => {
  const id = pending?.id;
  if (!pending || !id) {
    return;
  }
  const scene = toCloudScene(pending.elements, pending.appState);
  // keepalive requests are capped at 64 KB
  if (JSON.stringify(scene).length < 60_000) {
    cloudApi
      .saveScene(id, scene, baseVersion, { keepalive: true })
      .then(() => clearDirty(id))
      .catch(() => {});
  }
};

// -----------------------------------------------------------------------------
// noticing someone else's save
// -----------------------------------------------------------------------------

let polling = false;

const poll = async () => {
  const api = apiRef;
  const id = getCurrentId();
  if (!api || !id || polling || document.hidden || saving || switching) {
    return;
  }
  polling = true;
  try {
    const version = await cloudApi.getVersion(id);
    if (version.updatedAt !== baseVersion && id === getCurrentId()) {
      const drawing = await cloudApi.getDrawing(id);
      if (!saving && id === getCurrentId()) {
        await mergeFromServer(api, drawing);
      }
    }
  } catch {
    // offline or signed out: the next save reports it
  } finally {
    polling = false;
  }
};

/** Starts checking the open drawing for other people's changes. */
export const startPolling = (api: ExcalidrawImperativeAPI) => {
  apiRef = api;
  const timer = window.setInterval(poll, POLL_INTERVAL);
  const onVisible = () => {
    if (!document.hidden) {
      poll();
    }
  };
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
};

// -----------------------------------------------------------------------------
// images
// -----------------------------------------------------------------------------

const getImageFileIds = (elements: readonly ExcalidrawElement[]) =>
  elements.reduce((acc, element) => {
    if (isInitializedImageElement(element) && !element.isDeleted) {
      acc.push(element.fileId);
    }
    return acc;
  }, [] as FileId[]);

/** Loads a scene's images: from this browser first, the server for the rest. */
export const loadFiles = async (
  api: ExcalidrawImperativeAPI,
  elements: readonly ExcalidrawElement[],
) => {
  const drawingId = getCurrentId();
  const have = api.getFiles();
  const fileIds = getImageFileIds(elements).filter((id) => !have[id]);
  if (!fileIds.length) {
    return;
  }

  const { loadedFiles, erroredFiles } = await LocalData.fileStorage.getFiles(
    fileIds,
  );
  if (loadedFiles.length) {
    api.addFiles(loadedFiles);
  }

  const fromServer: BinaryFileData[] = [];
  const stillMissing = new Map<FileId, true>();
  await Promise.all(
    [...erroredFiles.keys()].map(async (id) => {
      try {
        fromServer.push(await cloudApi.getFile(id, drawingId));
        uploadedFiles.add(fileKey(drawingId, id));
      } catch {
        stillMissing.set(id, true);
      }
    }),
  );
  if (fromServer.length) {
    api.addFiles(fromServer);
  }
  if (stillMissing.size) {
    updateStaleImageStatuses({
      excalidrawAPI: api,
      erroredFiles: stillMissing,
      elements: api.getSceneElementsIncludingDeleted(),
    });
  }
};

// -----------------------------------------------------------------------------
// opening drawings
// -----------------------------------------------------------------------------

const sceneFromServer = (
  data: CloudScene,
  localAppState: Partial<AppState> | null,
) => ({
  elements: restoreElements(data.elements, null, {
    repairBindings: true,
    deleteInvisibleElements: true,
  }),
  // the local appState keeps this browser's settings (theme, tool, …) that
  // aren't saved with the drawing
  appState: restoreAppState(data.appState, localAppState),
});

/**
 * Picks the scene to start with: the open drawing from the server, unless
 * this browser has changes to it the server doesn't have yet.
 */
export const resolveInitialScene = async (
  localScene: ExcalidrawInitialDataState | null,
): Promise<{
  scene: ExcalidrawInitialDataState | null;
  fromServer: boolean;
}> => {
  const id = getCurrentId();
  if (!id || localStorage.getItem(DIRTY_KEY) === id) {
    // the version stays unknown, so the first save merges with the server's
    return { scene: localScene, fromServer: false };
  }
  try {
    const drawing = await cloudApi.getDrawing(id);
    const scene = sceneFromServer(drawing.data, localScene?.appState ?? null);
    baseVersion = drawing.updatedAt;
    savedSignatures.set(id, signatureOf(scene.elements, scene.appState));
    if (drawing.data.pending?.length) {
      // laid out once the editor is up
      window.setTimeout(() => {
        if (apiRef) {
          mergeFromServer(apiRef, drawing);
        }
      }, 500);
    }
    return {
      scene: {
        ...scene,
        appState: { ...scene.appState, name: drawing.name },
      },
      fromServer: true,
    };
  } catch (error) {
    if (error instanceof CloudError && error.status === 404) {
      // deleted (or unshared) elsewhere: the canvas becomes a new drawing
      // on its next change
      setCurrentId(null);
    }
    return { scene: localScene, fromServer: false };
  }
};

const replaceScene = (
  api: ExcalidrawImperativeAPI,
  scene: {
    elements: readonly ExcalidrawElement[];
    appState: ReturnType<typeof restoreAppState>;
  },
) => {
  api.updateScene({
    elements: scene.elements,
    appState: {
      ...scene.appState,
      // what's open in the UI stays as it is
      openSidebar: api.getAppState().openSidebar,
      isLoading: false,
    },
    captureUpdate: CaptureUpdateAction.NEVER,
  });
  api.history.clear();
  const elements = api.getSceneElements();
  if (elements.length) {
    api.setViewport({
      target: elements,
      fit: "scale-down",
      animation: false,
      offsets: { ui: true },
    });
  }
};

export const openDrawing = async (api: ExcalidrawImperativeAPI, id: string) => {
  apiRef = api;
  if (id === getCurrentId()) {
    return;
  }
  await flushSave(api);
  const drawing = await cloudApi.getDrawing(id);
  await withSwitch(() => {
    const scene = sceneFromServer(drawing.data, api.getAppState());
    setCurrentId(id, drawing.updatedAt);
    savedSignatures.set(id, signatureOf(scene.elements, scene.appState));
    replaceScene(api, {
      elements: scene.elements,
      appState: { ...scene.appState, name: drawing.name },
    });
  });
  setStatus({ type: "saved", at: drawing.updatedAt });
  if (drawing.data.pending?.length) {
    await mergeFromServer(api, drawing);
  }
  await loadFiles(api, api.getSceneElements());
};

export const newDrawing = async (
  api: ExcalidrawImperativeAPI,
  folderId: string | null,
) => {
  apiRef = api;
  await flushSave(api);
  const name = `Untitled ${new Date().toLocaleString()}`;
  const empty = { elements: [], appState: {} };
  const drawing = await cloudApi.createDrawing({ name, folderId });
  await withSwitch(() => {
    setCurrentId(drawing.id, drawing.updatedAt);
    const scene = sceneFromServer(empty, api.getAppState());
    savedSignatures.set(drawing.id, signatureOf([], scene.appState));
    replaceScene(api, {
      elements: [],
      appState: { ...scene.appState, name },
    });
  });
  await refreshLists();
  setStatus({ type: "saved", at: drawing.updatedAt });
};

export const renameDrawing = async (
  api: ExcalidrawImperativeAPI,
  id: string,
  name: string,
) => {
  const { updatedAt, updatedBy } = await cloudApi.updateDrawing(id, { name });
  if (id === getCurrentId()) {
    // renaming bumps the version; nothing else changed, so take it as the base
    baseVersion = updatedAt;
    // so exports are named after the drawing
    api.updateScene({
      appState: { name },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  }
  touchDrawingInList(id, { name, updatedAt, updatedBy });
};

export const moveDrawing = async (id: string, folderId: string | null) => {
  const { updatedAt, updatedBy } = await cloudApi.updateDrawing(id, {
    folderId,
  });
  if (id === getCurrentId()) {
    baseVersion = updatedAt;
  }
  touchDrawingInList(id, { folderId, updatedAt, updatedBy });
};

export const deleteDrawing = async (
  api: ExcalidrawImperativeAPI,
  id: string,
) => {
  await cloudApi.deleteDrawing(id);
  appJotaiStore.set(
    drawingsAtom,
    (appJotaiStore.get(drawingsAtom) ?? []).filter((d) => d.id !== id),
  );
  if (id === getCurrentId()) {
    // the open drawing is gone: start on an empty canvas
    pending = null;
    if (saveTimer) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
    clearDirty(id);
    await withSwitch(() => {
      setCurrentId(null);
      replaceScene(api, {
        elements: [],
        appState: restoreAppState({}, api.getAppState()),
      });
    });
    setStatus({ type: "idle" });
  }
};

export type { PendingOp };
