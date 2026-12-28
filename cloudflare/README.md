# Self-hosted Excalidraw on Cloudflare

One Worker serves the Excalidraw app and a small API, and D1 stores the
drawings. Cloudflare Access sits in front of it and signs people in with
Google.

- Each person who signs in gets their own drawings and folders, kept apart by
  their email. Nobody can see anyone else's.
- The canvas saves itself a moment after every change. Open **My drawings**
  from the main menu or the sidebar to see your drawings, start new ones, make
  folders, and rename, move or delete drawings.
- The browser keeps a local copy too, so a reload or a short time offline
  doesn't lose anything.
- **Sharing:** the share button on a folder or drawing gives another
  allowed user access. It then shows up under "Shared with me" for them, and
  either of you can open and edit it, or add drawings to a shared folder.
  Only the owner can share, move or delete. An open drawing checks for
  others' saves every 5 seconds and merges them in element by element, and
  a save that races someone else's is merged rather than overwriting it.
- **AI (MCP):** `https://draw.iamkunal9.in/mcp` is an MCP server (streamable
  HTTP) that AI tools reach with a personal token made under My drawings →
  AI access. Four tools, kept few on purpose so they cost the model little
  context:
  - `find_drawings`: list, or search names and text inside drawings;
  - `read_drawing`: a compact summary with layout warnings, per-element
    details, or the raw `.excalidraw` JSON;
  - `edit_drawing`: a batch of ops (add, connect, update, delete, mermaid)
    applied on the server with Excalidraw's own element code
    (`engine/`, bundled by `scripts/build-engine.mjs`), returning real ids,
    sizes and warnings. Its description carries the style guide;
  - `organize`: rename, move, share, folders, and undo of AI edits (a copy
    is kept before each, in `drawing_versions`).

  Mermaid diagrams are still laid out by the app the next time the drawing
  is open: parsing them is too heavy for the free plan's 10 ms CPU limit.
- Live collaboration, share links and Excalidraw+ need excalidraw.com's
  servers, so this build turns them off.

## Limits

- D1 stores at most 2 MB per value, so:
  - one drawing can be up to about 1.9 MB gzipped, not counting its images.
    Scenes are stored gzipped (the app zips them before uploading), and pen
    strokes shrink about 4x, so that's roughly 7–8 MB of drawing;
  - one image can be up to 2 MB. Bigger ones stay in the browser only, and a
    message says so.
- If two devices edit the same drawing at once, the last save wins.
- Images deleted from drawings stay in D1. They're small and the free plan
  has 5 GB.

## How it fits together

| Piece | Where |
| --- | --- |
| Worker: sign-in check, API, serving the app | `src/index.ts` |
| D1 tables | `migrations/` |
| App side: saving, loading, the drawings panel | `../excalidraw-app/cloud/` |
| Build flag that turns all this on | `VITE_APP_SELF_HOSTED=true` |

Every request, the app's files included, goes through the Worker. It checks
the signed token that Access adds (`Cf-Access-Jwt-Assertion`) against the
team's public keys, and turns away anything without a valid one. A request
that gets around Access never reaches the drawings.

## Access setup for /mcp

AI tools can't sign in through Google, so in the Worker's Access application
the hostname `draw.iamkunal9.in` has a **public path override** for `/mcp`
(Zero Trust → Access controls → Applications → excalidraw → Public path
overrides). The Worker then checks the AI token on `/mcp` itself. Every
other path still needs the Access sign-in.

Connect Claude Code with:

```sh
claude mcp add --transport http excalidraw https://draw.iamkunal9.in/mcp \
  --header "Authorization: Bearer exd_…"
```

## Deploy

```sh
cd cloudflare
pnpm deploy   # builds the app, applies D1 migrations, deploys the Worker
```

## Add a person

1. In Zero Trust, add their email to the Access policy that protects the
   Worker (Workers & Pages → excalidraw → Access).
2. Add it to the Worker's allow list too. The list is comma-separated:

   ```sh
   printf '%s' 'you@gmail.com,friend@gmail.com' | npx wrangler secret put ALLOWED_EMAILS
   ```

## Run locally

```sh
cd cloudflare
cp .dev.vars.example .dev.vars   # signs you in as a test user; a `dev_user`
                                  # cookie or `x-dev-user` header acts as another
pnpm build:app
pnpm db:migrate:local
pnpm dev                          # http://localhost:8787
```

## Set up from scratch (another account)

1. `npx wrangler d1 create excalidraw`, then put the id in `wrangler.jsonc`.
2. Deploy once.
3. In the dashboard, go to Workers & Pages → excalidraw → Access →
   **Protect this Worker behind Access**. Choose **All traffic** and a policy
   that allows only your emails.
4. Copy the **AUD tag** into `ACCESS_AUD` in `wrangler.jsonc`, and your team
   domain into `ACCESS_TEAM_DOMAIN`.
5. Set `ALLOWED_EMAILS` (see above) and deploy again.
