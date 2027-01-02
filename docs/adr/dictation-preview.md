# Show the words while the user is dictating

- **Date:** 2027-01-01
- **Status:** accepted

## Context

[Local dictation](dictation-on-this-computer.md) loads the model once the user finishes.
Loading it for each preview takes about as long as the one second between requests.
The upstream WebSocket server listens on all IPv4 interfaces and needs network access.

## Decision

Show provisional words while the user speaks. Keep one model in a separate process
during dictation, using the C API of the same sherpa-onnx release. Ship the helper
and both libraries in desktop packages and sign all three on macOS. The model
and the existing final recognizer still come only on request.

## Consequences

- The helper reads PCM and writes text through pipes. It has no environment and
  runs under the same macOS restrictions, with read access to the three bundled
  files. It needs no library validation exception. A fresh stream per piece uses
  the same search, favoured words and length reward as final dictation.
- One preview runs at a time. Only the latest waiting preview matters. After
  600 ms of silence the prefix keeps 300 ms of margin. At 20 seconds the daemon
  chooses a quiet interior cut and recognizes the two parts independently.
  The wire accepts up to 30 seconds to accommodate late responses.
- Finishing uses the loaded model for the complete recording with the original
  batching. If unavailable, the downloaded executable takes over after the helper
  stops. A disconnected client and ten seconds without requests release it too.
  There is no separate cancellation call. Dismissing an unfinished dictation on
  a still open connection relies on that idle timeout.
- The model takes about 1.4 GB while speaking. An empty preview prepares it.
  Without the helper or libraries, a client can still dictate without previews.
