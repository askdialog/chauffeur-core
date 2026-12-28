import { describe, expect, test } from "bun:test";
import { Drafts } from "./drafts";

function memory() {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}

describe("composer drafts", () => {
  test("a chat's text is kept, and survives a restart once written", () => {
    const storage = memory();
    const drafts = new Drafts(storage);
    drafts.setText("chat-a", "half a thought");
    drafts.setText("chat-b", "other");
    expect(drafts.text("chat-a")).toBe("half a thought");
    drafts.flush();
    expect(new Drafts(storage).text("chat-a")).toBe("half a thought");
  });

  test("an emptied composer leaves no draft", () => {
    const storage = memory();
    const drafts = new Drafts(storage);
    drafts.setText("chat-a", "sent soon");
    drafts.setText("chat-a", "");
    drafts.flush();
    expect(storage.getItem("chauffeur.drafts")).toBe("{}");
  });

  test("a composer shown is told when its draft is written from elsewhere", () => {
    const drafts = new Drafts(null);
    const seen: string[] = [];
    const stop = drafts.subscribe("chat-a", (text) => seen.push(text));
    drafts.setText("chat-a", "from the canvas");
    drafts.setText("chat-a", "from the canvas");
    drafts.setText("chat-b", "another chat");
    stop();
    drafts.setText("chat-a", "after");
    expect(seen).toEqual(["from the canvas"]);
  });

  test("attachments are kept while the app runs", () => {
    const drafts = new Drafts(null);
    const file = { id: "1", name: "logs.zip", mediaType: "application/zip", data: "UEs=", previewUrl: null, size: 2 };
    drafts.setFiles("chat-a", [file]);
    expect(drafts.files("chat-a")).toEqual([file]);
    drafts.setFiles("chat-a", []);
    expect(drafts.files("chat-a")).toEqual([]);
  });

  test("a message that was not sent comes back before what was written since, composer shown or not", () => {
    const drafts = new Drafts(null);
    const file = { id: "1", name: "logs.zip", mediaType: "application/zip", data: "UEs=", previewUrl: null, size: 2 };
    drafts.putBack("chat-a", "fix it", [file]);
    expect([drafts.text("chat-a"), drafts.files("chat-a")]).toEqual(["fix it", [file]]);
    drafts.setText("chat-b", "and the header");
    drafts.putBack("chat-b", "fix it", []);
    expect(drafts.text("chat-b")).toBe("fix it\nand the header");
  });

  test("a message whose answer was lost is the same one until the user changes it", () => {
    const file = { id: "1", name: "logs.zip", mediaType: "application/zip", data: "UEs=", previewUrl: null, size: 2 };
    const send = { id: "a", mode: "steer" as const };
    const back = (since = "") => {
      const drafts = new Drafts(null);
      drafts.setText("chat", since);
      drafts.putBack("chat", "yes", [file], send);
      return drafts;
    };
    const untouched = back();
    // As its composer writes it back.
    untouched.setText("chat", "yes");
    untouched.setFiles("chat", [file]);
    expect(untouched.unanswered("chat")).toEqual(send);
    // Typed again, the same word is another message.
    const again = back();
    again.setText("chat", "");
    again.setText("chat", "yes");
    expect(again.unanswered("chat")).toBeUndefined();
    const bare = back();
    bare.setFiles("chat", []);
    expect(bare.unanswered("chat")).toBeUndefined();
    expect(back("and more").unanswered("chat")).toBeUndefined();
    const refused = new Drafts(null);
    refused.putBack("chat", "yes", []);
    expect(refused.unanswered("chat")).toBeUndefined();
  });

  test("after a restart only the unchanged draft retries the unanswered send", () => {
    const storage = memory();
    const drafts = new Drafts(storage);
    const send = { id: "a", mode: "steer" as const };
    drafts.putBack("chat", "yes", [], send);
    drafts.flush();

    const reopened = new Drafts(storage);
    expect(reopened.text("chat")).toBe("yes");
    expect(reopened.unanswered("chat")).toEqual(send);
    reopened.setText("chat", "yes please");
    expect(reopened.unanswered("chat")).toBeUndefined();
    reopened.flush();
    expect(new Drafts(storage).unanswered("chat")).toBeUndefined();
  });

  test("a broken store starts empty", () => {
    const storage = memory();
    storage.setItem("chauffeur.drafts", "not json");
    expect(new Drafts(storage).text("x")).toBe("");
  });
});
