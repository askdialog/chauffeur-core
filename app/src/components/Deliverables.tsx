import type { ChatInfo, DeliverableVersion, FileContent } from "@chauffeur/protocol";
import { Download, FileText, History, Maximize2, Minimize2, RefreshCw, Share2, X, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { deliverableDownloadUrl, deliverableFormat, type Deliverable, type FitMode, fittedUrl, fittedZoom, versionPath, type ZoomAction, zoomReport } from "@/lib/deliverables";
import { openExternal } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { client, toast, useApp } from "@/state/app";
import { useFileShare } from "./FileComments";
import { ShareDialog } from "./design/ShareDialog";
import { DeliverableContext } from "./DeliverableCard";
import { DeckReader } from "./deck/DeckReader";
import { Button, EmptyState, IconButton, Select, Spinner } from "./ui";

/** The reader belongs to this conversation; closing it never changes the chat or its draft. */
export function Deliverables({ workspaceId, chat, revision, children }: { workspaceId: string; chat?: ChatInfo; revision: number; children: ReactNode }) {
  const [document, setDocument] = useState<Deliverable | null>(null);
  const [expanded, setExpanded] = useState(false);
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
                onClose={() => { setDocument(null); setExpanded(false); }}
              />}
            </div>
          )}
        </div>
      </div>
    </DeliverableContext.Provider>
  );
}

function DeliverableReader({ workspaceId, document, revision, expanded, onExpand, onClose }: {
  workspaceId: string; document: Deliverable; revision: number; expanded: boolean; onExpand: () => void; onClose: () => void;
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
  const [sharing, setSharing] = useState(false);
  // The zoom the page reports, on top of the fit (1: fitted), and the scale it shows at. The page
  // owns them; the reader's buttons only send it commands.
  const [zoom, setZoom] = useState({ zoom: 1, scale: 1 });
  const command = useRef<((action: ZoomAction) => void) | null>(null);
  const share = useFileShare(workspaceId, chosen);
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
        <Button size="sm" variant="ghost" onClick={() => setSharing(true)} disabled={!content || !!error}><Share2 size={13} /> Share</Button>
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
        : <HtmlFrame key={`${path}:${content.version}`} url={url} title={document.title} fit={expanded ? "page" : "width"} zoom={zoom.zoom} command={command} onZoomed={setZoom} />}
      <footer className="shrink-0 border-t border-line px-3 py-2 text-[11px] text-muted">Ask for changes in this conversation. The preview refreshes after each turn.</footer>
    </section>
  );
}

/** The document is framed at the reader's own size, as a browser or Claude shows it: it lays itself
 * out at the pane's width, scrolls natively and lays out again on a resize. The daemon's script
 * (`?fit=1`) turns a page wider than the pane, or a zoomed one, into a canvas that moves and zooms
 * (crates/chauffeurd/src/deliverable_fit.js). The page owns its zoom: the reader sends it only on
 * load (a new version keeps the zoom), its buttons as commands, never back the zoom the page
 * reports, which made a pinch oscillate. */
function HtmlFrame({ url, title, fit, zoom, command, onZoomed }: {
  url: string; title: string; fit: FitMode; zoom: number; command: MutableRefObject<((action: ZoomAction) => void) | null>;
  onZoomed: (zoom: { zoom: number; scale: number }) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const send = (message: object) => frame.current?.contentWindow?.postMessage(message, "*");
  command.current = (action) => send({ type: "chauffeur:zoom", action });
  const loadedZoom = useRef(zoom);
  loadedZoom.current = zoom;
  useEffect(() => { send({ type: "chauffeur:fit", mode: fit }); }, [fit]);
  const zoomed = useRef(onZoomed);
  zoomed.current = onZoomed;
  useEffect(() => {
    // The frame's origin is opaque: its messages are known by their source.
    const listen = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const reported = zoomReport(event.data);
      if (reported) zoomed.current(reported);
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);
  return (
    <iframe ref={frame} src={fittedUrl(url)} title={title} onLoad={() => send({ type: "chauffeur:fit", mode: fit, zoom: loadedZoom.current })}
      className="min-h-0 w-full flex-1 border-0 bg-white" sandbox="allow-scripts" referrerPolicy="no-referrer" />
  );
}
