import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import { markdownText, remarkPlugins } from "./markdown";

const html = (text: string) =>
  renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins, rehypePlugins: [[rehypeKatex, { throwOnError: false, strict: false }]] }, text));
/** The formulas drawn, each as `display` or `inline` with its source on one line. */
const formulas = (text: string) =>
  [...html(text).matchAll(/(<span class="katex-display">)?<span class="katex">.*?<annotation encoding="application\/x-tex">([\s\S]*?)<\/annotation>/g)].map(
    ([, display, source]) => `${display ? "display" : "inline"} ${source.replace(/\s+/g, " ").trim()}`,
  );

describe("a formula between LaTeX's own delimiters is drawn", () => {
  test("within a line", () => {
    expect(formulas("Soit \\(x\\) un réel, \\(f(x) = x^2\\) et le triangle \\(ABC\\).")).toEqual(["inline x", "inline f(x) = x^2", "inline ABC"]);
    expect(html("Soit \\(x\\) un réel.")).toContain("<p>Soit <span");
    expect(formulas("De $5 à \\(10^2\\), puis $y^2$ pour 3 $.")).toEqual(["inline 10^2", "inline y^2"]);
    expect(formulas("| a | b |\n|---|---|\n| \\(x_1\\) | **\\(\\alpha\\)** |")).toEqual(["inline x_1", "inline \\alpha"]);
  });

  test("on its own, in one line or several", () => {
    expect(formulas("\\[x^2\\]")).toEqual(["display x^2"]);
    expect(formulas("On a :\n\\[\n\\sum_{i=1}^n x_i\n\\]\nDonc voilà.")).toEqual(["display \\sum_{i=1}^n x_i"]);
    expect(html("On a :\n\\[\nx^2\n\\]\nDonc voilà.")).toEndWith("<p>Donc voilà.</p>");
    expect(formulas("\\[ x = \\frac{1}{2}\n\\]")).toEqual(["display x = \\frac{1}{2}"]);
  });

  test("whose lines start as a list or a quote would", () => {
    expect(formulas("\\[\na\n+ b\n- c\n= d\n> e\n\n1. f\n\\]")).toEqual(["display a + b - c = d &gt; e 1. f"]);
  });

  test("with TeX's line breaks and brackets inside", () => {
    expect(formulas("\\[\\begin{pmatrix}a\\\\[2pt]b\\end{pmatrix}\\]")).toEqual(["display \\begin{pmatrix}a\\\\[2pt]b\\end{pmatrix}"]);
    expect(formulas("\\(\\left(a\\\\\\right)\\)")).toEqual(["inline \\left(a\\\\\\right)"]);
  });

  test("in a list or a quote, without leaving it", () => {
    expect(formulas("1. Un :\n   \\[\n   x^2\n   \\]\n2. Deux \\(y^2\\)")).toEqual(["display x^2", "inline y^2"]);
    expect(html("1. Un :\n   \\[\n   x^2\n   \\]\n2. Deux").match(/<li>/g)).toHaveLength(2);
    expect(html("> \\[\n> x^2\n\nAprès")).toEndWith("</blockquote>\n<p>Après</p>");
  });

  test("with the sentence's punctuation or its end after it", () => {
    expect(formulas("\\[\nx = 1\n\\].")).toEqual(["display x = 1 ."]);
    expect(formulas("\\[x^2\\] pour tout \\(x\\)")).toEqual(["inline x^2", "inline x"]);
  });

  test("while its message is still arriving, as between dollars", () => {
    expect(formulas("\\[\nx^2")).toEqual(["display x^2"]);
    expect(formulas("Soit \\(x^2")).toEqual([]);
  });
});

describe("what is not a formula stays as written", () => {
  test("brackets and parentheses escaped to be read as such", () => {
    expect(html("\\[à faire\\] relire")).toBe("<p>[à faire] relire</p>");
    expect(html("\\[Unreleased\\]")).toBe("<p>[Unreleased]</p>");
    expect(html("- \\[x\\] fait")).toContain("<li>[x] fait</li>");
    expect(html("\\[lien\\](https://example.test)")).toContain("[lien](");
    expect(html("Le drapeau \\[feature_flag\\] et \\(voir plus bas\\)")).toBe("<p>Le drapeau [feature_flag] et (voir plus bas)</p>");
  });

  test("code, an escaped backslash and an empty pair", () => {
    expect(formulas("`\\(x^2\\)`\n\n```\n\\[x^2\\]\n```\n\n    \\[x^2\\]")).toEqual([]);
    expect(formulas("\\\\(x^2\\\\)")).toEqual([]);
    expect(html("\\(\\)")).toBe("<p>()</p>");
  });

  test("a list after an escaped bracket stays a list", () => {
    expect(html("\\[note\n- a\n- b").match(/<li>/g)).toHaveLength(2);
  });
});

test("a close refused to one opening is still offered to the next", () => {
  expect(formulas("Le motif \\(foo \\(x\\)")).toEqual(["inline x"]);
  expect(formulas("\\[\nx^2\n\\] suite, puis \\[y^2\\]")).toEqual(["inline x^2", "inline y^2"]);
  expect(formulas("\\[\nx^2\n\\] suite\n\n\\[\ny^2\n\\]")).toEqual(["inline x^2", "display y^2"]);
});

test("a formula gives its source to find in a chat, however it is written", () => {
  expect(markdownText("Soit \\(c^* = \\max_j x_j\\) ici")).toBe("Soit c^* = \\max_j x_j ici");
});

test("delimiters that never close are read once, not once each", () => {
  for (const text of ["\\(", "\\(a ", "x \\[ "]) {
    const start = performance.now();
    expect(formulas(text.repeat(8000))).toEqual([]);
    expect(performance.now() - start).toBeLessThan(2000);
  }
  // Closed, but by what makes no formula.
  for (const [text, end] of [["\\[\n", "\\] suite"], ["\\[ mot ", "\\]"], ["\\(mot ", "\\)"], ["> \\[\n", "> \\] suite"]] as const) {
    const start = performance.now();
    expect(formulas(text.repeat(8000) + end)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(2000);
  }
  // One kind left open says nothing of the other, nor of the next paragraph.
  expect(formulas("Un \\(x puis \\[y^2\\], \\(z\n\n\\(t\\)")).toEqual(["inline y^2", "inline t"]);
});
