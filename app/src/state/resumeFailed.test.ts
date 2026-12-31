import { expect, setSystemTime, spyOn } from "bun:test";
import { domTest } from "@/test/dom";

domTest("the user's hand on the app asks for the turns the network cut, once a minute, never the time alone", import.meta.path, async () => {
  const { client, startApp, useApp } = await import("./app");
  spyOn(client, "start").mockImplementation(() => {});
  const asked: string[] = [];
  spyOn(client, "call").mockImplementation((async (method: string) => void asked.push(method)) as never);
  const at = Date.now();
  const resumes = () => asked.filter((method) => method === "chat.resume_failed").length;
  const signs = (...types: string[]) => types.forEach((type) => window.dispatchEvent(new Event(type)));
  startApp();
  useApp.setState({ connection: { status: "open", daemonVersion: "1.0.0" } });
  try {
    signs("pointermove");
    expect(resumes()).toBe(0);
    setSystemTime(at + 61_000);
    await Bun.sleep(5);
    expect(resumes()).toBe(0);
    signs("pointermove", "keydown", "wheel");
    expect(resumes()).toBe(1);
    setSystemTime(at + 90_000);
    signs("keydown");
    expect(resumes()).toBe(1);
    setSystemTime(at + 123_000);
    signs("keydown");
    expect(resumes()).toBe(2);
  } finally {
    setSystemTime();
  }
});
