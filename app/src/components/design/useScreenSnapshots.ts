// The canvas's sharp pictures of its screens (story 47), on macOS (see lib/screenSnapshots.ts):
// taken natively once the view has stayed still a moment, the screen nearest the middle first, a
// few at a time. Each screen keeps a few, and those laid over it are chosen at every frame, so
// that the view is sharp as soon as it stops whenever a picture already serves it. A screen whose
// picture shows no longer runs its page (see liveScreens).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type CanvasLayout, rowTop, screenSrc, type Size, type View, visibleScreens } from "@/lib/canvas";
import { releaseScreenSnapshots, screenSnapshot } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import {
  currentPicture,
  keepSnapshots,
  type LaidSnapshot,
  laidSnapshots,
  liveScreens,
  picturesToTake,
  pruneSnapshots,
  type Snapshot,
  type SnapshotRequest,
  snapshotKey,
  visiblePart,
} from "@/lib/screenSnapshots";

/** How long the view stays still before pictures are taken. */
const SETTLE_MS = 150;
/** How many pictures are taken at once: each loads its page in a web view of its own, out of the app's process. */
export const PARALLEL = 3;
/** How long those views are kept once every picture is taken: each is a process holding a page. */
const RELEASE_MS = 20_000;

const NONE: ReadonlySet<string> = new Set();

export type CanvasPictures = {
  /** The pictures laid over each screen, by layout id, the lowest first. */
  laid: Record<string, LaidSnapshot[]>;
  /** The screens that run their page, by layout id. */
  live: ReadonlySet<string>;
  /** A picture is drawn: the page it replaces may go. */
  onDrawn: (url: string) => void;
};

/** What comments need of the screens' pages. */
export type PageNeeds = {
  /** Whether the pins of a version (`src`) of a screen are still to be looked for in its page. */
  unchecked: (file: string, src: string) => boolean;
  /** The screen a pin is being put on. */
  asked: string | null;
};

/** The display's device pixel ratio, again when the window moves to another display. */
function useDevicePixelRatio(): number {
  const [ratio, setRatio] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    const query = window.matchMedia(`(resolution: ${ratio}dppx)`);
    const changed = () => setRatio(window.devicePixelRatio || 1);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, [ratio]);
  return ratio;
}

/** The pictures of the screens shown and the pages still run; none when `enabled` is false: every page runs. */
export function useScreenSnapshots(layout: CanvasLayout, view: View, area: Size | null, enabled: boolean, { unchecked, asked }: PageNeeds): CanvasPictures | undefined {
  const ratio = useDevicePixelRatio();
  const pictures = useRef(new Map<string, Snapshot[]>());
  /** The pictures drawn, by URL. */
  const drawn = useRef(new Set<string>());
  /** The pictures that failed, by key, and the screens left without the one they needed, by layout id. */
  const failed = useRef(new Set<string>());
  const unpictured = useRef(new Set<string>());
  /** Counts what changed in the refs above. */
  const [changes, setChanges] = useState(0);
  const changed = useCallback(() => setChanges((n) => n + 1), []);
  const latest = useRef({ layout, view, area, ratio, enabled, moved: 0 });
  latest.current = { ...latest.current, layout, view, area, ratio, enabled };
  const running = useRef(new Set<string>());
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  /** The last view that stayed still: which pages run changes with it, not all along a gesture. */
  const [settled, setSettled] = useState<{ layout: CanvasLayout; view: View } | null>(null);

  const drop = useCallback((dropped: Snapshot[]) => {
    for (const picture of dropped) {
      URL.revokeObjectURL(picture.url);
      drawn.current.delete(picture.url);
    }
  }, []);

  const take = useCallback(() => {
    const picture = async (request: SnapshotRequest) => {
      const key = snapshotKey(request);
      running.current.add(key);
      try {
        const blob = await screenSnapshot(request);
        if (!mounted.current || !latest.current.enabled || !currentPicture(request, latest.current.layout)) return;
        const added: Snapshot = { src: request.src, rect: request.rect, density: request.density, whole: request.whole, url: URL.createObjectURL(blob) };
        const { kept, dropped } = keepSnapshots(pictures.current.get(request.id) ?? [], added);
        pictures.current.delete(request.id);
        pictures.current.set(request.id, kept);
        unpictured.current.delete(request.id);
        const { layout, view, area } = latest.current;
        drop([...dropped, ...pruneSnapshots(pictures.current, layout, view, area)]);
        changed();
      } catch (error) {
        // The screen's page runs in its place; this picture is not asked for again.
        failed.current.add(key);
        unpictured.current.add(request.id);
        changed();
        console.warn(`could not picture ${request.file}`, errorMessage(error));
      } finally {
        running.current.delete(key);
        take();
      }
    };
    const { layout, view, area, ratio, moved, enabled } = latest.current;
    if (!mounted.current || !enabled || !area || performance.now() - moved < SETTLE_MS) return;
    clearTimeout(idle.current);
    const wanted = picturesToTake(layout, view, area, ratio, (id) => pictures.current.get(id) ?? [], failed.current);
    for (const request of wanted.filter((r) => !running.current.has(snapshotKey(r))).slice(0, Math.max(0, PARALLEL - running.current.size))) void picture(request);
    if (running.current.size === 0) idle.current = setTimeout(() => void releaseScreenSnapshots().catch(() => {}), RELEASE_MS);
  }, [changed, drop]);

  useEffect(() => {
    const dropped = pruneSnapshots(pictures.current, layout, view, area);
    drop(dropped);
    if (dropped.length) changed();
  }, [layout, view, area, drop, changed]);

  useEffect(() => {
    failed.current.clear();
    unpictured.current.clear();
  }, [layout]);

  useEffect(() => {
    if (!enabled) return;
    latest.current.moved = performance.now();
    const timer = setTimeout(() => {
      setSettled({ layout, view });
      take();
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [enabled, layout, view, area, ratio, take]);

  useEffect(() => {
    mounted.current = true;
    const kept = pictures.current;
    return () => {
      mounted.current = false;
      clearTimeout(idle.current);
      for (const list of kept.values()) for (const picture of list) URL.revokeObjectURL(picture.url);
      kept.clear();
      // The views are opened again for the next canvas.
      releaseScreenSnapshots().catch(() => {});
    };
  }, []);

  const laid = useMemo(() => {
    const shown: Record<string, LaidSnapshot[]> = {};
    if (!enabled || !area || changes === 0) return shown;
    visibleScreens(layout, view, area).forEach((screens, index) => {
      const top = rowTop(layout, view, index);
      for (const placed of screens) {
        const src = screenSrc(placed.screen);
        const list = pictures.current.get(placed.id);
        if (!src || !list) continue;
        const visible = visiblePart(placed, view.x + view.scale * placed.x, top, view.scale, area) ?? { x: 0, y: 0, width: placed.width, height: placed.height };
        shown[placed.id] = laidSnapshots(list, src, visible, view.scale, ratio);
      }
    });
    return shown;
  }, [enabled, area, layout, view, ratio, changes]);

  const still = settled?.layout === layout ? settled.view : view;
  const live = useMemo(() => {
    if (!enabled || !area) return NONE;
    return liveScreens(layout, still, area, ratio, {
      pictured: (placed) => (pictures.current.get(placed.id) ?? []).some((s) => s.whole && s.src === screenSrc(placed.screen) && drawn.current.has(s.url)),
      failed: (placed) => unpictured.current.has(placed.id),
      unchecked: (placed) => {
        const src = screenSrc(placed.screen);
        return src != null && unchecked(placed.screen.file, src);
      },
      asked,
    });
  }, [enabled, area, layout, still, ratio, changes, unchecked, asked]);

  const onDrawn = useCallback((url: string) => {
    if (drawn.current.has(url)) return;
    drawn.current.add(url);
    changed();
  }, [changed]);

  return useMemo(() => (enabled ? { laid, live, onDrawn } : undefined), [enabled, laid, live, onDrawn]);
}
