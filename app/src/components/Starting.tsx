// What the window shows while Chauffeur starts, in place of an app with nothing in it yet. After an
// update that takes a few seconds: the version it replaces closes its agents first.

import { useEffect, useId, useState } from "react";
import { client, refreshWorkspaces, useApp } from "@/state/app";
import { version } from "../../package.json";
import { Disclosure } from "./first-run/Stuck";
import { Button, cx } from "./ui";

/** The version that opened here last: another one was installed since. */
const OPENED_KEY = "chauffeur.version.opened";
/** More than a start takes with many agents to close. */
const LONG_MS = 15_000;
/** How long it takes to leave, as its `duration-200`. */
const LEAVING_MS = 200;

export function Starting() {
  const loaded = useApp((s) => s.workspacesLoaded);
  const connection = useApp((s) => s.connection);
  const [installed] = useState(() => ![null, version].includes(localStorage.getItem(OPENED_KEY)));
  const [long, setLong] = useState(false);
  const [gone, setGone] = useState(loaded);
  useEffect(() => {
    if (loaded) {
      // Its storage full, the app opens all the same: only the word on the next version is lost.
      try { localStorage.setItem(OPENED_KEY, version); } catch { /* said above */ }
    }
    const timer = loaded ? setTimeout(() => setGone(true), LEAVING_MS) : setTimeout(() => setLong(true), LONG_MS);
    return () => clearTimeout(timer);
  }, [loaded]);
  if (gone) return null;

  const again = () => (connection.status === "open" ? void refreshWorkspaces() : client.retry());
  return (
    // The mark keeps the middle, whatever is said under it.
    <div
      className={cx("fixed inset-0 z-[55] grid grid-rows-[minmax(0,1fr)_auto_minmax(0,1fr)] justify-items-center bg-bg transition-opacity duration-200", loaded && "opacity-0")}
      inert={loaded}
      data-tauri-drag-region
      data-testid="starting"
    >
      <div className="row-start-2 animate-arrive"><Mark /></div>
      <div className="row-start-3 flex w-full animate-arrive flex-col items-center overflow-y-auto px-6 pt-6 pb-4 text-center">
        <h1 className="text-[17px] font-semibold tracking-[-0.01em] text-fg">Chauffeur</h1>
        <p role="status" className="mt-1 text-[13px] text-muted">
          {long ? "This takes longer than usual. Nothing is lost." : installed ? `Version ${version} is installed. Starting…` : "Starting…"}
        </p>
        {long && (
          <div className="mt-4 flex flex-col items-center gap-1">
            <Button onClick={again}>Try again now</Button>
            <Disclosure label="Show details">
              <p className="max-w-[460px] text-[12.5px] text-muted">Still nothing? Run <code className="selectable">chauffeur daemon start</code> in a terminal, then try again.</p>
              {connection.status === "connecting" && connection.error && <p className="mt-1 max-w-[460px] font-mono text-[11.5px] break-words text-muted selectable">{connection.error}</p>}
            </Disclosure>
          </div>
        )}
      </div>
    </div>
  );
}

/** Chauffeur's mark, as `src-tauri/icons/source.svg` draws it, its C turning as the wheel one drives with. */
function Mark() {
  const ground = useId();
  return (
    <div aria-hidden className="relative size-[84px]">
      <div className="absolute -inset-32 bg-[radial-gradient(closest-side,#f5bbbd24,transparent)]" />
      <svg viewBox="100 100 824 824" className="absolute inset-0">
        <defs>
          <linearGradient id={ground} x1="236" y1="236" x2="788" y2="788" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#F6D7FC" />
            <stop offset="0.55" stopColor="#F5BBBD" />
            <stop offset="1" stopColor="#F3B37D" />
          </linearGradient>
        </defs>
        <rect x="100" y="100" width="824" height="824" rx="184" fill={`url(#${ground})`} />
      </svg>
      {/* An image of its own, which goes on turning while the app behind it takes the page's time. */}
      <svg viewBox="100 100 824 824" className="absolute inset-0 animate-wheel">
        <path d="M702.7 351.9 A249 249 0 1 0 702.7 672.1" fill="none" stroke="#141414" strokeWidth="96" />
        <circle cx="762" cy="512" r="51" fill="#141414" />
      </svg>
    </div>
  );
}
