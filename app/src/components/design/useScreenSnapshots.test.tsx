import { expect, mock } from "bun:test";
import { act } from "react";
import { fitView, layoutCanvas } from "@/lib/canvas";
import type { SnapshotRequest } from "@/lib/screenSnapshots";
import { deferred, domTest } from "@/test/dom";
import type { CanvasPictures } from "./useScreenSnapshots";

// Each domTest runs in a process of its own; the mock is declared there only.
const asked: Array<{ file: string; answer: (blob: Blob) => void; fail: () => void }> = [];
const inChild = process.env.CHAUFFEUR_DOM_TEST?.startsWith(`${import.meta.path}#`);
if (inChild) {
  mock.module("@/lib/native", () => ({
    screenSnapshot: (request: SnapshotRequest) => {
      const { promise, resolve } = deferred<Blob | null>();
      asked.push({ file: request.file, answer: resolve, fail: () => resolve(null) });
      return promise.then((blob) => blob ?? Promise.reject(new Error("no picture")));
    },
    releaseScreenSnapshots: async () => {},
  }));
}
const { useScreenSnapshots, PARALLEL } = inChild ? await import("./useScreenSnapshots") : { useScreenSnapshots: () => undefined, PARALLEL: 0 };

const AREA = { width: 1600, height: 1000 };
const layout = layoutCanvas([{ title: "Wall", unsorted: false, screens: Array.from({ length: 12 }, (_, i) => ({
  file: `${i}.html`, width: 1440, height: 900, url: `http://127.0.0.1:5000/s/w/c/${i}.html`, modified_ms: 1,
})) }]);
const view = fitView(layout, AREA);
const comments = { unchecked: () => false, asked: null };
let pictures: CanvasPictures | undefined;
function Canvas({ enabled = true }: { enabled?: boolean }) {
  pictures = useScreenSnapshots(layout, view, AREA, enabled, comments);
  return null;
}
const shown = () => {
  if (!pictures) throw new Error("this canvas takes no pictures");
  return pictures;
};
const idOf = (file: string) => layout.sections[0].screens.find((placed) => placed.screen.file === file)?.id ?? "";

domTest("screens are pictured a few at a time, and a page stops once its picture is drawn", import.meta.path, async ({ render, until }) => {
  await render(<Canvas />);
  expect(shown().live.size).toBe(6);
  await until(() => asked.length > 0);
  expect(asked).toHaveLength(PARALLEL);

  const [first] = asked;
  await act(async () => first.answer(new Blob(["png"])));
  await until(() => shown().laid[idOf(first.file)]?.length === 1);
  // The page stays under its picture until that one is drawn, so that the screen never goes blank.
  expect(shown().live.has(idOf(first.file))).toBe(true);
  expect(asked).toHaveLength(PARALLEL + 1);
  await act(async () => shown().onDrawn(shown().laid[idOf(first.file)][0].url));
  expect(shown().live.has(idOf(first.file))).toBe(false);
  expect(shown().live.size).toBe(5);
});

domTest("a screen that cannot be pictured runs its page, wherever it is", import.meta.path, async ({ render, until }) => {
  await render(<Canvas />);
  for (let i = 0; i < 12; i++) {
    await until(() => asked.length > i);
    await act(async () => asked[i].fail());
  }
  await until(() => shown().live.size === 12);
  expect(Object.values(shown().laid).flat()).toEqual([]);
});

domTest("without pictures, the canvas runs every page", import.meta.path, async ({ render }) => {
  await render(<Canvas enabled={false} />);
  expect(pictures).toBeUndefined();
});
