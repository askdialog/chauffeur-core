# A routine's run goes on without an expired login, withdraws its request at its end, and tries once more later

- **Date:** 2026-12-13
- **Status:** proposed

## Context

Routines that run in the early morning stop whole when a login they need has expired (an AWS SSO session, a staging CLI, gcloud). The run asks for the login with `chauffeur session ensure`. Nobody is there at 7:30 to log in, so it waits 15 minutes and stops. It produces nothing, not even the steps that needed no login, and nothing runs again once the user is up: they log in and start the run again by hand. Chauffeur's weekly review saw this in a daily infrastructure routine (2026-11-22, 2026-12-06) and in QA runs. It proposed this change, prepared without the user as a draft pull request. Applying that pull request accepts this ADR.

## Decision

Proposed by Chauffeur's weekly review on 2026-12-13, to be accepted by applying its pull request. It amends "Routines check first" of [declared-sessions](declared-sessions.md):

- **The run starts without the login.** A session listed in a routine's `sessions` that does not hold no longer holds the run back. Its request to log in is asked in the run's chat, and the prompt is sent at once. The prompt says which logins did not hold: the agent does first the steps that need none, and waits with `chauffeur session ensure <name>` before a step that needs one.
- **One failed login stops only what needed it.** A run whose workspace declares sessions is told, at the end of its prompt, that when `ensure` fails it stops only the steps that need that login, does all the others, and says at the end which steps it skipped and why. `ensure` itself is unchanged, and so is its rule: the agent never works around the login.
- **The request is withdrawn when the run ends.** When a turn of a routine's run ends with a request to log in still open in its chat, and no background task of the turn still runs, the daemon closes the request as `cancelled`. Nobody waits for it any more, and the chat no longer waits for the user. Chats other than routine runs keep their requests open as before.
- **One more try, later in the morning.** When a run started by the schedule ends having missed a login (its request withdrawn, or left unanswered for 15 minutes, but not declined), the routine runs again two hours later, once. That run is a `retry`. It asks for the login again but is never retried itself. No retry is set when the schedule runs the routine before then, and a scheduled run replaces a retry still to come. Pausing or activating the routine clears it. Its time shows as the routine's next run, and it survives a restart of the daemon.

## Consequences

- `routines` gains a `retry_at` column. `RoutineTrigger` gains `retry` (the protocol, the CLI's `routine history` and the app's run history show it).
- `Sessions` keeps, per chat, the sessions whose requests were left unanswered until the chat's turn ends. A request records the chat it is asked in, and may be withdrawn: `ensure` then fails with "withdrawn when the turn that asked for it ended".
- A declined request never brings a retry: the user chose.
- The two-hour delay is fixed. A routine cannot change it yet.
- The routine's own prompt still applies. A prompt that says to stop the whole run when a login fails contradicts the line Chauffeur appends: such routines should drop that instruction.
