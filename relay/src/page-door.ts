// Who the pairing page answers: the page opened last, with a key that opens it once. Every program
// of this Mac reaches a loopback port and writes the headers it likes, `Origin` included.
import { randomToken } from "@chauffeur/remote";
import { matches } from "./server";

const KEY_MS = 60_000;

export class PageDoor {
  private key: { value: string; expiresAt: number } | undefined;
  private page: string | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  /** The only key that opens the page from now on. */
  newKey(lastsMs = KEY_MS): string {
    this.key = { value: randomToken(), expiresAt: this.now() + lastsMs };
    return this.key.value;
  }

  /** What the page opened with `key` shows with each of its requests; nothing for a key used, late or wrong. */
  open(key: string | null): string | undefined {
    if (!key || !this.key || this.now() >= this.key.expiresAt || !matches(key, this.key.value)) return undefined;
    this.key = undefined;
    this.page = randomToken();
    return this.page;
  }

  admits(shown: string | null): boolean {
    return !!shown && !!this.page && matches(shown, this.page);
  }
}
