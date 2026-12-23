import { expect, spyOn } from "bun:test";
import { act } from "react";
import { domTest } from "@/test/dom";

const file = import.meta.path;

domTest("a document of the Files tab loads its images from its own folder, and names one that does not load", file, async ({ render }) => {
  const { client } = await import("@/state/app");
  const url = spyOn(client, "httpUrl").mockImplementation((route) => `http://daemon.test${route}?token=test`);
  try {
    const { CommentedFile } = await import("./FileComments");
    const state = { comments: [], me: null, writer: null, error: null, reload: async () => {} };
    await render(<CommentedFile workspaceId="ws" path=".chauffeur/report.md" text="![Shot](shots/a.png)" state={state} panel={false} onPanel={() => {}} />);
    const image = document.querySelector("img");
    expect(image?.getAttribute("src")).toBe("http://daemon.test/images/ws?token=test&path=.chauffeur%2Fshots%2Fa.png");
    await act(async () => { image?.dispatchEvent(new Event("error")); });
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector(".md-image-missing")?.getAttribute("data-name")).toBe("Shot");
  } finally {
    url.mockRestore();
  }
});
