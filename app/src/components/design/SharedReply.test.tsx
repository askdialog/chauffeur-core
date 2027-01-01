import { PassageComments } from "../PassageComments";
import { expect } from "bun:test";
import type { Thread } from "@/lib/comments";
import { domTest } from "@/test/dom";
import { ThreadView } from "./CommentsPanel";

domTest("a refused reply keeps its text until the service accepts it", import.meta.path, async ({ render, click, fill }) => {
  const author = { name: "Reader", email: "reader@example.org" };
  const thread: Thread = { comment: { id: "c", screen: "a.html", author, at: 1, text: "Question" }, replies: [], number: 1 };
  let accepted = false;
  await render(<ThreadView thread={thread} me={null} busy={false} onReply={async () => accepted} onResolve={() => {}} onEdit={() => {}} onDelete={() => {}} />);
  await click("[data-testid=comment-reply-open]");
  await fill("textarea", "My reply");
  await click("[data-testid=comment-submit]");
  expect(document.querySelector("textarea")?.value).toBe("My reply");
  accepted = true;
  await click("[data-testid=comment-submit]");
  expect(document.querySelector("textarea")).toBeNull();
});

domTest("a failed document reply stays editable", import.meta.path, async ({ render, click, fill }) => {
  const author = { name: "Reader", email: "reader@example.org" };
  const comment = { id: "c", screen: "note.md", author, at: 1, text: "Question" };
  const actions = {
    add: async () => {},
    reply: async () => { throw new Error("Not saved"); },
    edit: () => {}, remove: () => {}, resolve: () => {},
  };
  await render(<PassageComments text="Note" comments={[comment]} me={null} busy={false} panel onPanel={() => {}} actions={actions} canSend={false} />);
  await click("[data-testid=comment-reply-open]");
  await fill("textarea", "My reply");
  await click("[data-testid=comment-submit]");
  expect(document.querySelector("textarea")?.value).toBe("My reply");
});
