import { type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";
import { QUOTE_MAX, quoteOf } from "@/lib/shareComments";
// One script for the share page and the app's reader, whose document the daemon serves with it.
import annotateDocument from "../../../crates/chauffeurd/src/html_passages.js?raw";

export type PassageSelection = { quote: string; top: number; left: number };
/** An HTML document whose passages take comments: `url` loads it with the passages script,
 * announced with `channel`; `frame` draws its iframe (a sandboxed one by default). */
export type HtmlPreview = { url: string; title: string; channel: string; frame?: (ref: RefObject<HTMLIFrameElement | null>) => ReactNode };
type Anchor = { id: string; quote: string; resolved: boolean };
type AnnotationState = { anchors: Anchor[]; active: string | null; focus: number; clear: number };

export function htmlPassageScript(channel: string): string {
  return `<script>(${annotateDocument})(${JSON.stringify(channel)},${QUOTE_MAX})</script>`;
}

export function HtmlPassages({ preview, annotations, onSelection, onThread, onMissing }: {
  preview: HtmlPreview;
  annotations: AnnotationState;
  onSelection: (selection: PassageSelection | null) => void;
  onThread: (id: string) => void;
  onMissing: (ids: string[]) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const latest = useRef({ annotations, onSelection, onThread, onMissing });
  latest.current = { annotations, onSelection, onThread, onMissing };
  useLayoutEffect(() => {
    // Only the injected script for this preview knows the handshake value and holds the port.
    const connect = (event: MessageEvent<unknown>) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== "null" || port.current) return;
      const data = event.data;
      if (!data || typeof data !== "object" || !("type" in data) || data.type !== "html-passages"
        || !("channel" in data) || data.channel !== preview.channel || event.ports.length !== 1) return;
      const connection = event.ports[0];
      port.current = connection;
      connection.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (!data || typeof data !== "object" || !("type" in data)) return;
        const { annotations, onSelection, onThread, onMissing } = latest.current;
        if (data.type === "selection") {
          const box = frame.current?.getBoundingClientRect();
          if (!box || !("quote" in data) || typeof data.quote !== "string" || data.quote.length > QUOTE_MAX
            || !("top" in data) || typeof data.top !== "number" || !Number.isFinite(data.top)
            || !("left" in data) || typeof data.left !== "number" || !Number.isFinite(data.left)) {
            onSelection(null);
            return;
          }
          const quote = quoteOf(data.quote);
          onSelection(quote ? {
            quote,
            top: Math.max(box.top, Math.min(box.top + data.top, box.bottom - 34)),
            left: Math.max(box.left, Math.min(box.left + data.left, box.right)),
          } : null);
        } else if (data.type === "thread" && "id" in data && typeof data.id === "string") {
          const id = data.id;
          if (annotations.anchors.some((anchor) => anchor.id === id)) onThread(id);
        } else if (data.type === "missing" && "ids" in data && Array.isArray(data.ids)) {
          const ids: unknown[] = data.ids;
          onMissing(annotations.anchors.filter((anchor) => ids.includes(anchor.id)).map((anchor) => anchor.id));
        }
      };
      connection.postMessage(latest.current.annotations);
    };
    window.addEventListener("message", connect);
    return () => {
      window.removeEventListener("message", connect);
      port.current?.close();
      port.current = null;
    };
  }, [preview.channel]);
  useLayoutEffect(() => port.current?.postMessage(annotations), [annotations]);
  return preview.frame ? preview.frame(frame) : <iframe key={preview.channel} ref={frame} src={preview.url} title={preview.title}
    sandbox="allow-scripts" referrerPolicy="no-referrer" className="h-full w-full border-0 bg-white" />;
}
