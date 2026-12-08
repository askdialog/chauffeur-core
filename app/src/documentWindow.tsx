import { RefreshCw, ZoomIn, ZoomOut } from "lucide-react";
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { HtmlFrame } from "./components/HtmlFrame";
import { EmptyState, IconButton } from "./components/ui";
import "./index.css";
import { fittedZoom, shownDocument, type ZoomAction } from "./lib/deliverables";

declare global {
  interface Window {
    /** Called by the app after a turn changed the document `url` (document_window.rs). */
    __chauffeurRefresh?: (url: string) => void;
  }
}

/** A document of the chat in a window of its own, framed as the chat's reader frames it. */
function DocumentWindow() {
  const [shown, setShown] = useState(() => shownDocument(location.hash));
  const [reload, setReload] = useState(0);
  const [zoom, setZoom] = useState({ zoom: 1, scale: 1 });
  const command = useRef<((action: ZoomAction) => void) | null>(null);
  useEffect(() => {
    const change = () => setShown(shownDocument(location.hash));
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  useEffect(() => {
    document.title = shown?.title ?? "Chauffeur";
    window.__chauffeurRefresh = (url) => { if (url === shown?.url) setReload((n) => n + 1); };
  }, [shown]);
  if (!shown) return <EmptyState title="No document">Open a document from its preview in a chat.</EmptyState>;
  return (
    <div className="flex h-screen flex-col bg-panel text-fg">
      <header className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        <span className="min-w-0 flex-1 truncate px-1 text-[12px] font-medium">{shown.title}</span>
        <IconButton title="Zoom out" onClick={() => command.current?.("out")}><ZoomOut size={14} /></IconButton>
        <IconButton className="w-auto min-w-[44px] px-1 text-[11px] tabular-nums" title={fittedZoom(zoom.zoom) ? "Actual size" : "Fit to page"}
          onClick={() => command.current?.(fittedZoom(zoom.zoom) ? "actual" : "fit")}>{Math.round(zoom.scale * 100)}%</IconButton>
        <IconButton title="Zoom in" onClick={() => command.current?.("in")}><ZoomIn size={14} /></IconButton>
        <IconButton title="Reload document" onClick={() => setReload(reload + 1)}><RefreshCw size={14} /></IconButton>
      </header>
      <HtmlFrame key={`${shown.url}:${reload}`} url={shown.url} title={shown.title} fit="page" zoom={zoom.zoom} command={command} onZoomed={setZoom} />
    </div>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <DocumentWindow />
    </StrictMode>,
  );
}
