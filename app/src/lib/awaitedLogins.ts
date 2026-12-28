// The logins automations go without (docs/adr/a-run-says-what-it-did.md). Nothing of the app's here: the
// Inbox's own rules read them, on the phone and in its host too.

import type { RoutineInfo, RunLogin } from "@chauffeur/protocol";

/** A login automations go without, and those that wait for it: the user logs in once for them all. */
export type AwaitedLogin = { key: string; login: RunLogin; routines: RoutineInfo[] };

export function awaitedLogins(routines: RoutineInfo[]): AwaitedLogin[] {
  const awaited = new Map<string, AwaitedLogin>();
  for (const routine of routines) {
    for (const login of routine.last_run?.logins ?? []) {
      const key = `${login.name}:${login.label}`;
      const known = awaited.get(key);
      if (known) known.routines.push(routine);
      else awaited.set(key, { key, login, routines: [routine] });
    }
  }
  return [...awaited.values()];
}

/** "SEO report goes without it", "SEO report, Morning triage and 2 others go without it". */
export function goWithout(routines: RoutineInfo[]): string {
  const names = routines.map((routine) => routine.spec.name);
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} others`] : names;
  const all = shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0];
  return `${all} ${names.length > 1 ? "go" : "goes"} without it`;
}
