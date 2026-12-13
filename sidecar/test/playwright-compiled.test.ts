// playwright-core reads its own package.json and browsers.json through a path built from
// `__dirname`. `bun build --compile` freezes `__dirname` to the build machine's checkout and
// does not embed those files, so the released sidecar died at start on every other machine
// (0.51.0). patches/playwright-core@1.66.0.patch turns them into static requires, which the
// bundler embeds. A new playwright-core version must keep that true.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const root = dirname(createRequire(import.meta.url).resolve("playwright-core/package.json"));

test("playwright-core's own JSON files are required statically, so a compiled sidecar embeds them", () => {
  for (const file of ["package.js", "serverRegistry.js", "coreBundle.js"]) {
    const source = readFileSync(join(root, "lib", file), "utf8");
    expect(source).not.toMatch(/require\([^)]*join\(packageRoot, "(package|browsers)\.json"\)\)/);
  }
  expect(readFileSync(join(root, "lib", "package.js"), "utf8")).toContain('require("../package.json")');
  expect(readFileSync(join(root, "lib", "coreBundle.js"), "utf8")).toContain('require("../browsers.json")');
});
