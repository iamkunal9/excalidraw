import { useExcalidrawAPI } from "@excalidraw/excalidraw";
import {
  PlusIcon,
  TrashIcon,
  pencilIcon,
  share as shareIcon,
} from "@excalidraw/excalidraw/components/icons";
import clsx from "clsx";
import { useCallback, useEffect, useState } from "react";

import { useAtomValue } from "../app-jotai";

import { cloudApi } from "./api";
import {
  currentDrawingIdAtom,
  deleteDrawing,
  drawingsAtom,
  foldersAtom,
  moveDrawing,
  newDrawing,
  openDrawing,
  refreshLists,
  renameDrawing,
  saveStatusAtom,
  sharedAtom,
  userEmailAtom,
} from "./cloudSync";

import "./DrawingsPanel.scss";

import type {
  CloudDrawingMeta,
  CloudFolder,
  CloudShare,
  CloudToken,
} from "./api";

type Run = (fn: () => Promise<unknown>) => void;

const formatTime = (at: number) => {
  const date = new Date(at);
  const today = new Date();
  return date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString();
};

const shortEmail = (email: string) => email.split("@")[0];

export const SaveStatusIndicator = () => {
  const status = useAtomValue(saveStatusAtom);
  if (status.type === "idle") {
    return null;
  }
  return (
    <div
      className={clsx("cloud-save-status", {
        "cloud-save-status--error": status.type === "error",
      })}
      title={status.type === "error" ? status.message : undefined}
    >
      {status.type === "saving" && "Saving…"}
      {status.type === "saved" && "Saved"}
      {status.type === "error" && "Not saved"}
    </div>
  );
};

// -----------------------------------------------------------------------------
// sharing
// -----------------------------------------------------------------------------

const ShareEditor = ({
  type,
  id,
  run,
}: {
  type: "folder" | "drawing";
  id: string;
  run: Run;
}) => {
  const [shares, setShares] = useState<CloudShare[] | null>(null);
  const [email, setEmail] = useState("");

  const load = useCallback(
    () => cloudApi.listShares(type, id).then(setShares),
    [type, id],
  );
  useEffect(() => {
    run(load);
  }, [run, load]);

  return (
    <div className="cloud-share">
      <form
        className="cloud-share__form"
        onSubmit={(event) => {
          event.preventDefault();
          const value = email.trim();
          if (value) {
            run(async () => {
              await cloudApi.share(type, id, value);
              setEmail("");
              await load();
            });
          }
        }}
      >
        <input
          className="cloud-input"
          type="email"
          placeholder="Share with email…"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <button type="submit" className="cloud-button cloud-button--small">
          Share
        </button>
      </form>
      {shares?.length ? (
        <ul className="cloud-share__list">
          {shares.map((share) => (
            <li key={share.id}>
              <span title={share.sharedWith}>{share.sharedWith}</span>
              <button
                type="button"
                className="cloud-icon-button cloud-icon-button--danger"
                title="Stop sharing"
                onClick={() =>
                  run(async () => {
                    await cloudApi.unshare(share.id);
                    await load();
                  })
                }
              >
                {TrashIcon}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        shares && <div className="cloud-share__none">Not shared yet</div>
      )}
      <div className="cloud-share__hint">
        {type === "folder"
          ? "Everyone it's shared with can open, edit and add drawings in this folder."
          : "Everyone it's shared with can open and edit this drawing."}
      </div>
    </div>
  );
};

// -----------------------------------------------------------------------------
// drawings
// -----------------------------------------------------------------------------

const DrawingRow = ({
  drawing,
  folders,
  isCurrent,
  isOwn,
  run,
}: {
  drawing: CloudDrawingMeta;
  folders: CloudFolder[];
  isCurrent: boolean;
  isOwn: boolean;
  run: Run;
}) => {
  const excalidrawAPI = useExcalidrawAPI();
  const me = useAtomValue(userEmailAtom);
  const [panel, setPanel] = useState<null | "actions" | "share">(null);
  if (!excalidrawAPI) {
    return null;
  }
  const editedByOther =
    drawing.updatedBy &&
    drawing.updatedBy !== me &&
    drawing.updatedBy !== `mcp:${me}`;

  return (
    <li className={clsx("cloud-drawing", { "is-current": isCurrent })}>
      <div className="cloud-drawing__main">
        <button
          type="button"
          className="cloud-drawing__open"
          onClick={() => run(() => openDrawing(excalidrawAPI, drawing.id))}
          title={
            isOwn ? drawing.name : `${drawing.name} (from ${drawing.owner})`
          }
        >
          <span className="cloud-drawing__name">{drawing.name}</span>
          <span className="cloud-drawing__time">
            {editedByOther && drawing.updatedBy
              ? `${shortEmail(drawing.updatedBy.replace(/^mcp:/, ""))}${
                  drawing.updatedBy.startsWith("mcp:") ? " (AI)" : ""
                } · `
              : ""}
            {formatTime(drawing.updatedAt)}
          </span>
        </button>
        <button
          type="button"
          className="cloud-icon-button"
          aria-label="Drawing actions"
          aria-expanded={!!panel}
          onClick={() => setPanel((p) => (p ? null : "actions"))}
        >
          ⋯
        </button>
      </div>
      {panel && (
        <div className="cloud-drawing__actions">
          <button
            type="button"
            className="cloud-icon-button"
            title="Rename"
            onClick={() => {
              const name = window.prompt("Rename drawing", drawing.name);
              if (name?.trim()) {
                run(() =>
                  renameDrawing(excalidrawAPI, drawing.id, name.trim()),
                );
              }
            }}
          >
            {pencilIcon}
          </button>
          {isOwn && (
            <>
              <select
                className="cloud-select"
                aria-label="Move to folder"
                value={drawing.folderId ?? ""}
                onChange={(event) =>
                  run(() => moveDrawing(drawing.id, event.target.value || null))
                }
              >
                <option value="">No folder</option>
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folder.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className={clsx("cloud-icon-button", {
                  "is-active": panel === "share",
                })}
                title="Share"
                onClick={() =>
                  setPanel((p) => (p === "share" ? "actions" : "share"))
                }
              >
                {shareIcon}
              </button>
              <button
                type="button"
                className="cloud-icon-button cloud-icon-button--danger"
                title="Delete"
                onClick={() => {
                  if (
                    window.confirm(
                      `Delete "${drawing.name}"? This can't be undone.`,
                    )
                  ) {
                    run(() => deleteDrawing(excalidrawAPI, drawing.id));
                  }
                }}
              >
                {TrashIcon}
              </button>
            </>
          )}
          {!isOwn && (
            <span className="cloud-drawing__owner">from {drawing.owner}</span>
          )}
        </div>
      )}
      {panel === "share" && (
        <ShareEditor type="drawing" id={drawing.id} run={run} />
      )}
    </li>
  );
};

const FolderSection = ({
  folder,
  drawings,
  folders,
  currentId,
  isOwn,
  run,
}: {
  folder: CloudFolder;
  drawings: CloudDrawingMeta[];
  folders: CloudFolder[];
  currentId: string | null;
  isOwn: boolean;
  run: Run;
}) => {
  const excalidrawAPI = useExcalidrawAPI();
  const [collapsed, setCollapsed] = useState(false);
  const [sharing, setSharing] = useState(false);
  if (!excalidrawAPI) {
    return null;
  }

  return (
    <section className="cloud-folder">
      <div className="cloud-folder__header">
        <button
          type="button"
          className="cloud-folder__toggle"
          onClick={() => setCollapsed((c) => !c)}
          title={isOwn ? folder.name : `${folder.name} (from ${folder.owner})`}
        >
          <span className="cloud-folder__caret">{collapsed ? "▸" : "▾"}</span>
          📁 {folder.name}
          {!isOwn && (
            <span className="cloud-folder__owner">
              {shortEmail(folder.owner)}
            </span>
          )}
        </button>
        <button
          type="button"
          className="cloud-icon-button"
          title="New drawing in this folder"
          onClick={() => run(() => newDrawing(excalidrawAPI, folder.id))}
        >
          {PlusIcon}
        </button>
        {isOwn && (
          <>
            <button
              type="button"
              className={clsx("cloud-icon-button", { "is-active": sharing })}
              title="Share folder"
              onClick={() => setSharing((s) => !s)}
            >
              {shareIcon}
            </button>
            <button
              type="button"
              className="cloud-icon-button"
              title="Rename folder"
              onClick={() => {
                const name = window.prompt("Rename folder", folder.name);
                if (name?.trim()) {
                  run(async () => {
                    await cloudApi.renameFolder(folder.id, name.trim());
                    await refreshLists();
                  });
                }
              }}
            >
              {pencilIcon}
            </button>
            <button
              type="button"
              className="cloud-icon-button cloud-icon-button--danger"
              title="Delete folder (its drawings are kept)"
              onClick={() => {
                if (
                  window.confirm(
                    `Delete folder "${folder.name}"? Its drawings move out of it and are kept.`,
                  )
                ) {
                  run(async () => {
                    await cloudApi.deleteFolder(folder.id);
                    await refreshLists();
                  });
                }
              }}
            >
              {TrashIcon}
            </button>
          </>
        )}
      </div>
      {sharing && <ShareEditor type="folder" id={folder.id} run={run} />}
      {!collapsed && (
        <ul className="cloud-drawings">
          {drawings.map((drawing) => (
            <DrawingRow
              key={drawing.id}
              drawing={drawing}
              folders={folders}
              isCurrent={drawing.id === currentId}
              isOwn={isOwn}
              run={run}
            />
          ))}
          {!drawings.length && <li className="cloud-folder__empty">Empty</li>}
        </ul>
      )}
    </section>
  );
};

// -----------------------------------------------------------------------------
// AI access
// -----------------------------------------------------------------------------

const AiAccess = ({ run }: { run: Run }) => {
  const [open, setOpen] = useState(false);
  const [tokens, setTokens] = useState<CloudToken[] | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(() => cloudApi.listTokens().then(setTokens), []);
  useEffect(() => {
    if (!open) {
      return;
    }
    run(load);
    // keeps "last used" current while the section is open
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        load().catch(() => {});
      }
    }, 15000);
    return () => window.clearInterval(timer);
  }, [open, run, load]);

  const url = `${window.location.origin}/mcp`;
  const command = created
    ? `claude mcp add --transport http excalidraw ${url} --header "Authorization: Bearer ${created}"`
    : "";

  return (
    <section className="cloud-ai">
      <button
        type="button"
        className="cloud-folder__toggle"
        onClick={() => setOpen((o) => !o)}
      >
        <span className="cloud-folder__caret">{open ? "▾" : "▸"}</span>
        🤖 AI access (MCP)
      </button>
      {open && (
        <div className="cloud-ai__body">
          <p>
            Lets AI tools (Claude, Cursor, …) read your drawings and draw in
            them. Connect them to <code>{url}</code> with a token.
          </p>
          {created ? (
            <div className="cloud-ai__created">
              <div>Copy it now: it isn't shown again.</div>
              <textarea
                className="cloud-input cloud-ai__secret"
                readOnly
                value={command}
                onFocus={(event) => event.target.select()}
              />
              <div className="cloud-ai__row">
                <button
                  type="button"
                  className="cloud-button cloud-button--small"
                  onClick={() => {
                    navigator.clipboard.writeText(command).then(() => {
                      setCopied(true);
                      window.setTimeout(() => setCopied(false), 2000);
                    });
                  }}
                >
                  {copied ? "Copied" : "Copy Claude Code command"}
                </button>
                <button
                  type="button"
                  className="cloud-button cloud-button--small"
                  onClick={() => navigator.clipboard.writeText(created)}
                >
                  Copy token
                </button>
                <button
                  type="button"
                  className="cloud-button cloud-button--small"
                  onClick={() => setCreated(null)}
                >
                  Done
                </button>
              </div>
              <div className="cloud-share__hint">
                Other tools: add an HTTP MCP server with that URL and the header{" "}
                <code>Authorization: Bearer &lt;token&gt;</code>.
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="cloud-button cloud-button--small"
              onClick={() => {
                const name = window.prompt(
                  "Name this token (e.g. the tool it's for)",
                  "Claude",
                );
                if (name?.trim()) {
                  run(async () => {
                    const token = await cloudApi.createToken(name.trim());
                    setCreated(token.token);
                    await load();
                  });
                }
              }}
            >
              {PlusIcon} New token
            </button>
          )}
          {tokens?.length ? (
            <ul className="cloud-share__list">
              {tokens.map((token) => (
                <li key={token.id}>
                  <span>
                    {token.name}
                    <span className="cloud-ai__used">
                      {token.lastUsedAt
                        ? ` · used ${formatTime(token.lastUsedAt)}`
                        : " · never used"}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="cloud-icon-button cloud-icon-button--danger"
                    title="Revoke"
                    onClick={() => {
                      if (
                        window.confirm(
                          `Revoke "${token.name}"? Tools using it lose access.`,
                        )
                      ) {
                        run(async () => {
                          await cloudApi.deleteToken(token.id);
                          await load();
                        });
                      }
                    }}
                  >
                    {TrashIcon}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
    </section>
  );
};

// -----------------------------------------------------------------------------
// panel
// -----------------------------------------------------------------------------

export const DrawingsPanel = () => {
  const excalidrawAPI = useExcalidrawAPI();
  const drawings = useAtomValue(drawingsAtom);
  const folders = useAtomValue(foldersAtom);
  const shared = useAtomValue(sharedAtom);
  const currentId = useAtomValue(currentDrawingIdAtom);
  const email = useAtomValue(userEmailAtom);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run: Run = useCallback((fn) => {
    setBusy(true);
    setError(null);
    fn()
      .catch((error: Error) => setError(error.message || "Something failed"))
      .finally(() => setBusy(false));
  }, []);

  useEffect(() => {
    run(refreshLists);
    // others' changes show up in the list while it's open
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        refreshLists().catch(() => {});
      }
    }, 15000);
    return () => window.clearInterval(timer);
  }, [run]);

  if (!excalidrawAPI) {
    return null;
  }

  const ownFolders = folders ?? [];
  const sharedFolders = shared?.folders ?? [];
  const sharedFolderIds = new Set(sharedFolders.map((f) => f.id));
  const looseShared = (shared?.drawings ?? []).filter(
    (d) => !d.folderId || !sharedFolderIds.has(d.folderId),
  );

  return (
    <div className={clsx("cloud-panel", { "is-busy": busy })}>
      <div className="cloud-panel__header">
        <div className="cloud-panel__account">
          <span title={email ?? undefined}>{email ?? "…"}</span>
          <a href="/cdn-cgi/access/logout">Sign out</a>
        </div>
        <SaveStatusIndicator />
      </div>

      <div className="cloud-panel__toolbar">
        <button
          type="button"
          className="cloud-button"
          onClick={() => run(() => newDrawing(excalidrawAPI, null))}
        >
          {PlusIcon} New drawing
        </button>
        <button
          type="button"
          className="cloud-button"
          onClick={() => {
            const name = window.prompt("Folder name");
            if (name?.trim()) {
              run(async () => {
                await cloudApi.createFolder(name.trim());
                await refreshLists();
              });
            }
          }}
        >
          {PlusIcon} New folder
        </button>
      </div>

      {error && <div className="cloud-panel__error">{error}</div>}

      {drawings === null ? (
        <div className="cloud-panel__empty">Loading…</div>
      ) : (
        <div className="cloud-panel__list">
          {ownFolders.map((folder) => (
            <FolderSection
              key={folder.id}
              folder={folder}
              drawings={drawings.filter((d) => d.folderId === folder.id)}
              folders={ownFolders}
              currentId={currentId}
              isOwn
              run={run}
            />
          ))}
          <ul className="cloud-drawings">
            {drawings
              .filter((d) => !d.folderId)
              .map((drawing) => (
                <DrawingRow
                  key={drawing.id}
                  drawing={drawing}
                  folders={ownFolders}
                  isCurrent={drawing.id === currentId}
                  isOwn
                  run={run}
                />
              ))}
          </ul>
          {!drawings.length && !ownFolders.length && (
            <div className="cloud-panel__empty">
              No drawings yet. Start drawing and it's saved here automatically.
            </div>
          )}

          {(sharedFolders.length > 0 || looseShared.length > 0) && (
            <>
              <div className="cloud-panel__section">Shared with me</div>
              {sharedFolders.map((folder) => (
                <FolderSection
                  key={folder.id}
                  folder={folder}
                  drawings={(shared?.drawings ?? []).filter(
                    (d) => d.folderId === folder.id,
                  )}
                  folders={[]}
                  currentId={currentId}
                  isOwn={false}
                  run={run}
                />
              ))}
              <ul className="cloud-drawings">
                {looseShared.map((drawing) => (
                  <DrawingRow
                    key={drawing.id}
                    drawing={drawing}
                    folders={[]}
                    isCurrent={drawing.id === currentId}
                    isOwn={false}
                    run={run}
                  />
                ))}
              </ul>
            </>
          )}
        </div>
      )}

      <AiAccess run={run} />
    </div>
  );
};
