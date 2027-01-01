import { expect, test } from "bun:test";
import { Glob } from "bun";

// Written by hand, a cover no one sees would end what one says each time a pane is resized.
test("whatever covers the whole page is seen to, but for the cover of what one drags", async () => {
  const sources = new URL("../", import.meta.url).pathname;
  const unseen: string[] = [];
  for await (const path of new Glob("**/*.tsx").scan(sources)) {
    if (path.endsWith(".test.tsx")) continue;
    for (const [, classes] of (await Bun.file(`${sources}${path}`).text()).matchAll(/"([^"\n]*\bfixed inset-0\b[^"\n]*)"/g)) {
      if (!/\bbg-/.test(classes!)) unseen.push(path);
    }
  }
  expect(unseen).toEqual(["components/ui.tsx"]);
});
