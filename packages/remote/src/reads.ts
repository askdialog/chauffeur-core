/** What the phone's screens read again and again. The host still checks access and asks the daemon each time. */
const reads = new Set([
  "workspace.list", "workspace.get", "workspace.wait", "chat.list", "board.get", "pr.status", "pr.describe",
  "routine.list", "inbox.later", "reviews.info", "models.list", "repos.cached", "previews.list",
  "design.canvas", "cloud.transfer.status", "cloud.transfer.machines",
]);

export function reusable(method: string, params: unknown) {
  return reads.has(method) && !(params && typeof params === "object" && "refresh" in params && params.refresh);
}

type Read = { tag: string; value: unknown };

export class RecentReads {
  private entries = new Map<string, Read>();

  get(key: string) {
    return this.entries.get(key);
  }

  keep(key: string, read: Read) {
    this.entries.delete(key);
    this.entries.set(key, read);
    if (this.entries.size > 12) this.entries.delete(this.entries.keys().next().value!);
  }
}
