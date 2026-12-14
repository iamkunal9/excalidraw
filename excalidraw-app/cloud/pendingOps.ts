/**
 * Lays out what AI added to a drawing through MCP (see PendingOp): simple
 * shapes or a Mermaid diagram, turned into real elements and placed below
 * what's already in the drawing.
 */

import { convertToExcalidrawElements } from "@excalidraw/excalidraw";
import { MERMAID_TO_EXCALIDRAW_CONFIG } from "@excalidraw/excalidraw/mermaid";
import { getCommonBounds, getNonDeletedElements } from "@excalidraw/element";

import type { ExcalidrawElementSkeleton } from "@excalidraw/element/transform";
import type { ExcalidrawElement } from "@excalidraw/element/types";
import type { BinaryFiles } from "@excalidraw/excalidraw/types";

import type { PendingOp } from "./api";

const GAP = 120;

/**
 * Gives every skeleton element an id made from the op's id, and points
 * arrows and frames at the renamed ids. Every browser that lays out the op
 * then makes the same elements, which merge as one.
 */
const withStableIds = (opId: string, skeletons: any[]) => {
  const rename = new Map<string, string>();
  skeletons.forEach((element, index) => {
    const own = typeof element?.id === "string" ? element.id : `${index}`;
    rename.set(own, `${opId}-${own}`);
  });
  const mapped = (id: unknown) =>
    typeof id === "string" ? rename.get(id) ?? id : id;
  return skeletons.map((element, index) => ({
    ...element,
    id: rename.get(typeof element?.id === "string" ? element.id : `${index}`),
    ...(element?.start?.id
      ? { start: { ...element.start, id: mapped(element.start.id) } }
      : {}),
    ...(element?.end?.id
      ? { end: { ...element.end, id: mapped(element.end.id) } }
      : {}),
    ...(Array.isArray(element?.children)
      ? { children: element.children.map(mapped) }
      : {}),
  })) as ExcalidrawElementSkeleton[];
};

const toSkeletons = async (
  op: PendingOp,
): Promise<{ skeletons: any[]; files: BinaryFiles }> => {
  if (op.kind === "elements") {
    return { skeletons: op.elements as any[], files: {} };
  }
  const { parseMermaidToExcalidraw } = await import(
    "@excalidraw/mermaid-to-excalidraw"
  );
  const { elements, files } = await parseMermaidToExcalidraw(
    op.definition,
    MERMAID_TO_EXCALIDRAW_CONFIG,
  );
  return { skeletons: elements as any[], files: (files ?? {}) as BinaryFiles };
};

/**
 * The elements and images the ops make, placed below `existing`. Ops that
 * fail (e.g. a Mermaid definition that doesn't parse) are skipped and
 * reported in `errors`.
 */
export const layOutPendingOps = async (
  ops: readonly PendingOp[],
  existing: readonly ExcalidrawElement[],
) => {
  const elements: ExcalidrawElement[] = [];
  let files: BinaryFiles = {};
  const errors: string[] = [];
  let placed = getNonDeletedElements(existing) as ExcalidrawElement[];

  for (const op of ops) {
    try {
      const { skeletons, files: opFiles } = await toSkeletons(op);
      const made = convertToExcalidrawElements(
        withStableIds(op.id, skeletons),
        { regenerateIds: false },
      );
      if (!made.length) {
        continue;
      }
      let moved: ExcalidrawElement[] = made;
      if (placed.length) {
        const [minX, , , maxY] = getCommonBounds(placed);
        const [newMinX, newMinY] = getCommonBounds(made);
        const dx = minX - newMinX;
        const dy = maxY + GAP - newMinY;
        moved = made.map((element) => ({
          ...element,
          x: element.x + dx,
          y: element.y + dy,
        }));
      }
      elements.push(...moved);
      placed = [...placed, ...moved];
      files = { ...files, ...opFiles };
    } catch (error: any) {
      console.error(error);
      errors.push(
        op.kind === "mermaid"
          ? `A Mermaid diagram from AI couldn't be drawn: ${error.message}`
          : `Shapes from AI couldn't be drawn: ${error.message}`,
      );
    }
  }
  return { elements, files, errors };
};
