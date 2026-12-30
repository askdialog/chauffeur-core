import type { ChatInfo, DeliverableVersion, FileContent } from "@chauffeur/protocol";
import { Download, ExternalLink, FileText, History, Maximize2, MessageSquare, Minimize2, RefreshCw, Share2, X, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { counts } from "@/lib/comments";
import { deliverableDownloadUrl, deliverableFormat, type Deliverable, fittedZoom, versionPath, type ZoomAction } from "@/lib/deliverables";
import { isTauri, openDocumentWindow, openExternal, refreshDocumentWindow } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { client, toast, useApp } from "@/state/app";
import { useSharingOffered } from "@/state/identity";
import { CommentedFile, useFileComments, useFileShare } from "./FileComments";
import { ShareDialog } from "./design/ShareDialog";
import { DeliverableContext } from "./DeliverableCard";
import { DeckReader } from "./deck/DeckReader";
import { HtmlFrame } from "./HtmlFrame";
import type { HtmlPreview } from "./HtmlPassages";
import { Button, EmptyState, IconButton, Select, Spinner } from "./ui";

/** The reader belongs to this conversation; closing it never changes the chat or its draft. */
export function Deliverables({ workspaceId, chat, revision, children }: { workspaceId: string; chat?: ChatInfo; revision: number; children: ReactNode }) {
  const [document, setDocument] = useState<Deliverable | null>(null);
  const [expanded, setExpanded] = useState(false);
  const popOut = usePoppedDocument(workspaceId, revision);
  return (
    <DeliverableContext.Provider value={setDocument}>
      <div className="@container flex min-h-0 min-w-0 flex-1">
        {/* The reader always opens on the right, as in Claude's and ChatGPT's apps; too narrow for both, it covers the chat. */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-row">
          <div className={`${expanded && document ? "hidden" : document ? "hidden @min-[560px]:flex" : "flex"} min-h-0 min-w-0 flex-1 flex-col`}>{children}</div>
          {document && (
            <div className={`${expanded ? "flex-1" : "w-full @min-[560px]:w-1/2 @min-[850px]:w-[56%]"} flex min-h-0 min-w-0 shrink-0 flex-col border-l border-line bg-panel`}>
              {document.kind === "deck" ? (
                <DeckReader
                  key={document.path}
                  workspaceId={workspaceId}
                  chat={chat ?? null}
                  document={document}
                  revision={revision}
                  expanded={expanded}
                  onExpand={() => setExpanded(!expanded)}
                  onClose={() => { setDocument(null); setExpanded(false); }}
                />
              ) : <DeliverableReader
                key={document.path}
                workspaceId={workspaceId}
                document={document}
                revision={revision}
                expanded={expanded}
                onExpand={() => setExpanded(!expanded)}
                onPopOut={popOut}
                onClose={() => { setDocument(null); setExpanded(false); }}
              />}
            </div>
          )}
        </div>
      </div>
    </DeliverableContext.Provider>
  );
}

/** The document shown in the separate window (one at a time): after a turn that changed it, the
 * window reloads it, whether the reader is still open here or not. */
function usePoppedDocument(workspaceId: string, revision: number) {
  const [popped, setPopped] = useState<{ path: string; url: string; version: string } | null>(null);
  const shown = useRef(popped);
  shown.current = popped;
  useEffect(() => {
    if (!popped) return;
    let active = true;
    void client.call("files.read", { workspace: workspaceId, path: popped.path }).then((next) => {
      const current = shown.current;
      if (!active || !current || current.path !== popped.path || next.version === current.version || !next.preview_url) return;
      setPopped({ ...current, url: next.preview_url, version: next.version });
      void refreshDocumentWindow(next.preview_url).catch(() => {});
    }).catch(() => {});
    return () => { active = false; };
    // Only a new turn reads it again; a new popped document arrives with its version.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, revision, popped?.path]);
  return (path: string, url: string, version: string, title: string) => {
    setPopped({ path, url, version });
    void openDocumentWindow(url, title).catch((reason: unknown) => toast(`Could not open ${title} in a window: ${errorMessage(reason)}`, "error"));
  };
}

function DeliverableReader({ workspaceId, document, revision, expanded, onExpand, onPopOut, onClose }: {
  workspaceId: string; document: Deliverable; revision: number; expanded: boolean; onExpand: () => void;
  onPopOut: (path: string, url: string, version: string, title: string) => void; onClose: () => void;
}) {
  const [selection, setPath] = useState(document.path);
  const formats = [document.path, ...document.exports];
  const chosen = formats.includes(selection) ? selection : document.path;
  // An earlier version, read-only (docs/adr/deliverable-versions.md).
  const [version, setVersion] = useState<number | null>(null);
  const [versions, setVersions] = useState<DeliverableVersion[]>([]);
  const path = (version != null && versionPath(chosen, version)) || chosen;
  const [loaded, setLoaded] = useState<{ path: string; content: FileContent } | null>(null);
  const content = loaded?.path === path ? loaded.content : null;
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const canShare = useSharingOffered();
  const [sharing, setSharing] = useState(false);
  // The zoom the page reports, on top of the fit (1: fitted), and the scale it shows at. The page
  // owns them; the reader's buttons only send it commands.
  const [zoom, setZoom] = useState({ zoom: 1, scale: 1 });
  const command = useRef<((action: ZoomAction) => void) | null>(null);
  const share = useFileShare(workspaceId, chosen);
  const [panel, setPanel] = useState(false);
  const connection = useApp((s) => s.connection.status);
  useEffect(() => {
    if (connection !== "open") return;
    let active = true;
    setError(null);
    void client.call("files.read", { workspace: workspaceId, path }).then((next) => {
      if (active) setLoaded({ path, content: next });
    }).catch((reason: unknown) => { if (active) setError(errorMessage(reason)); });
    void client.call("deliverables.versions", { workspace: workspaceId, path: chosen }).then((next) => { if (active) setVersions(next); }).catch(() => {});
    return () => { active = false; };
  }, [workspaceId, path, chosen, revision, connection, reload]);

  const pdf = deliverableFormat(path) === "PDF";
  const media = client.httpUrl(`/media/${encodeURIComponent(workspaceId)}`);
  const download = client.httpUrl(`/deliverables/${encodeURIComponent(workspaceId)}`);
  const url = content && (pdf
    ? content.kind === "media" && content.mime === "application/pdf" && media
      ? `${media}&path=${encodeURIComponent(path)}&version=${encodeURIComponent(content.version)}#navpanes=0&view=FitH`
      : null
    : content.preview_url);
  // The current version's passages take comments (docs/adr/comment-html-documents-in-the-app.md);
  // an earlier one is read-only. A new channel for each version the frame loads.
  const commentable = !pdf && version == null && !!url;
  const comments = useFileComments(workspaceId, commentable ? chosen : null, `${content?.version}:${share?.comments_rev ?? 0}`);
  const channel = useMemo(() => crypto.randomUUID(), [path, content?.version]);
  const open = counts(comments.comments).open;
  const frame = (ref?: Parameters<NonNullable<HtmlPreview["frame"]>>[0]) => content && url && (
    <HtmlFrame key={`${path}:${content.version}`} url={ref ? `${url}${url.includes("?") ? "&" : "?"}passages=${channel}` : url} title={document.title}
      fit={expanded ? "page" : "width"} zoom={zoom.zoom} command={command} onZoomed={setZoom} frameRef={ref} />
  );
  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label="Document preview" data-testid="deliverable-preview">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-3">
        <FileText size={15} className="shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{document.title}</span>
        {versions.length > 0 && (
          <Select value={version == null ? "current" : String(version)} title="Versions" width={260} testId="document-versions"
            shown={{ label: version == null ? `v${versions[0]?.n ?? 1}` : `v${version}`, icon: <History size={12} /> }}
            options={[{ value: "current", label: "Current version" }, ...versions.map((v) => ({ value: String(v.n), label: `Version ${v.n}`, description: `${v.by === "agent" ? "By the agent" : v.by === "hand" ? "By hand" : "Restored"} · ${new Date(v.at).toLocaleString()}` }))]}
            onChange={(value) => setVersion(value === "current" ? null : Number(value))} />
        )}
        {!pdf && content && url && (
          <div className="flex items-center" data-testid="document-zoom">
            <IconButton title="Zoom out" onClick={() => command.current?.("out")}><ZoomOut size={14} /></IconButton>
            {/* Fitted, it switches to actual size; zoomed, back to the fit. */}
            <IconButton className="w-auto min-w-[44px] px-1 text-[11px] tabular-nums" title={fittedZoom(zoom.zoom) ? "Actual size" : expanded ? "Fit to page" : "Fit to width"}
              onClick={() => command.current?.(fittedZoom(zoom.zoom) ? "actual" : "fit")}>{Math.round(zoom.scale * 100)}%</IconButton>
            <IconButton title="Zoom in" onClick={() => command.current?.("in")}><ZoomIn size={14} /></IconButton>
          </div>
        )}
        <IconButton title="Reload document" onClick={() => setReload(reload + 1)}><RefreshCw size={14} /></IconButton>
        {isTauri && !pdf && content && url && (
          <IconButton title="Open in a separate window" onClick={() => onPopOut(path, url, content.version, document.title)}><ExternalLink size={14} /></IconButton>
        )}
        <IconButton title={expanded ? "Show conversation" : "Expand document"} onClick={onExpand}>{expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</IconButton>
        <IconButton title="Close preview" onClick={onClose}><X size={15} /></IconButton>
      </header>
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        {formats.length === 1 ? <span className="text-[11px] text-muted">{deliverableFormat(path)}</span> : formats.map((file) => <Button key={file} size="sm" variant={file === chosen ? "secondary" : "ghost"} aria-pressed={file === chosen} onClick={() => setPath(file)}>{deliverableFormat(file)}</Button>)}
        {content && download && url && <Button className="ml-auto" size="sm" variant="ghost" busy={downloading} onClick={() => {
          setDownloading(true);
          // The system browser gets a one-document capability, never the daemon's connection token.
          void client.call("files.download", { workspace: workspaceId, path: chosen })
            .then((ticket) => openExternal(deliverableDownloadUrl(download, ticket)))
            .catch((reason: unknown) => toast(`Could not download ${document.title}: ${errorMessage(reason)}`, "error"))
            .finally(() => setDownloading(false));
        }}><Download size={13} /> Download {deliverableFormat(path)}</Button>}
        {commentable && <Button size="sm" variant={panel ? "secondary" : "ghost"} aria-pressed={panel} onClick={() => setPanel(!panel)}
          title="Select a passage of the document to comment on it" data-testid="document-comments">
          <MessageSquare size={13} /> Comments{open > 0 && <span className="tabular-nums text-muted">{open}</span>}
        </Button>}
        {canShare && <Button size="sm" variant="ghost" onClick={() => setSharing(true)} disabled={!content || !!error}><Share2 size={13} /> Share</Button>}
      </div>
      {version != null && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line bg-raised px-3 py-1.5 text-[12px]">
          <History size={13} className="text-muted" /> Version {version}, read-only.
          <Button size="sm" className="ml-auto" onClick={() => {
            void client.call("deliverables.restore", { workspace: workspaceId, path: chosen, n: version })
              .then(() => { toast(`Version ${version} restored as a new version`); setVersion(null); setReload(reload + 1); })
              .catch((reason: unknown) => toast(`Could not restore version ${version}: ${errorMessage(reason)}`, "error"));
          }}>Restore</Button>
          <Button size="sm" variant="ghost" onClick={() => setVersion(null)}>Back to current</Button>
        </div>
      )}
      {sharing && <ShareDialog key={chosen} target={{ kind: "file", workspace: workspaceId, path: chosen }} state={share} onClose={() => setSharing(false)} />}
      {error ? <EmptyState title="Could not open this document"><p>{error}</p><Button onClick={() => setReload(reload + 1)}>Try again</Button></EmptyState>
        : !content ? <div className="flex flex-1 items-center justify-center gap-2 text-[12px] text-muted" role="status"><Spinner size={14} /> Loading document…</div>
        : !url ? <EmptyState title="Preview unavailable">Ask the agent to regenerate this HTML or PDF document.</EmptyState>
        : pdf ? <iframe key={`${path}:${content.version}`} src={url} title={document.title} className="min-h-0 w-full flex-1 border-0 bg-white" referrerPolicy="no-referrer" />
        : commentable ? <div className="min-h-0 flex-1">
          <CommentedFile workspaceId={workspaceId} path={chosen} state={comments} panel={panel} onPanel={setPanel}
            html={{ url, title: document.title, channel, frame: (ref) => <div className="flex h-full min-h-0 flex-col">{frame(ref)}</div> }} />
        </div>
        : frame()}
      <footer className="shrink-0 border-t border-line px-3 py-2 text-[11px] text-muted">Ask for changes in this conversation{commentable && ", or select a passage to comment on it"}. The preview refreshes after each turn.</footer>
    </section>
  );
}
