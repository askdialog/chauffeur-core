import { expect, test } from "bun:test";
import { storedWorkspaceColors, withWorkspaceColor } from "./workspaceColors";

test("setting and clearing a selection preserves other marks across reloads", () => {
  const before = { a: "Rose", c: "Blue" } as const;
  const marked = withWorkspaceColor(before, ["a", "b"], "Violet");
  const restored = storedWorkspaceColors(JSON.stringify(marked));
  expect(restored).toEqual({ a: "Violet", b: "Violet", c: "Blue" });
  expect(withWorkspaceColor(restored, ["a", "b"], null)).toEqual({ c: "Blue" });
  expect(before.a).toBe("Rose");
});

test("only known colors survive damaged or outdated preferences", () => {
  for (const raw of [null, "{", "null", '["Blue"]']) expect(storedWorkspaceColors(raw)).toEqual({});
  expect(storedWorkspaceColors('{"a":"Blue","b":"old","c":"toString","d":4}')).toEqual({ a: "Blue" });
});
