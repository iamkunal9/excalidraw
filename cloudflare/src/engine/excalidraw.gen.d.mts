// Types for the bundle scripts/build-engine.mjs makes from engine/entry.ts.
// Excalidraw's own types aren't carried over, so the server code works with
// its elements loosely (see src/drawing/).
/* eslint-disable @typescript-eslint/no-explicit-any */
export const convertToExcalidrawElements: (
  skeletons: any[],
  opts?: { regenerateIds?: boolean },
) => any[];
export const setCustomTextMetricsProvider: (provider: {
  getLineWidth(text: string, fontString: string): number;
}) => void;
export const Scene: new (elements?: any[]) => any;
export const updateBoundElements: (
  element: any,
  scene: any,
  options?: any,
) => void;
export const fixBindingsAfterDeletion: (
  sceneElements: readonly any[],
  deletedElements: readonly any[],
) => void;
export const bindBindingElement: (
  arrow: any,
  element: any,
  mode: "orbit" | "inside" | "skip",
  startOrEnd: "start" | "end",
  scene: any,
  zoom: any,
) => void;
export const updateBoundArrow: (
  arrow: any,
  scene: any,
  elementsMap: any,
  renderEnvironment?: any,
  asMoved?: boolean,
) => void;
export const redrawTextBoundingBox: (
  text: any,
  container: any | null,
  scene: any,
) => void;
export const getBoundTextElement: (
  element: any,
  elementsMap: any,
) => any | null;
export const syncInvalidIndices: (elements: readonly any[]) => any[];
export const getCommonBounds: (
  elements: readonly any[],
  elementsMap?: any,
) => [number, number, number, number];
export const getElementBounds: (
  element: any,
  elementsMap: any,
) => [number, number, number, number];
export const newArrowElement: (opts: any) => any;
export const newElement: (opts: any) => any;
export const newTextElement: (opts: any) => any;
export const newFrameElement: (opts: any) => any;
export const bumpVersion: (element: any, version?: number) => any;
export const getDefaultRoundnessTypeForElement: (
  element: any,
) => { type: number } | null;
export const restoreElements: (
  elements: any[] | null | undefined,
  local: any,
  opts?: any,
) => any[];
export const DEFAULT_ZOOM: any;
export const COLOR_PALETTE: Record<string, string | readonly string[]>;
export const ROUNDNESS: {
  LEGACY: number;
  PROPORTIONAL_RADIUS: number;
  ADAPTIVE_RADIUS: number;
};
