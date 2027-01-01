# Mobile companion

The phone follows and drives a Mac's agents: workspace and chat lists, history and live events, sending and steering, interrupting, answering permissions and questions, transfers, and creating a workspace. The Expo iOS and Android app is maintained in its own repository; the opaque relay and the Mac's host are in [`relay/`](../relay/README.md).

Decisions: [ADR 0023](adr/0023-mobile-companion.md) (companion, relay, pairing, host, push; 2026-10-18) and [ADR 0028](adr/0028-mobile-store-preparation.md) (store preparation; 2026-10-20). Their full text is in `SPEC.md`, Mobile follow-up.

## Source ownership

The phone app has its own repository, CI, EAS builds and store releases. It uses a
verified SDK snapshot pinned to a Core commit for protocol types, the shared
transport/client lifecycle and pure conversation helpers. Neither a sibling Core
checkout nor cross-repository CI credentials are needed to build it.
The daemon, Mac host, relay and their integration tests remain here. Existing
Expo project, application identifiers, version and pairing behavior are retained.
See [the decision](adr/separate-mobile-repository.md).

## How it connects

```
phone (Expo app) ── Noise XX over WSS ── relay (opaque) ── Mac mobile host ── Unix socket ── chauffeurd
```

- The relay forwards ciphertext only: it cannot read commands, conversations or attachments. It runs where its operator deploys it (`relay/deploy/gcp.sh` provisions one on GCP, on a reserved public IPv4 with a public IP certificate or on a hostname). It admits its operator's own people, or everyone with a Google account, each with a share of it ([decision](adr/phone-for-everyone.md), [how to run one](../relay/README.md#a-relay-for-everyone)). The public desktop [build](releases.md#phone-access) offers a free relay through `[mobile] relay` and `google_access`. Sign in with Google in Settings › Connections › Phone, or choose Use your own relay and enter its address and operator credential. Without build defaults only the latter is offered. Access starts off.
- Pairing is a five-minute QR shown in a native window of the Mac app, approved on the Mac. The page of that window opens from the app only, with a one-time key ([decision](adr/pairing-page-opens-from-the-app.md)), and the Mac says when a phone was added. The window also gives what the QR says as text, for a phone that cannot scan it: the same code, copied there and pasted in the phone app, gone once used or expired. Settings › Connections › Phone leads to the phone app (`https://chauffeur.askdialog.com/phone`) until a phone is connected. Approved devices (16 at most) reconnect with a fresh, mutually pinned Noise handshake; the Mac revokes them from its pairing page.
- The daemon supervises the bundled `chauffeur-mobile-host` once mobile access is on (Settings › Connections). The host forwards an allowlist of RPCs over the daemon's private Unix socket: no terminals, arbitrary filesystem access or settings, no workspace mutation but creating one and merging a pull request that is ready ([decision](adr/mobile-inbox-and-merging.md)), and the phone never receives the daemon's token.
- Push (FCM on Android, APNs on iOS) is opt-in per category and carries no conversation content; workspace names only if the user allows it. It carries the identifiers of its conversation and workspace, so that a tap opens them ([decision](adr/phone-notifications-open-their-conversation.md)), and the tag the phone gave this Mac, so that it opens them on the right one ([several Macs](#several-macs)).

### Staying connected

What each end does so that a phone finds its Mac within a second, whatever happened to either of them:

- **The Mac is always at the relay.** Its host waits there for as long as it takes, pings every five seconds, and comes back at once when a session ends or the connection is lost. Only a relay that cannot be reached, or refuses, spaces the attempts out (five seconds at most, fifteen when it refuses), and one that stops gets its Macs back spread over two seconds. A Mac that slept leaves its old connection as it wakes.
- **The newest connection of an end takes its place.** A phone that changed network, or gave an attempt up, no longer waits for the relay to notice: the connection before is closed, and the other end starts again with the new one. Two that would keep throwing each other out (twenty times in a minute) stop there.
- **A phone waits at the relay for a Mac that is away**, in one attempt, and is joined to it the moment it comes back. It tries again at once after a session that held, then further apart as attempts fail (three seconds at most).
- **A phone knows what is missing**: the Mac when the relay answers without it, or the relay itself (`ConnectionState.missing`).
- **An end that stops talking is dropped after ten seconds**, while waiting as well once it has shown that it pings. Older hosts and phones, which say nothing while they wait, are left to the thirty-second idle limit.

React Native on Android opens a WebSocket that was closed while it connected. `joinRelay` closes it again, before it says who it is.

The relay's log says how long each end had waited (`joined`) and what was replaced (`taken_over`); the daemon's says how long the phone wanted its Mac and in how many attempts (`phone connected`), and why a session ended.

## Delivery notes

Moved from `docs/PLAN.md` on 2026-10-29.

Mobile follow-up (agreed with Justin, 2026-10-18): Android first, in `mobile/`,
using Expo, TypeScript, Expo Router, Zustand and EAS Build's free plan initially.
The scaffold has Android development APK, standalone preview APK and production
AAB profiles. The connection proof adds an opaque Bun relay, Noise transport,
expiring QR invitations, mobile scan/paste and an encrypted check with a temporary
Mac endpoint. Real WebSocket tests cover tampering, replay and authentication.
The encrypted connection proof ran on a Pixel phone. A session-only local
host now bridges an explicitly approved phone to an allowlist of existing daemon
RPCs over its private Unix socket. Mobile adds workspace/chat lists, history,
live events, send/steer, interrupt, permissions and questions, sharing the desktop's
pure conversation reducer. The next slice adds daemon-owned durable trust via
`remote.state/devices/approve/check/revoke`, renewable relay device registrations,
mutually pinned Noise reconnect, SecureStore profiles, foreground/network retry,
incremental history replay and revocation. QR bootstrap alone expires after five
minutes; remembered device sessions do not. The host reads `remote.state` again when
the daemon says trust changed (the `remote_trust_changed` registry event, sent on an
approval, a revocation or a push change, carrying no more than the name of a phone just
approved, for the app to say it), when its daemon connection
drops (retrying within a few seconds), and once a minute as a safety net; it derives
the host identity only when the seed changes. Push implementation and store preparation are described below. GCP provisioning
scripts support an IP-only deployment, public IP TLS with
automated renewal, bounded local logs and an explicit cloud E2E probe. A deployment
was verified (TLS, synthetic Noise exchange, renewal dry run and service journals).
VM execution and workspace transfer came later.

Mac mobile integration: daemon supervision and secret-store configuration, compiled
bridge bundled by packaging/install scripts, desktop readiness and pairing entry.
Verification uses an isolated daemon and synthetic relay, never real device grants.

Mobile store preparation (2026-10-20): About/privacy/support entry points, isolated
public sample demo, iOS APNs delivery with backward-compatible provider metadata,
iOS export/build/submit commands, and store-preparation drafts/checklist. Pending:
the publisher's legal/contact details and published URLs, store accounts/signing, relay-only
Apple key provisioning, physical iPhone/release-build validation and live review
access. No production relay deployment or store submission is performed by this
preparation.

## Since then

The phone also follows, starts and brings back transfers ([on the phone](cloud-workspace-transfer.md#on-the-phone)) and opens a moved workspace's private web previews ([previews on the phone](workspace-relay.md#previews-on-the-phone)); a batch transfer from the phone is later work. What the app does today is documented in its own repository.

## Recent history and confirmed sends

A moved workspace stays actionable through the paired computer's daemon, which routes chat operations to its current execution host. The phone rereads the workspace location and scopes cached conversation cursors to that host; it disables actions during ownership handoff. The paired computer must remain reachable. Direct phone-to-worker pairing is not part of this path.

The phone [opens the newest page](adr/mobile-conversation-tail.md) with `tail: true`, then subscribes from its last sequence number. It reads earlier pages with an exclusive `before_seq` and replays retained events in order. `chat.list` supplies activity and the running task count. A zero-timeout `workspace.wait` supplies earlier open requests. The daemon checks the queue before changing providers. On reconnect a short page after the last known event extends the in-memory view. A full page replaces it. Older hosts retain the forward-pagination fallback.

A host that acknowledges `light: true` on history also accepts it on subscriptions. A shortened tool event retains its sequence number and images. The user's answers to a question and a proposed run command are never shortened: the conversation reads them. Expanding it reads just that event without `light`. The host tags large read results with a digest. A matching request tag lets it confirm an unchanged result after checking access and reading again. The phone retains up to twelve such results per Mac in memory. Writes always travel in full.

A phone that says it inflates (`inflates` in its first message) is sent every message over one kilobyte deflated, before encryption: a page of history goes from half a megabyte to about twenty kilobytes with its light events. A Mac inflates nothing a phone sends.

Hidden screens stop their polling and chat subscriptions; foreground/focus resumes with a fresh read.

The phone calls `chat.send_confirmed` with a UUID retained alongside its in-memory draft. The daemon durably claims the identifier before executing, stores acceptance and carries the receipts with the workspace package. Retries confirm accepted sends without executing again. A crash or failure whose handoff cannot be confirmed leaves an uncertain receipt: the chat confirms it when it shows the message, whose id is that UUID; otherwise it is refused rather than replayed. The desktop app names its messages the same way. Reusing an identifier with different contents is refused. A message whose agent could not start is accepted: its chat keeps it and says so (`ChatInfo.undelivered`), and it goes with the next one, or on `chat.retry`, which the phone may call. Older mobile hosts reject the method; the phone explains the required update and never falls back to a non-idempotent send. No conversation or draft is persisted on the phone.

## Models and workspace organization

The companion presents main workspaces in the Mac's pinned and section order.
Descendant activity contributes to the parent's status; searching for a child
shows its parent. An unavailable parent is named on a recovery entry so an active
child remains reachable; cycles also keep a reachable entry point.
Opening a workspace goes to its [main chat](adr/mobile-main-chat.md), the first open tab
in desktop order other than designs and delegated chats, or to the workspace
page if none qualifies. Children and their conversations
retain parent context. Section folding is local to the phone. See
[focused mobile navigation](adr/mobile-focused-navigation.md).

An approved phone may call `models.list` with the workspace id and `chat.configure`
with `chat`, `model`, `effort`, `fast`, `ultracode`, `agent` and `confirm_agent` only. The bridge
rejects permission settings and unrelated fields. Catalogs and changes route to
the workspace's execution host. The daemon enforces provider-switch confirmation
and its existing restrictions. Older mobile hosts refuse these methods; the app
shows an update message rather than retrying a write through another endpoint.
See [the decision](adr/mobile-models-and-workspace-hierarchy.md).

An approved phone also creates a workspace: `workspace.create` with `background`, at least one
repo cloned on the Mac (the host checks `repos.cached` before the call), optional `tickets`, a
first message (`prompt`, `images` or both), `agent`, `model`, `effort`, `fast`, `ultracode`, `name` and `branch`, nothing else.
`repos.cached` reaches it without refresh and with `clone_path` removed; `linear.search` with
`query`, `mine` and `limit` only. A one-workspace subscription forwards the workspace's
`state_changed`, `progress`, `warning`, `worktree_added` and `transfer` events and its setup
scripts' `process_*` events, never terminal, run or archive output. See
[the decision](adr/mobile-workspace-creation.md).

### Files and photos

Use `attachment.upload` with a fresh UUID (`upload`), total byte count (`size`), byte
`offset` and base64 `data` (up to 384 KiB before encoding). Start at zero and use
`received` as the next offset, including after a retry. The Mac clears uploads on
restart or after an hour without a new piece. Once complete, pass up to 20 files
of at most 20 MiB each as `images` in `chat.send_confirmed` or `workspace.create`.
Each has `upload` and optionally `name` and `media_type`, never `path` or `data`.
Use empty text for a files-only message. Plain `chat.send` takes text only.
A remote workspace still needs the whole encoded call to fit in 64 MiB.

For an image sent by a user or captured by a tool, call `attachment.read` with
`workspace`, `file` from the attachment and byte `offset`. Decode `base64` (up to
256 KiB per reply) until `total` bytes have arrived. The bytes determine `mime`.
This works with archived notes and remote workspaces. See
[Files from the phone](adr/files-from-the-phone.md).

For an image that an answer shows (`![](shot.png)`), call `chat.image` with `chat`, the
answer's `message` id, `path` as its Markdown gives it, percent-decoded, and byte `offset`.
The path is absolute or under the workspace's folder; the Mac reads only an image that this
answer shows. The reply adds `version` to that of `attachment.read`: null in the first call,
it goes with the next ones, which are refused once the file changed.

## Several Macs

The phone keeps several paired Macs and has a session with one at a time ([decision](adr/several-macs-on-the-phone.md)). Each Mac knows only its own phones, and nothing of the phone's other Macs.

- `push.configure` takes `mac`, `{ tag, name? }`: 16 characters of base64url drawn by the phone for this Mac, and the name its user gave it, sent once the phone has two Macs or more and only while workspace names may show. The daemon keeps it with the registration, and drops it when the phone registers without it or turns its notifications off.
- The host adds them to each push (`mac`, and `mac_name` while workspace names may show); the relay takes only that format. The tag is in the notification's data and in its thread (`chauffeur-<tag>.<conversation>`), since Android tells the app only the thread of a notification still shown.
- `mac.name`, which the host answers itself, gives the computer's name as macOS shows it.

A daemon, a host or a relay from before this drops the tag in silence: redeploy the relay for it to pass.

## Dictation

The mobile composer uses Voxtral realtime transcription with a temporary token from the GCP relay. Audio goes directly from the phone to Mistral, never through the Mac or relay. The dedicated API key remains server-side in Secret Manager. The phone must be remembered and connected to its host; the new HTTP endpoint authenticates its device credential separately from the encrypted command bridge. No new daemon method or SDK snapshot is required. See [the decision](adr/mobile-voxtral-dictation.md) and `relay/deploy/configure-voice.sh` for deployment preparation.

## Private Canvas

Design chats offer Open Canvas and screen links. The bridge allows `design.canvas`
and `design.resource` only, sanitizing Mac preview URLs to availability markers.
Resource reads are descriptor-scoped to a local design folder, at most 16 MiB per
file and 256 KiB per response, with stable-file versions across chunks. The phone's
per-view capability URL exists only on its loopback while focused, foreground and
authorized; HTML has no native message bridge, credentials or persistent asset cache.
Moved designs require opening on the Mac for now. See [the decision](adr/mobile-private-canvas.md).

## Weekly review

The phone lists the weekly review's subjects and decides them (decided with Justin 2026-12-02,
see [reviews-subjects-and-decisions](adr/reviews-subjects-and-decisions.md)). The bridge forwards
`reviews.info` with no params, `reviews.decide` with `subject_ids`, `action`, `note` and
`idempotency_key` only, `reviews.undo` and `reviews.prepare_fix`; refreshing the review and
experiments' follow-up stay the Mac's. The daemon takes a call for the phone's (`Access::Phone`)
when it comes from the mobile host it supervises, by process, or from a phone session's own
connection, which says so (`/ws?client=phone`, so a host started by hand too), and refuses there
to apply a permission subject: "Allow this on your Mac". Its Reviews answers carry the subjects
and what moved only; one still over the session's message limit is refused with a short error,
by the daemon and again by the host, rather than closing the session.
The Sunday review sends one push, `review`, a fixed sentence ("Your weekly review is ready.")
and no subject; the notification's data names its kind so that a tap opens the list. Like the
ends of turns, it is sent live only: a host not running at that moment, or a relay refusing it, does
not send it later, but for a relay asked twice within a second, which the host asks again. A relay
deployed before this change refuses the new kind (400): redeploy it for the push.

## Quiet phones

Send `preferences.while_at_mac: false` by default with `push.configure`. True
means always notify. Omitting the field preserves the behaviour of older apps.
Linux and an unreadable presence also keep notifications on. Only the Mac host
asks for presence, and only while a phone with this setting has something to hear.

The phone stays quiet while its owner has used the awake, unlocked Mac in the past
two minutes. On lock, idle or sleep, the host checks the Inbox for questions,
approvals (including MCP confirmations on every phone), logins, blocked runs,
automations that could not start and due reminders. It skips answered and postponed
items and past ends of turns. Opening the app briefly at the Mac leaves requests
pending. The host checks the current grant and preferences before sending.

Each phone gets one alert for all requests open in a conversation at departure.
While away, requests in the same conversation within ten seconds share that alert
if an earlier request is still open; one that still waits once the earlier ones are
answered then rings in its turn. A new question after an answer rings again.
Older apps without the switch keep the ten-second limit per conversation and
notification kind, including reminders.

New activity can bring a postponed question back before its due time. The host
checks again within 15 seconds of that activity, and before sleep. A reminder covers a question once
sent to that phone. Opening the conversation can clear the reminder while the
question still waits.

The daemon gives the host up to five seconds before sleep. On wake the host checks
presence again. Outstanding deliveries survive a restart and retry with increasing
delays up to ten minutes when the relay is unavailable. See [Quiet phones](adr/the-phone-is-quiet-while-the-mac-is-used.md).

## Reminders

A setup that failed is run again from the phone's Inbox (`process.setup`, by the one that did: never a
command of the phone's), or marked as seen (`setup.seen`).

What the user put off in the Inbox, and what they asked to be reminded of, pushes at its moment by
the kind the item has, `completed` for a conversation where nothing waits, and only if it still
waits: the host works that out on the Mac, by the Inbox's own rules (`app/src/lib/comeBack.ts`; see
[The Inbox](adr/inbox.md#reminders-2026-12-27)). The daemon keeps which ones the phone is still to
be told of. A reminder that comes while no host runs, or that a relay cannot take,
is sent later. The relay uses the existing push kinds.

