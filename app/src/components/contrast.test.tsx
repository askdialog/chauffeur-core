// What the shared buttons and badges say reads at 4.5:1 (DESIGN.md) on every surface they sit on, at rest and
// under the mouse: worked out from the classes they render and the theme's own colours.

import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { contrast, mix } from "@/lib/palette";
import { Badge, Button } from "./ui";

const css = await Bun.file(new URL("../../sdk/theme.css", import.meta.url)).text();
const colours: Record<string, string> = { white: "#ffffff" };
for (const [, name, value] of css.matchAll(/--color-([a-z-]+): (#[0-9a-f]{6})/g)) colours[name] = value;

/** The colour a class of this kind gives over `under`; under the mouse, a `hover:` one wins. */
function painted(html: string, kind: "text" | "bg", under: string, hover: boolean): string {
  const classes = /class="([^"]*)"/.exec(html)![1].split(" ");
  const found = classes.flatMap((name) => {
    const [, hovered, colour, percent] = new RegExp(`^(hover:)?${kind}-([a-z-]+)(?:/(\\d+))?$`).exec(name) ?? [];
    return colour in colours && (hover || !hovered) ? [{ hovered: !!hovered, colour: mix(under, colours[colour], Number(percent ?? 100) / 100) }] : [];
  });
  return (found.find((one) => one.hovered) ?? found[0])?.colour ?? under;
}

function tooDim(name: string, element: ReactElement, states: boolean[]) {
  const html = renderToStaticMarkup(element);
  return ["bg", "sidebar", "panel", "raised", "hover"].flatMap((surface) =>
    states.flatMap((hover) => {
      const ground = painted(html, "bg", colours[surface], hover);
      const ratio = contrast(painted(html, "text", ground, hover), ground);
      return ratio < 4.5 ? [`${name} on ${surface}${hover ? ", under the mouse" : ""}: ${ratio.toFixed(2)}`] : [];
    }),
  );
}

test("every button reads on every surface, under the mouse too", () => {
  const variants = ["primary", "secondary", "ghost", "danger", "success"] as const;
  expect(variants.flatMap((variant) => tooDim(variant, <Button variant={variant}>Send</Button>, [false, true]))).toEqual([]);
});

test("every badge reads on every surface, a row under the mouse included", () => {
  const tones = ["neutral", "accent", "working", "attention", "danger", "success"] as const;
  expect(tones.flatMap((tone) => tooDim(tone, <Badge tone={tone}>3</Badge>, [false]))).toEqual([]);
});
