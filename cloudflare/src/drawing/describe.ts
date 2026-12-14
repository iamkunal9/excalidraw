/**
 * Compact, AI-readable views of a drawing (read_drawing), and the layout
 * warnings edit_drawing and read_drawing report.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import * as X from "../engine/excalidraw.gen.mjs";

type El = any;

const SUMMARY_LIMIT = 150;
const PAGE = 100;

const isLabel = (e: El) => e.type === "text" && !!e.containerId;
const isConnector = (e: El) => e.type === "arrow" || e.type === "line";

const byId = (elements: El[]) => new Map(elements.map((e) => [e.id, e]));

/** an element's text: its own, its label's, or a frame's name */
export const textOf = (element: El, map: Map<string, El>): string | null => {
  if (element.type === "text") {
    return element.originalText ?? element.text ?? null;
  }
  if (element.type === "frame") {
    return element.name ?? null;
  }
  const bound = element.boundElements?.find((b: El) => b.type === "text");
  const label = bound && map.get(bound.id);
  return label && !label.isDeleted ? label.originalText ?? label.text : null;
};

/**
 * Ids the AI picked stay as they are; the editor's long random ones are cut
 * to their shortest unique prefix (4+ characters). edit_drawing accepts both.
 */
export const shortIdFor = (id: string, elements: El[]) => {
  if (id.length <= 12) {
    return id;
  }
  for (let n = 4; n < id.length; n++) {
    const prefix = id.slice(0, n);
    if (elements.filter((e) => e.id.startsWith(prefix)).length === 1) {
      return prefix;
    }
  }
  return id;
};

const colorName = (element: El): string | null => {
  const color =
    element.backgroundColor && element.backgroundColor !== "transparent"
      ? element.backgroundColor
      : element.strokeColor;
  if (
    !color ||
    color === X.COLOR_PALETTE.black ||
    (element.type === "stickynote" && color === "#ffdf6b")
  ) {
    return null;
  }
  for (const [name, value] of Object.entries(X.COLOR_PALETTE)) {
    if (value === color || (Array.isArray(value) && value.includes(color))) {
      return name;
    }
  }
  return color;
};

const quote = (text: string | null, max = 60) => {
  if (!text) {
    return "";
  }
  const flat = text.replace(/\s+/g, " ").trim();
  return ` "${flat.length > max ? `${flat.slice(0, max - 1)}…` : flat}"`;
};

const round = (n: number) => Math.round(n);

const boxOf = (e: El) => {
  if (isConnector(e) && Array.isArray(e.points)) {
    const xs = e.points.map((p: number[]) => e.x + p[0]);
    const ys = e.points.map((p: number[]) => e.y + p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  return [e.x, e.y, e.x + e.width, e.y + e.height];
};

// -----------------------------------------------------------------------------
// warnings
// -----------------------------------------------------------------------------

/**
 * Layout problems worth fixing: overlapping shapes, arrows that touch a shape
 * without being attached, text that doesn't fit, things outside their frame.
 * With `only`, checks just those elements (after an edit).
 */
export const findWarnings = (elements: El[], only?: Set<string>): string[] => {
  const live = elements.filter((e) => !e.isDeleted);
  const map = byId(live);
  const short = (id: string) => shortIdFor(id, live);
  const warnings: string[] = [];
  const shapes = live.filter(
    (e) => !isLabel(e) && !isConnector(e) && e.type !== "frame",
  );
  const checks = (e: El) => !only || only.has(e.id);

  // overlaps: boxes intersecting by more than 20% of the smaller one
  const focus = only ? shapes.filter(checks) : shapes.slice(0, 400);
  const seen = new Set<string>();
  for (const a of focus) {
    for (const b of shapes) {
      const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
      if (b === a || seen.has(key)) {
        continue;
      }
      seen.add(key);
      const ix = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const iy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      if (ix <= 0 || iy <= 0) {
        continue;
      }
      const smaller = Math.min(a.width * a.height, b.width * b.height) || 1;
      if ((ix * iy) / smaller > 0.2) {
        warnings.push(`overlap ${short(a.id)}×${short(b.id)}`);
      }
    }
  }

  // shapes lying over a frame they aren't in
  const frames = live.filter((e) => e.type === "frame");
  for (const frame of frames) {
    for (const s of shapes) {
      if (s.frameId === frame.id || (!checks(s) && !checks(frame))) {
        continue;
      }
      const ix =
        Math.min(frame.x + frame.width, s.x + s.width) - Math.max(frame.x, s.x);
      const iy =
        Math.min(frame.y + frame.height, s.y + s.height) -
        Math.max(frame.y, s.y);
      if (ix > 0 && iy > 0 && (ix * iy) / (s.width * s.height || 1) > 0.2) {
        warnings.push(
          `${short(s.id)} overlaps frame ${short(
            frame.id,
          )} without being in it`,
        );
      }
    }
  }

  for (const e of live) {
    if (!checks(e)) {
      continue;
    }
    if (e.type === "arrow") {
      const ends = [
        ["start", e.startBinding, e.points[0]],
        ["end", e.endBinding, e.points[e.points.length - 1]],
      ] as const;
      for (const [name, binding, point] of ends) {
        if (binding) {
          continue;
        }
        const px = e.x + point[0];
        const py = e.y + point[1];
        const under = shapes.find(
          (s) =>
            px >= s.x &&
            px <= s.x + s.width &&
            py >= s.y &&
            py <= s.y + s.height,
        );
        if (under) {
          warnings.push(
            `arrow ${short(e.id)} ${name} touches ${short(
              under.id,
            )} but isn't attached (use connect)`,
          );
        }
      }
      const label = map.get(
        e.boundElements?.find((b: El) => b.type === "text")?.id,
      );
      if (label) {
        const [x1, y1, x2, y2] = boxOf(e);
        // the label needs some arrow showing on both sides to read as one
        if (label.width + 40 > Math.hypot(x2 - x1, y2 - y1)) {
          warnings.push(
            `label of arrow ${short(
              e.id,
            )} doesn't fit its arrow (move the shapes apart)`,
          );
        }
      }
    }
    if (isLabel(e)) {
      const container = map.get(e.containerId);
      if (
        container &&
        container.type !== "arrow" &&
        (e.width > container.width + 1 || e.height > container.height + 1)
      ) {
        warnings.push(`text of ${short(container.id)} doesn't fit it`);
      }
    }
    if (e.frameId && !isLabel(e)) {
      const frame = map.get(e.frameId);
      if (frame) {
        const [x1, y1, x2, y2] = boxOf(e);
        if (
          x1 < frame.x ||
          y1 < frame.y ||
          x2 > frame.x + frame.width ||
          y2 > frame.y + frame.height
        ) {
          warnings.push(
            `${short(e.id)} sticks out of frame ${short(frame.id)}`,
          );
        }
      }
    }
  }
  return [...new Set(warnings)];
};

// -----------------------------------------------------------------------------
// views
// -----------------------------------------------------------------------------

const describeNode = (
  e: El,
  map: Map<string, El>,
  short: (id: string) => string,
) => {
  const color = colorName(e);
  return `${short(e.id)} ${e.type === "stickynote" ? "sticky" : e.type}${quote(
    textOf(e, map),
  )}${color ? ` ${color}` : ""}`;
};

const describeEdge = (
  e: El,
  map: Map<string, El>,
  short: (id: string) => string,
) => {
  const from = e.startBinding?.elementId;
  const to = e.endBinding?.elementId;
  const ends = `${from ? short(from) : "·"}→${to ? short(to) : "·"}`;
  return `${short(e.id)} ${ends}${quote(textOf(e, map))}`;
};

export const summaryView = (
  meta: { id: string; name: string; updatedAt: number; owner: string },
  elements: El[],
  pendingCount: number,
  ids?: string[],
) => {
  const live = elements.filter((e) => !e.isDeleted);
  const map = byId(live);
  const short = (id: string) => shortIdFor(id, live);
  const wanted = ids?.length
    ? new Set(
        live
          .filter((e) => ids.some((r) => e.id === r || e.id.startsWith(r)))
          .map((e) => e.id),
      )
    : null;
  const pick = (e: El) => !wanted || wanted.has(e.id);

  const frames = live.filter((e) => e.type === "frame" && pick(e));
  const nodes = live.filter(
    (e) => !isLabel(e) && !isConnector(e) && e.type !== "frame" && pick(e),
  );
  const edges = live.filter((e) => isConnector(e) && pick(e));
  const lines: string[] = [];

  const bounds = live.length ? X.getCommonBounds(live) : null;
  lines.push(
    `drawing ${meta.id.slice(0, 8)} "${meta.name}" · ${nodes.length} shapes, ${
      edges.length
    } connectors${frames.length ? `, ${frames.length} frames` : ""}${
      bounds
        ? ` · bounds ${round(bounds[0])},${round(bounds[1])} → ${round(
            bounds[2],
          )},${round(bounds[3])}`
        : ""
    } · updated ${new Date(meta.updatedAt).toISOString().slice(0, 16)}`,
  );
  if (pendingCount) {
    lines.push(
      `(${pendingCount} Mermaid diagram${
        pendingCount > 1 ? "s" : ""
      } waiting: laid out when the drawing is next open in the app)`,
    );
  }
  if (frames.length) {
    lines.push(
      `frames: ${frames
        .map((f) => {
          const kids = live
            .filter((e) => e.frameId === f.id && !isLabel(e))
            .map((e) => short(e.id));
          return `${short(f.id)}${quote(f.name)} [${kids.join(" ")}]`;
        })
        .join(" | ")}`,
    );
  }
  lines.push(`shapes:`);
  for (const e of nodes.slice(0, SUMMARY_LIMIT)) {
    lines.push(`  ${describeNode(e, map, short)}`);
  }
  if (nodes.length > SUMMARY_LIMIT) {
    lines.push(
      `  …${
        nodes.length - SUMMARY_LIMIT
      } more: pass ids, or use view "elements" with offset`,
    );
  }
  if (edges.length) {
    lines.push(`connectors:`);
    for (const e of edges.slice(0, SUMMARY_LIMIT)) {
      lines.push(`  ${describeEdge(e, map, short)}`);
    }
  }
  const warnings = findWarnings(elements, wanted ?? undefined);
  if (warnings.length) {
    lines.push(`warnings: ${warnings.slice(0, 30).join(" | ")}`);
  }
  return lines.join("\n");
};

export const elementsView = (elements: El[], offset = 0, ids?: string[]) => {
  const live = elements.filter((e) => !e.isDeleted);
  const map = byId(live);
  const short = (id: string) => shortIdFor(id, live);
  const rows = live.filter(
    (e) =>
      !isLabel(e) &&
      (!ids?.length || ids.some((r) => e.id === r || e.id.startsWith(r))),
  );
  const page = rows.slice(offset, offset + PAGE);
  const lines = page.map((e) => {
    const [x1, y1, x2, y2] = boxOf(e);
    const parts = [
      short(e.id),
      e.type === "stickynote" ? "sticky" : e.type,
      `${round(x1)},${round(y1)} ${round(x2 - x1)}×${round(y2 - y1)}`,
    ];
    const text = textOf(e, map);
    if (text) {
      parts.push(quote(text, 80).trim());
    }
    parts.push(`stroke=${e.strokeColor}`);
    if (e.backgroundColor && e.backgroundColor !== "transparent") {
      parts.push(`fill=${e.backgroundColor}/${e.fillStyle}`);
    }
    if (e.strokeStyle && e.strokeStyle !== "solid") {
      parts.push(e.strokeStyle);
    }
    if (e.type === "arrow") {
      parts.push(
        `${e.startBinding ? short(e.startBinding.elementId) : "·"}→${
          e.endBinding ? short(e.endBinding.elementId) : "·"
        }${e.elbowed ? " elbow" : ""}`,
      );
    }
    if (e.frameId) {
      parts.push(`frame=${short(e.frameId)}`);
    }
    if (e.groupIds?.length) {
      parts.push(`group=${e.groupIds[0].slice(0, 6)}`);
    }
    return parts.join(" ");
  });
  if (offset + PAGE < rows.length) {
    lines.push(`…${rows.length - offset - PAGE} more: offset ${offset + PAGE}`);
  }
  return lines.join("\n") || "no elements";
};

export const jsonView = (data: {
  elements: El[];
  appState: Record<string, unknown>;
}) =>
  JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "draw.iamkunal9.in",
    elements: data.elements.filter((e) => !e.isDeleted),
    appState: data.appState,
    files: {},
  });
