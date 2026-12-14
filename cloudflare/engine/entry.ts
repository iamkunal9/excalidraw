/**
 * The parts of Excalidraw's element code the Worker uses to lay out and edit
 * drawings on the server. Bundled by scripts/build-engine.mjs into
 * src/engine/excalidraw.gen.mjs, since the packages resolve to their sources
 * only under the `excalidraw-source` condition.
 */
import "./shim";

export { convertToExcalidrawElements } from "@excalidraw/element/transform";
export { setCustomTextMetricsProvider } from "@excalidraw/element/textMeasurements";
export { Scene } from "@excalidraw/element/Scene";
export {
  updateBoundElements,
  fixBindingsAfterDeletion,
  bindBindingElement,
  updateBoundArrow,
} from "@excalidraw/element/binding";
export { redrawTextBoundingBox } from "@excalidraw/element/textElement";
export { getBoundTextElement } from "@excalidraw/element/boundText";
export { syncInvalidIndices } from "@excalidraw/element/fractionalIndex";
export { getCommonBounds, getElementBounds } from "@excalidraw/element/bounds";
export {
  newArrowElement,
  newElement,
  newTextElement,
  newFrameElement,
} from "@excalidraw/element/newElement";
export { bumpVersion } from "@excalidraw/element/mutateElement";
export { getDefaultRoundnessTypeForElement } from "@excalidraw/element/typeChecks";
export { restoreElements } from "@excalidraw/excalidraw/data/restore";
export { DEFAULT_ZOOM, COLOR_PALETTE, ROUNDNESS } from "@excalidraw/common";
