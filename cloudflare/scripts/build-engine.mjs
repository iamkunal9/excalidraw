// Bundles engine/entry.ts (Excalidraw's element code, from the repo's
// package sources) into one ES module the Worker imports.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

await build({
  entryPoints: [`${root}engine/entry.ts`],
  outfile: `${root}src/engine/excalidraw.gen.mjs`,
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  mainFields: ["browser", "module", "main"],
  conditions: ["excalidraw-source", "browser", "production"],
  minify: true,
  legalComments: "none",
  logLevel: "warning",
  define: {
    "import.meta.env": JSON.stringify({
      MODE: "production",
      DEV: false,
      PROD: true,
    }),
    "process.env.NODE_ENV": '"production"',
  },
});
