import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../index.css";
import { sharePageOf } from "@/lib/workspaceSharePage";
import { useToasts } from "@/state/toasts";
import { SharePage } from "./SharePage";
import { WorkspaceSharePage } from "./WorkspaceSharePage";

// One build serves both kinds of share: a design's at /s/<id>, a workspace's at /w/<id>.
const page = sharePageOf(location.pathname);

function ShareFeedback() {
  const latest = useToasts((state) => state.toasts.at(-1));
  if (!latest) return null;
  return (
    <div role="status" className="pointer-events-none fixed inset-x-4 bottom-4 z-[60] flex justify-center">
      <div className="rounded-md border border-line-strong bg-raised px-3 py-1.5 text-[12px] text-fg shadow-xl">{latest.message}</div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {page?.kind === "workspace" ? <WorkspaceSharePage id={page.id} /> : <SharePage />}
    <ShareFeedback />
  </StrictMode>,
);
