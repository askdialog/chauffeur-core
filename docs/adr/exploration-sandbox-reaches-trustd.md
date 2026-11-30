# A Claude exploration's sandbox reaches macOS's trustd, so that `gh` verifies GitHub's certificate

- **Date:** 2026-11-30
- **Status:** accepted

## Context

In a Claude exploration on macOS, every `gh` command failed with `tls: failed to verify certificate: x509: OSStatus -26276`, though the exploration's sandbox allows GitHub's domains ([exploration-reads-the-network](exploration-reads-the-network.md)). `gh` is a Go program, and on macOS Go verifies a certificate through the system's trust service, `com.apple.trustd`, which Claude Code's Seatbelt sandbox refuses; Go there ignores `SSL_CERT_FILE` and has no other way. `git` and `curl` verify certificates without trustd and worked. The session reviews that run in explorations reported it daily from early November 2026: they could read no pull request, review comment or CI log.

## Decision

A Claude exploration's sandbox turns on the Agent SDK's `enableWeakerNetworkIsolation`, which lets it reach trustd, so that `gh` verifies GitHub's certificate there; design chats, whose sandbox is built from an exploration's, share it (decided with Justin 2026-11-30).

The exposure is accepted as the SDK describes it: "macOS only: Allow access to com.apple.trustd.agent in the sandbox. Needed for Go-based CLI tools (gh, gcloud, terraform, etc.) to verify TLS certificates when using httpProxyPort with a MITM proxy and custom CA. **Reduces security** — opens a potential data exfiltration vector through the trustd service." Chauffeur uses no MITM proxy of its own, yet `gh` failed the same way without trustd (observed, not documented by the SDK). trustd may fetch the URLs a certificate names (revocation lists, OCSP responders, intermediate certificates) outside the GitHub-only domain list, so a command could send data to another host through it. Accepted because:

- an exploration's commands can already send data out: GitHub is reachable, with the user's credentials; trustd adds a side path to other hosts, not a first way out;
- without it the reviews that run in explorations cannot read GitHub at all, which is what the exploration's network is for;
- Codex explorations already let trustd through: the Seatbelt policy embedded in Codex 0.167 allows `com.apple.trustd.agent` and `com.apple.ocspd`, and `gh` verifies GitHub's certificate under it.

## Consequences

- `readOnlySandbox` (`sidecar/src/agents/claude/options.ts`) sets `enableWeakerNetworkIsolation: true`. Design chats build their sandbox from it and share the setting, and the exposure with it.
- The domain list is unchanged: a command's own connections still reach GitHub (and the GitLab's host on GitLab) only. trustd is the one way around it.
- The setting is macOS only: on Linux it changes nothing.
- `scripts/e2e-chat.sh` checks that a real exploration's agent reads GitHub with `gh`.
