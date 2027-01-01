import { expect, test } from "bun:test";
import { PAGE_POLICY, page } from "../src/page";

test("a page says its words, loads nothing and is allowed its own style", () => {
  const done = page({ sign: "done", title: "Slack est connecté", text: "Retourne dans Chauffeur." });
  expect(done).toContain("<h1>Slack est connecté</h1>");
  expect(done).not.toContain("<a ");
  const open = page({ title: "Continuer", text: "Ouvre.", action: { href: "chauffeur://slack/x", label: "Ouvrir Chauffeur" }, note: "À jour." });
  expect(open).toContain(`<a href="chauffeur://slack/x">Ouvrir Chauffeur</a>`);
  expect(done).not.toContain("http-equiv");
  expect(page({ title: "Retour", text: "Continue.", next: "http://127.0.0.1:50123/?code=x" })).toContain(`<meta http-equiv="refresh" content="0;url=http://127.0.0.1:50123/?code=x">`);
  for (const html of [done, open]) expect(html).not.toMatch(/<script|<link|src=|@import|url\(http/);
  expect(PAGE_POLICY).toContain("style-src 'unsafe-inline'");
});
