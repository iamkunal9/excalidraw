// Excalidraw's element code reads a few browser globals (e.g. `window` in
// fractionalIndex). Workers have none, so alias them before it loads.
const g = globalThis as any;
g.window ??= g;
