import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import appIcon from "../src-tauri/icons/128x128@2x.png";
import { Button } from "./components/ui";
import "./index.css";
import { aboutShown } from "./lib/about";
import { closeAboutWindow, openExternal } from "./lib/native";

const SUPPORT = "https://chauffeur.askdialog.com/support";

/** The window of the app menu's About Chauffeur. */
export function AboutWindow({ hash }: { hash: string }) {
  const { name, version, commit, builtOn, notes } = aboutShown(hash);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" || (event.metaKey && event.key === "w")) void closeAboutWindow();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <main className="relative flex h-screen flex-col items-center overflow-hidden bg-sidebar px-8 pt-3 text-center text-fg">
      {/* The mark's own lilac, rose and peach, as a light behind it. */}
      <div aria-hidden className="absolute left-1/2 top-3 size-24 -translate-x-1/2 scale-150 rounded-full bg-linear-150 from-[#f6d7fc] via-[#f5bbbd] to-[#f3b37d] opacity-20 blur-2xl" />
      <img src={appIcon} alt="" width={96} height={96} draggable={false} className="relative" />
      <h1 className="relative mt-3 text-[22px] font-semibold leading-tight tracking-[-0.3px]">{name}</h1>
      <p className="relative mt-1 text-[13px] text-muted">A workspace for your coding agents</p>
      <p className="selectable mt-4 text-[13px]">
        Version {version}
        {commit && <span className="text-muted"> ({commit})</span>}
      </p>
      {builtOn && <p className="mt-0.5 text-[12px] text-faint">{builtOn.toLocaleDateString(undefined, { dateStyle: "long" })}</p>}
      <div className="mt-5 flex w-52 flex-col gap-2">
        {notes && <Button className="w-full justify-center" onClick={() => void openExternal(notes)}>What’s new</Button>}
        <Button className="w-full justify-center" onClick={() => void openExternal(SUPPORT)}>Get support</Button>
      </div>
      <p className="mt-auto pb-5 text-[11px] text-faint">Designed and built at Dialog</p>
    </main>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <AboutWindow hash={location.hash} />
    </StrictMode>,
  );
}
