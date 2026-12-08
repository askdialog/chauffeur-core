import { useEffect, useRef, type MutableRefObject, type RefObject } from "react";
import { type FitMode, fittedUrl, type ZoomAction, zoomReport } from "@/lib/deliverables";

/** The document is framed at the reader's own size, as a browser or Claude shows it: it lays itself
 * out at the pane's width, scrolls natively and lays out again on a resize. The daemon's script
 * (`?fit=1`) turns a page wider than the pane, or a zoomed one, into a canvas that moves and zooms
 * (crates/chauffeurd/src/deliverable_fit.js). The page owns its zoom: the reader sends it only on
 * load (a new version keeps the zoom), its buttons as commands, never back the zoom the page
 * reports, which made a pinch oscillate. */
export function HtmlFrame({ url, title, fit, zoom, command, onZoomed, frameRef }: {
  url: string; title: string; fit: FitMode; zoom: number; command: MutableRefObject<((action: ZoomAction) => void) | null>;
  onZoomed: (zoom: { zoom: number; scale: number }) => void;
  /** The iframe, for a caller that talks to the document too (its passages' comments). */
  frameRef?: RefObject<HTMLIFrameElement | null>;
}) {
  const own = useRef<HTMLIFrameElement>(null);
  const frame = frameRef ?? own;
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
