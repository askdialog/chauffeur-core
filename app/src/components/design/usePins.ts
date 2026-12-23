// The pins of a canvas's comments (story 51), shared by the app's canvas and a share's reviewer
// page: which framed screens are mounted (the canvas's, and the one full screen or Present shows),
// which of the pins' selectors they still find (asked of a screen when it loads and when the
// threads change, see mergeFound), the pins to draw and the stale threads.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PinElement } from "@chauffeur/protocol";
import { type DrawnPin, type FoundIn, mergeFound, pinsOf, selectorsToCheck, type Thread, withCapture } from "@/lib/comments";
import { elementAt, selectorsFound } from "./captureBridge";

/** How long a comment waits for its screen's page, on a canvas that shows a picture in its place. */
const PAGE_WAIT_MS = 5000;

export function usePins(threads: readonly Thread[]) {
  const [found, setFound] = useState<Record<string, FoundIn>>({});
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  const overlayFrames = useRef(new Map<string, HTMLIFrameElement>());
  /** Who waits for the canvas's page of a screen to load, by file. */
  const waiting = useRef(new Map<string, Set<(frame: HTMLIFrameElement) => void>>());
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const checkScreen = useCallback(async (file: string, current: readonly Thread[]) => {
    const selectors = selectorsToCheck(current, file);
    if (selectors.length === 0) return;
    for (const frame of [frames.current.get(file), overlayFrames.current.get(file)]) {
      if (!frame) continue;
      const src = frame.getAttribute("src") ?? "";
      const answer = await selectorsFound(frame, selectors);
      if (answer) setFound((f) => ({ ...f, [file]: mergeFound(f[file], src, answer) }));
    }
  }, []);
  const track = useCallback(
    (map: Map<string, HTMLIFrameElement>, file: string, frame: HTMLIFrameElement | null, loaded: boolean) => {
      if (frame) map.set(file, frame);
      else map.delete(file);
      if (loaded) void checkScreen(file, threadsRef.current);
    },
    [checkScreen],
  );
  const onFrame = useCallback((file: string, frame: HTMLIFrameElement | null, loaded: boolean) => {
    track(frames.current, file, frame, loaded);
    if (!frame || !loaded) return;
    for (const resolve of waiting.current.get(file) ?? []) resolve(frame);
    waiting.current.delete(file);
  }, [track]);
  /** A frame of full screen or Present, mounted (null when gone) or loaded. */
  const onOverlayFrame = useCallback((file: string, frame: HTMLIFrameElement | null, loaded: boolean) => track(overlayFrames.current, file, frame, loaded), [track]);
  useEffect(() => {
    for (const file of new Set(threads.map((t) => t.comment.screen))) void checkScreen(file, threads);
  }, [threads, checkScreen]);
  const pins = useMemo(() => {
    const byFile: Record<string, DrawnPin[]> = {};
    for (const file of new Set(threads.map((t) => t.comment.screen))) byFile[file] = pinsOf(threads, file, found[file]?.selectors ?? null);
    return byFile;
  }, [threads, found]);
  const stale = useMemo(() => new Set(Object.values(pins).flat().filter((p) => p.stale).map((p) => p.thread.comment.id)), [pins]);
  /** Whether a version of a screen (its canvas source) still has pins to look for in its page. */
  const unchecked = useCallback((file: string, src: string) => {
    const known = found[file];
    return selectorsToCheck(threads, file).some((selector) => known?.src !== withCapture(src) || !(selector in known.selectors));
  }, [threads, found]);
  /**
   * The element under a point of a screen, from `frame` (the one the user clicked, full screen or
   * in Present) else the canvas's, which a canvas showing a picture starts for it; null when it
   * does not answer.
   */
  const elementUnder = useCallback(async (file: string, x: number, y: number, frame?: HTMLIFrameElement | null): Promise<PinElement | null> => {
    const target = frame ?? frames.current.get(file) ?? await new Promise<HTMLIFrameElement | null>((resolve) => {
      const waiters = waiting.current.get(file) ?? new Set();
      waiting.current.set(file, waiters.add(resolve));
      setTimeout(() => {
        waiters.delete(resolve);
        resolve(null);
      }, PAGE_WAIT_MS);
    });
    return target ? elementAt(target, x, y) : null;
  }, []);
  return { onFrame, onOverlayFrame, pins, stale, unchecked, elementUnder };
}
