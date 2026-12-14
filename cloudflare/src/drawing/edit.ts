/**
 * Applies the edit_drawing ops (see mcp.ts) to a drawing's elements on the
 * server, with Excalidraw's own element code (src/engine), so the AI gets
 * back real ids, sizes and positions at once.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import * as X from "../engine/excalidraw.gen.mjs";
import "./metrics";

import { findWarnings, shortIdFor, textOf } from "./describe";

import type { PendingOp } from "../store";

type El = any;

export type Op = {
  op: "add" | "connect" | "update" | "delete" | "mermaid";
  id?: string;
  ids?: string[];
  type?: string;
  text?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  dx?: number;
  dy?: number;
  place?: {
    below?: string;
    right_of?: string;
    above?: string;
    left_of?: string;
    gap?: number;
    align?: "start" | "center" | "end";
  };
  from?: string;
  to?: string;
  elbow?: boolean;
  heads?: "end" | "both" | "none";
  color?: string;
  frame?: string | null;
  style?: Record<string, unknown>;
  definition?: string;
};

export class OpError extends Error {
  constructor(public index: number, message: string) {
    super(`op ${index}: ${message}`);
  }
}

export const MAX_OPS = 60;
const MAX_ADDS = 40;
const DEFAULT_GAP = 80;
const BELOW_ALL_GAP = 120;
const FRAME_PADDING = 30;

const SHAPE_TYPES = [
  "rectangle",
  "ellipse",
  "diamond",
  "text",
  "sticky",
  "frame",
  "line",
];

const DEFAULT_SIZES: Record<string, [number, number]> = {
  rectangle: [200, 80],
  ellipse: [200, 80],
  diamond: [240, 140],
  line: [200, 0],
  frame: [600, 400],
};

// -----------------------------------------------------------------------------
// colors and style
// -----------------------------------------------------------------------------

export const COLOR_NAMES = [
  "black",
  "gray",
  "blue",
  "green",
  "red",
  "yellow",
  "orange",
  "violet",
  "pink",
  "teal",
  "cyan",
  "grape",
  "bronze",
];

/** outline is shade 4 and fill shade 1, as the editor's picker suggests */
const colorProps = (name: string, type: string) => {
  if (!COLOR_NAMES.includes(name)) {
    throw new Error(
      `unknown color "${name}"; use one of ${COLOR_NAMES.join(", ")}`,
    );
  }
  if (name === "black") {
    return { strokeColor: X.COLOR_PALETTE.black as string };
  }
  const shades = X.COLOR_PALETTE[name] as readonly string[];
  if (type === "text" || type === "line" || type === "arrow") {
    return { strokeColor: shades[4] };
  }
  if (type === "stickynote") {
    return { backgroundColor: shades[1] };
  }
  return {
    strokeColor: shades[4],
    backgroundColor: shades[1],
    fillStyle: "solid",
  };
};

const STYLE_KEYS: Record<string, string> = {
  strokeStyle: "strokeStyle",
  strokeWidth: "strokeWidth",
  fill: "fillStyle",
  opacity: "opacity",
  roughness: "roughness",
  strokeColor: "strokeColor",
  backgroundColor: "backgroundColor",
};
const TEXT_STYLE_KEYS = ["fontSize", "textAlign"];

/** splits `style` into props for the shape itself and for its text */
const styleProps = (style: Record<string, unknown> | undefined) => {
  const shape: Record<string, unknown> = {};
  const text: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(style ?? {})) {
    if (key === "sharp") {
      shape.sharp = !!value;
    } else if (STYLE_KEYS[key]) {
      shape[STYLE_KEYS[key]] = value;
    } else if (TEXT_STYLE_KEYS.includes(key)) {
      text[key] = value;
    } else {
      throw new Error(
        `unknown style "${key}"; use ${[
          ...Object.keys(STYLE_KEYS),
          "sharp",
          ...TEXT_STYLE_KEYS,
        ].join(", ")}`,
      );
    }
  }
  if (
    shape.strokeStyle &&
    !["solid", "dashed", "dotted"].includes(shape.strokeStyle as string)
  ) {
    throw new Error("strokeStyle is solid, dashed or dotted");
  }
  if (
    shape.fillStyle &&
    !["solid", "hachure", "cross-hatch", "zigzag"].includes(
      shape.fillStyle as string,
    )
  ) {
    throw new Error("fill is solid, hachure or cross-hatch");
  }
  return { shape, text };
};

const editDistance = (a: string, b: string) => {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = row[j];
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = next;
    }
  }
  return row[b.length];
};

// -----------------------------------------------------------------------------
// the scene being edited
// -----------------------------------------------------------------------------

class Editor {
  scene: El;
  /** ids made or changed by this call, to report and check */
  added = new Set<string>();
  updated = new Set<string>();
  deleted = new Set<string>();
  pending: PendingOp[] = [];
  lastPlaced: string | null = null;
  index = 0;

  constructor(elements: El[]) {
    this.scene = new X.Scene(elements);
  }

  get map() {
    return this.scene.getNonDeletedElementsMap();
  }

  live(): El[] {
    return this.scene.getNonDeletedElements();
  }

  fail(message: string): never {
    throw new OpError(this.index, message);
  }

  label(element: El): El | null {
    return X.getBoundTextElement(element, this.map);
  }

  /**
   * Finds an element by id, a unique id prefix (4+ characters), or its
   * exact text when that's unique.
   */
  resolve(ref: unknown): El {
    if (typeof ref !== "string" || !ref) {
      this.fail("an element id is required");
    }
    const live = this.live().filter(
      (e) => !(e.type === "text" && e.containerId),
    );
    const exact = live.find((e) => e.id === ref);
    if (exact) {
      return exact;
    }
    if (ref.length >= 4) {
      const prefixed = live.filter((e) => e.id.startsWith(ref));
      if (prefixed.length === 1) {
        return prefixed[0];
      }
    }
    const needle = ref.trim().toLowerCase();
    const typo = live.filter(
      (e) => e.id.length <= 20 && editDistance(e.id.toLowerCase(), needle) <= 2,
    );
    const byText = live.filter(
      (e) => textOf(e, this.map)?.trim().toLowerCase() === needle,
    );
    if (byText.length === 1) {
      return byText[0];
    }
    const near = [...typo, ...live]
      .filter(
        (e) =>
          typo.includes(e) ||
          e.id.toLowerCase().includes(needle) ||
          textOf(e, this.map)?.toLowerCase().includes(needle),
      )
      .filter((e, i, all) => all.indexOf(e) === i)
      .slice(0, 3)
      .map((e) => `"${shortIdFor(e.id, live)}"`);
    this.fail(
      `no element "${ref}"${
        near.length ? `. Closest: ${near.join(", ")}` : ""
      }`,
    );
  }

  bounds(element: El) {
    return X.getElementBounds(element, this.map);
  }

  push(elements: El[]) {
    this.scene.replaceAllElements([
      ...this.scene.getElementsIncludingDeleted(),
      ...elements.map((e) => ({ ...e, index: null })),
    ]);
  }

  mutate(element: El, props: Record<string, unknown>) {
    this.scene.mutateElement(this.scene.getElement(element.id), props);
  }

  /** moves an element with its label, frame children and attached arrows */
  moveBy(element: El, dx: number, dy: number) {
    if (!dx && !dy) {
      return;
    }
    const moved = [element];
    const label = this.label(element);
    if (label) {
      moved.push(label);
    }
    if (element.type === "frame") {
      for (const child of this.live()) {
        if (child.frameId === element.id) {
          moved.push(child);
        }
      }
    }
    for (const el of moved) {
      this.mutate(el, { x: el.x + dx, y: el.y + dy });
    }
    for (const el of moved) {
      if (el.type !== "text") {
        X.updateBoundElements(this.scene.getElement(el.id), this.scene);
      }
    }
  }

  /** where `place` (or the default) puts an element of this size */
  position(
    place: Op["place"],
    width: number,
    height: number,
  ): [number, number] {
    if (place) {
      const [key, ref] =
        (Object.entries(place).find(([k]) =>
          ["below", "right_of", "above", "left_of"].includes(k),
        ) as [string, string] | undefined) ?? [];
      if (!key) {
        this.fail("place needs one of below, right_of, above, left_of");
      }
      const [x1, y1, x2, y2] = this.bounds(this.resolve(ref));
      const gap = place.gap ?? DEFAULT_GAP;
      const align = place.align ?? "center";
      const along = (start: number, end: number, size: number) =>
        align === "start"
          ? start
          : align === "end"
          ? end - size
          : start + (end - start - size) / 2;
      switch (key) {
        case "below":
          return [along(x1, x2, width), y2 + gap];
        case "above":
          return [along(x1, x2, width), y1 - gap - height];
        case "right_of":
          return [x2 + gap, along(y1, y2, height)];
        default:
          return [x1 - gap - width, along(y1, y2, height)];
      }
    }
    if (this.lastPlaced) {
      return this.position({ right_of: this.lastPlaced }, width, height);
    }
    const others = this.live().filter((e) => !this.added.has(e.id));
    if (others.length) {
      const [x1, , , y2] = X.getCommonBounds(others);
      return [x1, y2 + BELOW_ALL_GAP];
    }
    return [0, 0];
  }

  newId(requested: unknown) {
    if (requested === undefined) {
      return `ai_${crypto.randomUUID().slice(0, 6)}`;
    }
    if (typeof requested !== "string" || !/^[\w-]{1,40}$/.test(requested)) {
      this.fail("id must be 1-40 letters, digits, _ or -");
    }
    if (this.scene.getElement(requested)) {
      this.fail(`id "${requested}" is already used`);
    }
    return requested;
  }

  /** sets or replaces the text of a shape, arrow or text element */
  setText(element: El, text: string, textStyle: Record<string, unknown> = {}) {
    if (element.type === "text") {
      this.mutate(element, { text, originalText: text, ...textStyle });
      X.redrawTextBoundingBox(
        this.scene.getElement(element.id),
        null,
        this.scene,
      );
      return;
    }
    if (["line", "frame", "image"].includes(element.type)) {
      if (element.type === "frame") {
        this.mutate(element, { name: text });
        return;
      }
      this.fail(`a ${element.type} can't hold text`);
    }
    const label = this.label(element);
    if (label) {
      this.mutate(label, { text, originalText: text, ...textStyle });
      X.redrawTextBoundingBox(
        this.scene.getElement(label.id),
        this.scene.getElement(element.id),
        this.scene,
      );
      return;
    }
    const newLabel = X.newTextElement({
      x: 0,
      y: 0,
      text,
      originalText: text,
      textAlign: "center",
      verticalAlign: "middle",
      containerId: element.id,
      strokeColor: element.strokeColor,
      frameId: element.frameId ?? null,
      ...textStyle,
    });
    this.push([newLabel]);
    this.mutate(element, {
      boundElements: [
        ...(element.boundElements ?? []),
        { type: "text", id: newLabel.id },
      ],
    });
    X.redrawTextBoundingBox(
      this.scene.getElement(newLabel.id),
      this.scene.getElement(element.id),
      this.scene,
    );
  }

  setFrame(element: El, frameRef: string | null) {
    const frameId = frameRef === null ? null : this.resolve(frameRef).id;
    if (frameId && this.scene.getElement(frameId).type !== "frame") {
      this.fail(`"${frameRef}" isn't a frame`);
    }
    this.mutate(element, { frameId });
    const label = this.label(element);
    if (label) {
      this.mutate(label, { frameId });
    }
  }

  /** grows a frame to contain its children, keeping its padding */
  fitFrame(frame: El) {
    const children = this.live().filter((e) => e.frameId === frame.id);
    if (!children.length) {
      return;
    }
    const [x1, y1, x2, y2] = X.getCommonBounds(children);
    const nx1 = Math.min(frame.x, x1 - FRAME_PADDING);
    const ny1 = Math.min(frame.y, y1 - FRAME_PADDING);
    const nx2 = Math.max(frame.x + frame.width, x2 + FRAME_PADDING);
    const ny2 = Math.max(frame.y + frame.height, y2 + FRAME_PADDING);
    this.mutate(frame, { x: nx1, y: ny1, width: nx2 - nx1, height: ny2 - ny1 });
  }

  // ---------------------------------------------------------------------------

  add(op: Op) {
    const type = op.type ?? "rectangle";
    if (!SHAPE_TYPES.includes(type)) {
      this.fail(
        `type must be one of ${SHAPE_TYPES.join(
          ", ",
        )} (use connect for arrows)`,
      );
    }
    const id = this.newId(op.id);
    const { shape, text: textStyle } = this.style(op);
    const excalidrawType = type === "sticky" ? "stickynote" : type;
    const colors: Record<string, unknown> = op.color
      ? this.colors(op.color, excalidrawType)
      : {};
    const sharp = shape.sharp;
    delete shape.sharp;

    if (type === "frame") {
      const children = (op.ids ?? []).map((ref) => this.resolve(ref));
      let x: number, y: number, width: number, height: number;
      if (children.length) {
        const [x1, y1, x2, y2] = X.getCommonBounds(children);
        x = x1 - FRAME_PADDING;
        y = y1 - FRAME_PADDING;
        width = op.w ?? x2 - x1 + FRAME_PADDING * 2;
        height = op.h ?? y2 - y1 + FRAME_PADDING * 2;
      } else {
        [width, height] = [
          op.w ?? DEFAULT_SIZES.frame[0],
          op.h ?? DEFAULT_SIZES.frame[1],
        ];
        [x, y] =
          op.x !== undefined && op.y !== undefined
            ? [op.x, op.y]
            : this.position(op.place, width, height);
      }
      const frame = X.newFrameElement({
        x,
        y,
        width,
        height,
        name: op.text ?? null,
      });
      frame.id = id;
      this.push([frame]);
      for (const child of children) {
        this.setFrame(child, id);
      }
      this.added.add(id);
      this.lastPlaced = id;
      return;
    }

    const [dw, dh] = DEFAULT_SIZES[type] ?? [undefined, undefined];
    const width = op.w ?? dw;
    const height = op.h ?? dh;
    const skeleton: Record<string, unknown> = {
      type: excalidrawType,
      id,
      x: 0,
      y: 0,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...shape,
      ...colors,
    };
    if (type === "text") {
      skeleton.text = op.text ?? "";
      Object.assign(skeleton, textStyle);
      if (colors.strokeColor) {
        skeleton.strokeColor = colors.strokeColor;
      }
    } else if (type === "line") {
      skeleton.points = [
        [0, 0],
        [width ?? 200, height ?? 0],
      ];
      if (op.text) {
        this.fail("a line can't hold text; add a text next to it");
      }
    } else if (op.text) {
      skeleton.label = { text: op.text, ...textStyle };
    }

    const made: El[] = X.convertToExcalidrawElements([skeleton], {
      regenerateIds: false,
    });
    const main = made.find((e) => e.id === id) ?? made[0];
    if (!sharp && main.type !== "text" && main.type !== "line") {
      const roundness = X.getDefaultRoundnessTypeForElement(main);
      if (roundness && main.type !== "stickynote") {
        main.roundness = roundness;
      }
    } else if (sharp) {
      main.roundness = null;
    }
    this.push(made);
    // counted as added before placing, so "below everything" isn't below itself
    this.added.add(id);

    const placed = this.scene.getElement(id);
    const [x, y] =
      op.x !== undefined || op.y !== undefined
        ? [op.x ?? 0, op.y ?? 0]
        : this.position(op.place, placed.width, placed.height);
    this.moveBy(placed, x - placed.x, y - placed.y);
    if (op.frame !== undefined) {
      this.setFrame(this.scene.getElement(id), op.frame);
    }
    this.added.add(id);
    this.lastPlaced = id;
  }

  connect(op: Op) {
    const from = this.resolve(op.from);
    const to = this.resolve(op.to);
    for (const end of [from, to]) {
      if (["arrow", "line", "frame"].includes(end.type)) {
        this.fail(`can't connect to a ${end.type}`);
      }
    }
    const id = this.newId(op.id);
    const { shape, text: textStyle } = this.style(op);
    delete shape.sharp;
    const colors = op.color ? this.colors(op.color, "arrow") : {};

    // centre to centre, clipped to each box; binding then snaps the ends to
    // the outlines
    const [a1, b1, a2, b2] = this.bounds(from);
    const [c1, d1, c2, d2] = this.bounds(to);
    const ca = [(a1 + a2) / 2, (b1 + b2) / 2];
    const cb = [(c1 + c2) / 2, (d1 + d2) / 2];
    const clip = (c: number[], w: number, h: number, toward: number[]) => {
      const dx = toward[0] - c[0];
      const dy = toward[1] - c[1];
      const s = Math.min(
        dx ? w / 2 / Math.abs(dx) : Infinity,
        dy ? h / 2 / Math.abs(dy) : Infinity,
        1,
      );
      return [c[0] + dx * s, c[1] + dy * s];
    };
    const p0 = clip(ca, a2 - a1, b2 - b1, cb);
    const p1 = clip(cb, c2 - c1, d2 - d1, ca);
    const heads = op.heads ?? "end";
    const arrow = X.newArrowElement({
      type: "arrow",
      x: p0[0],
      y: p0[1],
      width: Math.abs(p1[0] - p0[0]),
      height: Math.abs(p1[1] - p0[1]),
      points: [
        [0, 0],
        [p1[0] - p0[0], p1[1] - p0[1]],
      ],
      startArrowhead: heads === "both" ? "arrow" : null,
      endArrowhead: heads === "none" ? null : "arrow",
      elbowed: !!op.elbow,
      roundness: op.elbow ? null : { type: X.ROUNDNESS.PROPORTIONAL_RADIUS },
      strokeColor: X.COLOR_PALETTE.black,
      ...shape,
      ...colors,
    });
    arrow.id = id;
    this.push([arrow]);
    const placed = this.scene.getElement(id);
    X.bindBindingElement(
      placed,
      from,
      "orbit",
      "start",
      this.scene,
      X.DEFAULT_ZOOM,
    );
    X.bindBindingElement(
      placed,
      to,
      "orbit",
      "end",
      this.scene,
      X.DEFAULT_ZOOM,
    );
    X.updateBoundArrow(this.scene.getElement(id), this.scene, this.map);
    if (op.text) {
      this.setText(this.scene.getElement(id), op.text, textStyle);
    }
    if (op.frame !== undefined) {
      this.setFrame(this.scene.getElement(id), op.frame);
    }
    this.added.add(id);
  }

  update(op: Op) {
    const refs = op.ids ?? (op.id !== undefined ? [op.id] : []);
    if (!refs.length) {
      this.fail("update needs id or ids");
    }
    const { shape, text: textStyle } = this.style(op);
    for (const ref of refs) {
      const element = this.resolve(ref);
      const sharp = shape.sharp;
      const props: Record<string, unknown> = { ...shape };
      delete props.sharp;
      if (sharp !== undefined) {
        props.roundness = sharp
          ? null
          : X.getDefaultRoundnessTypeForElement(element);
      }
      if (op.color) {
        Object.assign(props, this.colors(op.color, element.type));
      }
      if (Object.keys(props).length) {
        this.mutate(element, props);
      }
      if (op.text !== undefined) {
        this.setText(this.scene.getElement(element.id), op.text, textStyle);
      } else if (Object.keys(textStyle).length) {
        const target = element.type === "text" ? element : this.label(element);
        if (target) {
          this.setText(
            this.scene.getElement(element.id),
            target.originalText ?? target.text,
            textStyle,
          );
        }
      }
      if (op.w !== undefined || op.h !== undefined) {
        if (["arrow", "line", "text"].includes(element.type)) {
          this.fail(`resize isn't supported for a ${element.type}`);
        }
        this.mutate(element, {
          width: op.w ?? element.width,
          height: op.h ?? element.height,
        });
        const label = this.label(this.scene.getElement(element.id));
        if (label) {
          X.redrawTextBoundingBox(
            label,
            this.scene.getElement(element.id),
            this.scene,
          );
        }
        X.updateBoundElements(this.scene.getElement(element.id), this.scene);
      }
      const current = this.scene.getElement(element.id);
      if (op.dx !== undefined || op.dy !== undefined) {
        this.moveBy(current, op.dx ?? 0, op.dy ?? 0);
      } else if (op.x !== undefined || op.y !== undefined) {
        this.moveBy(
          current,
          (op.x ?? current.x) - current.x,
          (op.y ?? current.y) - current.y,
        );
      } else if (op.place) {
        const [x, y] = this.position(op.place, current.width, current.height);
        this.moveBy(current, x - current.x, y - current.y);
      }
      if (op.frame !== undefined) {
        this.setFrame(this.scene.getElement(element.id), op.frame);
      }
      this.updated.add(element.id);
    }
  }

  delete(op: Op) {
    const refs = op.ids ?? (op.id !== undefined ? [op.id] : []);
    if (!refs.length) {
      this.fail("delete needs ids");
    }
    const doomed = new Map<string, El>();
    for (const ref of refs) {
      const element = this.resolve(ref);
      doomed.set(element.id, element);
      const label = this.label(element);
      if (label) {
        doomed.set(label.id, label);
      }
      // arrows attached to it go too: left alone they'd point at nothing
      for (const bound of element.boundElements ?? []) {
        if (bound.type === "arrow") {
          const arrow = this.scene.getElement(bound.id);
          if (arrow && !arrow.isDeleted) {
            doomed.set(arrow.id, arrow);
            const arrowLabel = this.label(arrow);
            if (arrowLabel) {
              doomed.set(arrowLabel.id, arrowLabel);
            }
          }
        }
      }
      if (element.type === "frame") {
        for (const child of this.live()) {
          if (child.frameId === element.id) {
            this.mutate(child, { frameId: null });
          }
        }
      }
    }
    for (const element of doomed.values()) {
      this.mutate(element, { isDeleted: true });
      this.deleted.add(element.id);
      this.added.delete(element.id);
      this.updated.delete(element.id);
    }
    X.fixBindingsAfterDeletion(this.live(), [...doomed.values()]);
  }

  mermaid(op: Op, opId: () => string) {
    if (typeof op.definition !== "string" || !op.definition.trim()) {
      this.fail("mermaid needs a definition");
    }
    if (op.definition.length > 20_000) {
      this.fail("mermaid definition is too long");
    }
    // laid out by the app (see excalidraw-app/cloud/pendingOps.ts): Mermaid
    // parsing is too heavy for the Worker's CPU limit
    this.pending.push({
      id: opId(),
      kind: "mermaid",
      definition: op.definition,
    });
  }

  style(op: Op) {
    try {
      return styleProps(op.style);
    } catch (error: any) {
      this.fail(error.message);
    }
  }

  colors(name: string, type: string) {
    try {
      return colorProps(name, type);
    } catch (error: any) {
      this.fail(error.message);
    }
  }
}

// -----------------------------------------------------------------------------

export type EditResult = {
  elements: El[];
  pending: PendingOp[];
  added: string[];
  updated: string[];
  deleted: string[];
  warnings: string[];
};

export const applyOps = (elements: El[], ops: Op[]): EditResult => {
  if (!Array.isArray(ops) || !ops.length) {
    throw new OpError(0, "ops must be a non-empty list");
  }
  if (ops.length > MAX_OPS) {
    throw new OpError(
      MAX_OPS,
      `at most ${MAX_OPS} ops per call; split into several calls`,
    );
  }
  if (
    ops.filter((o) => o?.op === "add" || o?.op === "connect").length > MAX_ADDS
  ) {
    throw new OpError(
      0,
      `at most ${MAX_ADDS} adds and connects per call; split into several calls`,
    );
  }

  const before = new Map<string, { version: number; json: string }>();
  for (const element of elements) {
    before.set(element.id, {
      version: element.version,
      json: JSON.stringify(element),
    });
  }

  const editor = new Editor(elements);
  ops.forEach((op, index) => {
    editor.index = index;
    switch (op?.op) {
      case "add":
        editor.add(op);
        break;
      case "connect":
        editor.connect(op);
        break;
      case "update":
        editor.update(op);
        break;
      case "delete":
        editor.delete(op);
        break;
      case "mermaid":
        editor.mermaid(op, () => `ai-${crypto.randomUUID().slice(0, 8)}`);
        break;
      default:
        throw new OpError(
          index,
          "op must be add, connect, update, delete or mermaid",
        );
    }
  });

  // frames grow to keep what was moved or added into them
  for (const element of editor.live()) {
    if (element.type === "frame") {
      editor.fitFrame(element);
    }
  }

  // the app only takes an element from the server if its version is higher
  // than its own copy's (reconcile), and some changes (e.g. binding an arrow
  // to a shape) don't bump it
  const result = X.syncInvalidIndices(
    editor.scene.getElementsIncludingDeleted(),
  );
  for (const element of result) {
    const prior = before.get(element.id);
    if (
      prior &&
      element.version === prior.version &&
      JSON.stringify(element) !== prior.json
    ) {
      X.bumpVersion(element);
    }
  }

  const touched = new Set([...editor.added, ...editor.updated]);
  return {
    elements: result,
    pending: editor.pending,
    added: [...editor.added],
    updated: [...editor.updated].filter((id) => !editor.added.has(id)),
    deleted: [...editor.deleted],
    warnings: findWarnings(result, touched),
  };
};
