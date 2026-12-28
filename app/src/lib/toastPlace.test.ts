import { describe, expect, test } from "bun:test";
import { type Box, toastRoom } from "./toastPlace";

// The smallest window: 900 × 560, the toasts' column 380 wide at 16 from its edges.
const column: Box = { left: 504, top: 16, right: 884, bottom: 544 };
const box = (top: number, bottom: number, left = 76, right = 880): Box => ({ left, top, right, bottom });

describe("where the toasts go", () => {
  test("the bottom right corner, when nothing there is to be left in sight", () => {
    expect(toastRoom(column, 38, [])).toEqual({ top: 16, bottom: 544 });
    expect(toastRoom(column, 38, [box(440, 560, 0, 400)])).toEqual({ top: 16, bottom: 544 });
  });

  test("above the message field, its Send button and the question asked in its place", () => {
    expect(toastRoom(column, 98, [box(440, 560)]).bottom).toBe(432);
    expect(toastRoom(column, 98, [box(232, 560)]).bottom).toBe(224);
  });

  test("above a request of the conversation too, when what is between it and the field is too short", () => {
    const [request, field] = [box(250, 370), box(440, 560)];
    expect(toastRoom(column, 38, [request, field])).toEqual({ top: 378, bottom: 432 });
    expect(toastRoom(column, 98, [request, field])).toEqual({ top: 16, bottom: 242 });
  });

  test("too many for any place, they are cut in the tallest rather than put over what waits", () => {
    expect(toastRoom(column, 500, [box(250, 370), box(440, 560)])).toEqual({ top: 16, bottom: 242 });
  });

  test("the corner again when what waits takes the whole column, or leaves less than a line to read", () => {
    expect(toastRoom(column, 38, [box(0, 560)])).toEqual({ top: 16, bottom: 544 });
    expect(toastRoom(column, 38, [box(46, 560)])).toEqual({ top: 16, bottom: 544 });
  });
});
