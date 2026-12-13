// Incremental snapshots: after an action, the agent gets what changed in the page's snapshot since
// the one it last saw, when that is shorter than the whole. The lines before and after the change
// are the agent's already, their refs still good; the changed run of lines comes whole, with its own.

/** The changed run of lines of `next` against `previous`, or undefined when the whole is as short. */
export function snapshotChange(previous: string, next: string): string | undefined {
  if (previous === next) return "(no change since the last snapshot)";
  const before = previous.split("\n");
  const after = next.split("\n");
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const changed = after.slice(start, after.length - end);
  const removed = before.length - start - end;
  const lines = [
    `(changes since the last snapshot: lines ${start + 1} to ${start + removed} of it are now the ${changed.length} line(s) below; the ${start} line(s) before and the ${end} after are unchanged)`,
    ...changed,
  ];
  const text = lines.join("\n");
  return text.length * 2 < next.length ? text : undefined;
}
