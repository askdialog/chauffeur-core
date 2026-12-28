import { describe, expect, test } from "bun:test";
import {
  closeSide,
  DEFAULT_LAYOUT,
  defaultMain,
  DIVIDER,
  dropZone,
  filesBeside,
  LAYOUTS_KEY,
  MIN_PANE,
  moveToMain,
  openSide,
  openTasksOnce,
  panes,
  parseLayouts,
  serializeLayouts,
  shareAt,
  showView,
  SIDE_HEADER,
  sidePixels,
  splitBoxes,
  type SplitLayout,
  toggleSide,
  tooSmall,
} from "./splitLayout";

const withSide = (side: SplitLayout["side"], position: SplitLayout["position"] = "right"): SplitLayout => ({
  ...DEFAULT_LAYOUT,
  side,
  last: side ?? DEFAULT_LAYOUT.last,
  position,
});

describe("a file named in a view opens beside it", () => {
  test("from the chat in the main pane, on the right when the split is closed", () => {
    const opened = filesBeside({ ...DEFAULT_LAYOUT, position: "bottom" }, "chat", "chat", false);
    expect(opened?.layout.side).toBe("files");
    expect(opened?.layout.position).toBe("right");
    expect(opened?.main).toBe("chat");
  });

  test("in the side pane where it is, replacing its view", () => {
    const opened = filesBeside(withSide("terminal", "bottom"), "tasks", "tasks", false);
    expect(opened?.layout.side).toBe("files");
    expect(opened?.layout.position).toBe("bottom");
    expect(opened?.main).toBe("tasks");
  });

  test("in the main pane when the view naming it is on the side, or the split waits", () => {
    expect(filesBeside(withSide("chat"), "terminal", "chat", false)).toBeNull();
    expect(filesBeside(DEFAULT_LAYOUT, "chat", "chat", true)).toBeNull();
    expect(filesBeside(DEFAULT_LAYOUT, "files", "files", false)).toBeNull();
  });
});

describe("which view goes where", () => {
  test("⌘\\ opens the terminal on the right first, and closes it again", () => {
    const opened = toggleSide(DEFAULT_LAYOUT, "chat");
    expect(opened.layout.side).toBe("terminal");
    expect(opened.layout.position).toBe("right");
    expect(opened.main).toBe("chat");
    const closed = toggleSide(opened.layout, opened.main);
    expect(closed.layout.side).toBeNull();
    expect(closed.layout.last).toBe("terminal");
    expect(closed.main).toBe("chat");
  });

  test("⌘\\ opens the last side view where it was", () => {
    const diffBelow = closeSide(withSide("diff", "bottom"));
    const opened = toggleSide(diffBelow, "chat");
    expect(opened.layout.side).toBe("diff");
    expect(opened.layout.position).toBe("bottom");
  });

  test("the view shown in the main pane leaves it for the side: the main pane shows another", () => {
    const moved = openSide(DEFAULT_LAYOUT, "terminal", "terminal", "right");
    expect(moved.layout.side).toBe("terminal");
    expect(moved.main).toBe("chat");
    // The chat going to the side swaps with the side's view.
    const swapped = openSide(withSide("terminal"), "chat", "chat", "right");
    expect(swapped).toEqual({ layout: { ...withSide("chat") }, main: "terminal" });
    // With nothing on the side, the chat leaves the terminal in the main pane.
    expect(openSide(DEFAULT_LAYOUT, "chat", "chat", "bottom").main).toBe("terminal");
  });

  test("opening another view on the side replaces the one there", () => {
    const next = openSide(withSide("terminal"), "chat", "diff", "bottom");
    expect(next.layout.side).toBe("diff");
    expect(next.layout.position).toBe("bottom");
    expect(next.main).toBe("chat");
  });

  test("moving the side's view back to the main area closes the split", () => {
    const back = moveToMain(withSide("terminal"), "terminal");
    expect(back.layout.side).toBeNull();
    expect(back.main).toBe("terminal");
    // Another view dropped on the tab bar is only shown in the main pane.
    const other = moveToMain(withSide("terminal"), "diff");
    expect(other.layout.side).toBe("terminal");
    expect(other.main).toBe("diff");
  });

  test("the side's tab focuses the side pane rather than showing the view twice", () => {
    expect(showView(withSide("terminal"), "chat", "terminal", false)).toEqual({ main: "chat", focusSide: true });
    expect(showView(withSide("terminal"), "chat", "diff", false)).toEqual({ main: "diff", focusSide: false });
    expect(showView(DEFAULT_LAYOUT, "chat", "terminal", false)).toEqual({ main: "terminal", focusSide: false });
    // A window too small for the split shows it in the main pane.
    expect(showView(withSide("terminal"), "chat", "terminal", true)).toEqual({ main: "terminal", focusSide: false });
  });

  test("the split waits while the window is too small or both panes would show one view", () => {
    expect(panes(withSide("terminal"), "chat", false).side).toBe("terminal");
    expect(panes(withSide("terminal"), "chat", true).side).toBeNull();
    expect(panes(withSide("terminal"), "terminal", false).side).toBeNull();
    expect(panes(DEFAULT_LAYOUT, "chat", false).side).toBeNull();
  });

  test("the main pane starts on the chat, or on the terminal when the chat is on the side", () => {
    expect(defaultMain(DEFAULT_LAYOUT)).toBe("chat");
    expect(defaultMain(withSide("terminal"))).toBe("chat");
    expect(defaultMain(withSide("chat"))).toBe("terminal");
  });
});

describe("the Tasks view opens by itself", () => {
  test("once, on the right of the view shown; closed, it stays so, after a restart too", () => {
    const opened = openTasksOnce({ ...DEFAULT_LAYOUT, position: "bottom" }, "chat");
    expect(opened?.main).toBe("chat");
    expect(opened?.layout).toMatchObject({ side: "tasks", position: "right" });
    const closed = closeSide(opened!.layout);
    expect(openTasksOnce(closed, "chat")).toBeNull();
    expect(openTasksOnce(parseLayouts(serializeLayouts({ ws: closed })).ws, "chat")).toBeNull();
    // Still one shortcut away.
    expect(toggleSide(closed, "chat").layout.side).toBe("tasks");
  });

  test("not in place of a view on the side, nor when it shows already", () => {
    expect(openTasksOnce(withSide("terminal"), "chat")).toBeNull();
    expect(openTasksOnce(DEFAULT_LAYOUT, "tasks")).toBeNull();
    // Neither counts: it may open later.
    expect(openTasksOnce(closeSide(withSide("terminal")), "chat")).not.toBeNull();
  });

  test("not once the user had it on the side, closed since or given up for another view", () => {
    const byHand = openSide(DEFAULT_LAYOUT, "chat", "tasks", "bottom").layout;
    expect(openTasksOnce(closeSide(byHand), "chat")).toBeNull();
    expect(openTasksOnce(closeSide(openSide(byHand, "chat", "diff", "right").layout), "chat")).toBeNull();
    const board = parseLayouts('{"ws":{"side":"board"}}').ws;
    expect(openTasksOnce(closeSide(board), "chat")).toBeNull();
  });
});

describe("sizes", () => {
  test("a window too narrow for two panes collapses a split on the right, not one below", () => {
    const narrow = MIN_PANE.right * 2 + DIVIDER - 1;
    expect(tooSmall("right", narrow, 900)).toBe(true);
    expect(tooSmall("right", narrow + 1, 900)).toBe(false);
    expect(tooSmall("bottom", narrow, 900)).toBe(false);
    expect(tooSmall("bottom", 1200, MIN_PANE.bottom * 2 + DIVIDER - 1)).toBe(true);
  });

  test("each pane keeps its minimum size", () => {
    expect(sidePixels("right", 0.42, 1000)).toBe(420);
    expect(sidePixels("right", 0.05, 1000)).toBe(MIN_PANE.right);
    expect(sidePixels("right", 0.95, 1000)).toBe(1000 - MIN_PANE.right - DIVIDER);
    expect(sidePixels("bottom", 0.01, 600)).toBe(MIN_PANE.bottom);
  });

  test("the boxes tile the view area", () => {
    const right = splitBoxes("right", 0.4, 1000, 700);
    expect(right.main).toEqual({ left: 0, top: 0, width: 600 - DIVIDER, height: 700 });
    expect(right.divider.left + right.divider.width).toBe(right.header.left);
    expect(right.header).toEqual({ left: 600, top: 0, width: 400, height: SIDE_HEADER });
    expect(right.side).toEqual({ left: 600, top: SIDE_HEADER, width: 400, height: 700 - SIDE_HEADER });
    const bottom = splitBoxes("bottom", 0.4, 1000, 700);
    expect(bottom.main.height + DIVIDER + bottom.header.height + bottom.side.height).toBe(700);
    expect(bottom.side.top + bottom.side.height).toBe(700);
  });

  test("the divider dragged gives the side its share, within the minimums", () => {
    const area = { left: 100, top: 50, width: 1000, height: 600 };
    expect(shareAt("right", area, { x: 700, y: 0 })).toBeCloseTo(0.4);
    expect(shareAt("right", area, { x: 1095, y: 0 })).toBeCloseTo(MIN_PANE.right / 1000);
    expect(shareAt("bottom", area, { x: 0, y: 410 })).toBeCloseTo(0.4);
  });
});

describe("drop zones", () => {
  const area = { left: 0, top: 100, width: 900, height: 600 };
  test("near the right edge lands on the right, near the bottom below, the middle nowhere", () => {
    expect(dropZone(area, { x: 850, y: 300 })).toBe("right");
    expect(dropZone(area, { x: 300, y: 650 })).toBe("bottom");
    expect(dropZone(area, { x: 450, y: 400 })).toBeNull();
    expect(dropZone(area, { x: 1000, y: 400 })).toBeNull();
    expect(dropZone(area, { x: 450, y: 50 })).toBeNull();
  });

  test("in the corner, the nearer edge wins", () => {
    expect(dropZone(area, { x: 895, y: 600 })).toBe("right");
    expect(dropZone(area, { x: 700, y: 695 })).toBe("bottom");
  });
});

describe("kept per workspace", () => {
  test("a layout survives a round trip", () => {
    const layouts = { "ws-1": { ...withSide("diff", "bottom"), size: { right: 0.5, bottom: 0.3 } } };
    expect(parseLayouts(serializeLayouts(layouts))).toEqual(layouts);
    expect(LAYOUTS_KEY).toBe("chauffeur.splitLayouts");
  });

  test("the Tasks view is kept on the side and as the view ⌘\\ reopens; a layout saved before it still loads", () => {
    const tasks = openSide(DEFAULT_LAYOUT, "chat", "tasks", "right").layout;
    expect(tasks).toMatchObject({ side: "tasks", last: "tasks" });
    expect(parseLayouts(serializeLayouts({ ws: tasks }))).toEqual({ ws: tasks });
    const before = '{"ws":{"side":"terminal","last":"terminal","position":"bottom","size":{"right":0.5,"bottom":0.3}}}';
    expect(parseLayouts(before)).toEqual({ ws: { side: "terminal", last: "terminal", position: "bottom", size: { right: 0.5, bottom: 0.3 } } });
  });

  test("a version from before the Tasks view finds the pane it knew, on the side or closed", () => {
    // What it did with a view's name: one it did not know was dropped.
    const known = ["chat", "board", "diff", "files", "terminal", "processes", "database", "agent_context", "routine"];
    const before = (text: string) => Object.values(JSON.parse(text) as Record<string, { side: string | null; last: string }>)
      .map(({ side, last }) => [side && known.includes(side) ? side : null, known.includes(last) ? last : "terminal"]);
    const tasks = openSide(DEFAULT_LAYOUT, "chat", "tasks", "right").layout;
    expect(before(serializeLayouts({ on: tasks, closed: closeSide(tasks), other: withSide("diff") }))).toEqual([["board", "board"], [null, "board"], ["diff", "diff"]]);
  });

  test("a layout saved with the Processes view shows the Terminal, where the scripts' output went", () => {
    expect(parseLayouts('{"on":{"side":"processes","last":"processes","position":"bottom"},"closed":{"side":null,"last":"processes"}}')).toMatchObject({
      on: { side: "terminal", last: "terminal", position: "bottom" },
      closed: { side: null, last: "terminal" },
    });
  });

  test("a Board closed before the Tasks view came counts as the view closed: it does not open by itself", () => {
    const { ws } = parseLayouts('{"ws":{"side":null,"last":"board"}}');
    expect(openTasksOnce(ws, "chat")).toBeNull();
    expect(openTasksOnce(parseLayouts('{"ws":{"side":null,"last":"diff"}}').ws, "chat")).not.toBeNull();
  });

  test("a layout saved with the Board shows the Tasks view in its place", () => {
    const saved = '{"on":{"side":"board","last":"board","position":"bottom","size":{"right":0.5,"bottom":0.3}},"closed":{"side":null,"last":"board"}}';
    expect(parseLayouts(saved)).toMatchObject({
      on: { side: "tasks", last: "tasks", position: "bottom", size: { right: 0.5, bottom: 0.3 } },
      closed: { side: null, last: "tasks" },
    });
  });

  test("anything unreadable falls back to the defaults", () => {
    expect(parseLayouts("not json")).toEqual({});
    expect(parseLayouts("[1]")).toEqual({});
    expect(parseLayouts(null)).toEqual({});
    expect(parseLayouts('{"ws":{"side":"browser","position":"left","size":{"right":7}}}')).toEqual({
      ws: DEFAULT_LAYOUT,
    });
  });

  test("the layout changed last is kept when old ones are dropped", () => {
    const layouts: Record<string, SplitLayout> = {};
    for (let i = 0; i < 205; i++) layouts[`ws-${i}`] = DEFAULT_LAYOUT;
    const kept = parseLayouts(serializeLayouts(layouts, "ws-0"));
    expect(Object.keys(kept)).toHaveLength(200);
    expect(kept["ws-0"]).toBeDefined();
    expect(kept["ws-1"]).toBeUndefined();
  });
});
