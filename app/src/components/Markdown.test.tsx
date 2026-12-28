import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ImageSourceContext, Markdown } from "./Markdown";

// Server rendering hoists image preloads and keeps the newlines between blocks: neither shows.
const drawn = (text: string, streaming: boolean) =>
  renderToStaticMarkup(<Markdown text={text} streaming={streaming} />)
    .replace(/<link [^>]*\/>/g, "")
    .replace(/\n/g, "")
    .replace(" md-streaming", "");

test("a message streamed in pieces is drawn as the whole message", () => {
  const text = [
    "# Plan",
    "First step, with `code` and a [link](https://example.com).",
    "```ts\nconst a = 1;\n\nconst b = 2;\n```",
    "1. one\n\n2. two\n\n   still two",
    "| a | b |\n| - | - |\n| 1 | 2 |",
    "> quoted",
    "Last line",
  ].join("\n\n");
  expect(drawn(text, true)).toBe(drawn(text, false));
});

test("only a declared document becomes a card; HTML and malformed declarations stay code", () => {
  const declaration = '{"title":"Feature overview","path":".chauffeur/artifacts/feature/index.html"}';
  expect(drawn(`\`\`\`deliverable\n${declaration}\n\`\`\``, false)).toContain('data-testid="deliverable-card"');
  for (const text of [`\`\`\`json\n${declaration}\n\`\`\``, "```html\n<h1>Report</h1>\n```", "```deliverable\n{\"title\":\n```", "`deliverable`"]) {
    expect(drawn(text, false)).not.toContain('data-testid="deliverable-card"');
  }
});

test("a local image is loaded from where the workspace's files are served, a remote one from its own address", () => {
  const html = renderToStaticMarkup(
    <ImageSourceContext.Provider value={(src) => `http://daemon.test/${src}`}>
      <Markdown text="![Shot](shots/a%20b.png) ![Logo](https://example.com/logo.png)" />
    </ImageSourceContext.Provider>,
  );
  expect(html).toContain('src="http://daemon.test/shots/a b.png"');
  expect(html).toContain('src="https://example.com/logo.png"');
});

test("a local image that nothing serves is named, outside the text that comments quote", () => {
  const html = drawn("Before ![Shot](shots/a.png) after", false);
  expect(html).not.toContain("<img");
  expect(html).toContain('data-name="Shot"');
  expect(html.replace(/<[^>]*>/g, "")).toBe("Before  after");
});

test("only prose gets the wrapping style on the rendered fence", () => {
  for (const language of ["", "txt", "markdown"]) {
    expect(drawn(`\`\`\`${language}\nPlease review this draft.\n\`\`\``, false)).toContain('<pre class="md-prose">');
  }
  expect(drawn("```js\nrun()\n```", false)).not.toContain("md-prose");
  expect(drawn("```\nroot\n└── item\n```", false)).not.toContain("md-prose");
});
