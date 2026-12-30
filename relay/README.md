# Chauffeur relay and local mobile host

Opaque WebSocket forwarding with authenticated, bounded, one-use QR rooms and
renewable device registrations. The relay
has no agent API and no endpoint identity keys. See the [shared transport](../packages/remote/README.md)
for the pairing protocol and its current limits.

## Mobile dictation on GCP

`POST /v1/devices/{id}/voice-session` exchanges an approved phone's bearer
credential for a model-scoped Mistral realtime token. Both the registered phone
and its Mac must be connected. The endpoint receives no audio or transcript;
the phone streams directly to Mistral. It returns `503` when voice is not configured.
Issuance is limited per device, per account and globally, with a ten-second
provider timeout. What caps the bill is Mistral's own limit:
[where the wall is](#dictation-and-its-budget).

Keep the relay's own Mistral key in Secret Manager, `chauffeur-mistral-api-key`
unless `RELAY_VOICE_SECRET` names it. Two relays never share one: the scripts refuse
a secret another machine reads. The relay service account gets access to that secret
only. Do not put it in the app, EAS variables, repository, command arguments or
logs. Add its value through Secret Manager's **New version** UI, then use
`deploy/configure-voice.sh --existing-secret` with explicit `GCP_PROJECT`,
`GCP_REGION`, `GCP_ZONE` and `GCP_INSTANCE`. This configures access and metadata; it
does not restart anything.

To upgrade an existing relay, `deploy/rollout-voice.sh` packages the local
reviewed relay, uploads the private artifact, and swaps only the relay service
over IAP. It preserves the existing environment (including APNS), fetches the
Mistral key on the VM, verifies the archive checksum, checks local health, and
rolls back on failure. It also updates reboot metadata. Give it every name, each
checked against what the machine says of itself before anything changes, so that an
upgrade meant for one relay stops at another's: `GCP_PROJECT`, `GCP_ZONE`,
`GCP_INSTANCE`, `RELAY_ARTIFACTS_BUCKET`, `RELAY_DOMAIN` (the address or hostname it
serves), `RELAY_ADMIN_SECRET`, `RELAY_VOICE_SECRET` (empty without dictation) and
`EXPECTED_RELAY_SHA256`, from the current reviewed VM metadata. Do not run a fresh
provisioning script or rerun the full VM startup script for this change.

Mobile dictation additionally requires a new native mobile build and physical
iPhone/Android validation. A healthy relay alone does not validate microphone
permissions, PCM audio, or Mistral transcription end to end.

## Local verification

```sh
cd ../packages/remote
bun install --frozen-lockfile
cd ../../relay
bun install --frozen-lockfile
bun run typecheck
bun test
```

To run the proof manually, generate an operator token in your terminal and export
it in both local shells. Do not put it in a command argument, git or a shared log:

```sh
export RELAY_ADMIN_TOKEN=$(openssl rand -hex 32)
bun start
```

In a second shell with that same token, run `bun run pair`. It displays a one-use
QR. Scan it from the mobile Connection setup screen. The `--json` option prints
the same invitation for local paste testing; treat that output like the QR.
The default relay is `ws://127.0.0.1:41240`, intended only for loopback tests.
For an Android device attached by USB, `adb reverse tcp:41240 tcp:41240` can map
that loopback address to the Mac. A phone on Wi-Fi needs the HTTPS/WSS deployment.
There is deliberately no insecure LAN-URL fallback.

Wireless ADB is also supported: associate the Pixel using Android's Wireless
debugging pairing dialog, then use `adb reverse` on that Wi-Fi transport instead
of USB. `bun run test:phone` starts a disposable relay on 41240 and a Mac-only
pairing page on 41241. It prints the page's address with a key that opens it once,
and a new one each time the page is opened. It keeps all test credentials in memory
and prints no invitation to logs. Generate the QR only when the app is ready to
scan it. Also reverse Metro's port (41242 for this workspace). See the mobile
companion's instructions (Pixel over Wi-Fi) in its own repository.

## Durable local pairing

`bun run mobile:host` starts the local relay and pairing page with the private
daemon bridge, and prints the page's address as above. It requires the new daemon's `remote.*` methods. The daemon owns
all persisted Mac identity and device credentials; this process only reads them
over the private Unix socket. Scan one QR, compare the phone identity and approve
on the Mac. The encrypted reply supplies a reconnect profile to SecureStore.
The app then connects to the remembered device channel without another scan.

`remote.state` contains secrets and is host-only; the mobile RPC allowlist never
forwards it or any other `remote.*` method. Public device info on the page excludes
secrets. Revoke access removes the grant in the daemon, closes the session and
deletes the relay registration. A check before every mobile RPC prevents revoked
devices from issuing further commands, even before the one-second host refresh.

Workspace transfers are also forwarded, the one workspace mutation: their status, the
declared machines' names, and start or cancel between this Mac and a machine named in its
Settings › Connections. Sockets and a named controller, which the daemon accepts on this
Unix endpoint from the CLI, are refused here; a workspace subscription only passes the
workspace's `transfer` events ([transfer](../docs/cloud-workspace-transfer.md#on-the-phone)).

A moved workspace's declared previews are listed (`previews.list`, the workspace only) and
opened through tunnels of the session: each is one connection the phone's web view opened,
passed to the daemon's `/preview/{workspace}/{offset}` on this Unix endpoint once the device
is checked, which refuses a port not declared as a preview on the machine it runs on
([previews on the phone](../docs/workspace-relay.md#previews-on-the-phone)).

Device registrations are in-memory relay metadata (id and role tokens), leased
for 24 hours and renewed every ten minutes. They contain no peer private keys,
reconnect secret or conversation data. The host re-registers after a relay restart;
both endpoints perform a fresh, mutually pinned Noise handshake on reconnect.
An invalid peer or replay cannot inherit authorization from an earlier session.

The manual development host remains a separate process and must be running.
Packaged desktop builds supervise their own host after activation in Settings >
Mobile; the manual commands below do not install a login service. GCP deployment still packages only `src/main.ts`
and the opaque server, never the private daemon bridge or its state. The local tests use ADB Wi-Fi forwarding. Cloud deployment is validated separately
below; a saved local phone profile does not automatically switch relay.

Tests include a simulated phone lifecycle with real WebSockets/Noise:

```sh
bun test
CHAUFFEUR_TEST_DAEMON="$PWD/../target/debug/chauffeurd" bun test test/daemon.integration.test.ts
```

The real-daemon test creates an isolated state directory with Linear disabled;
it checks identity/device persistence across restart and revocation without
starting an agent. `--diagnose` on the local host logs frame lengths/directions and
closure codes only; no payload, URL credential or key is logged.

## GCP deployment preparation

`deploy/gcp.sh` provisions a single `e2-small` Debian VM in one zone (`<zone>`), a
10 GiB balanced boot disk, static IPv4, private artifact bucket and a Secret
Manager operator token with user-managed replication restricted to that zone's region. A dedicated service account can read only that secret
and the artifact bucket. The public firewall permits HTTP/HTTPS; SSH is reachable
only through IAP. The relay listens on loopback behind Caddy's automatic TLS.

The relay runs in a read-only, unprivileged Bun container with resource limits.
No conversation data or private device keys are uploaded in its source archive.
The artifact checksum is verified before startup. Service logs contain startup
messages only; Caddy access logging is not enabled.

Prerequisites: a GCP project of yours with billing enabled, and suitable IAM access. The
script reads it from `GCP_PROJECT` and `GCP_REGION` (`GCP_ZONE` defaults to `<region>-a`;
`GCP_INSTANCE`, the machine's name and its address's and account's, to `chauffeur-relay`;
`GCP_MACHINE_TYPE` to `e2-small`; `RELAY_ARTIFACTS_BUCKET` and `RELAY_ADMIN_SECRET` to
`<project>-relay-artifacts` and `<instance>-admin`). Deploy directly on the reserved public
IPv4, without DNS:

```sh
GCP_PROJECT=<project> GCP_REGION=<region> bash deploy/gcp.sh --ip
```

IP mode uses Certbot 5.4.0 and Let's Encrypt's six-day `shortlived` certificates.
Caddy serves HTTP-01 challenges on port 80. An hourly systemd timer checks for
renewal; its deploy hook installs restricted certificate copies and reloads
Caddy. Port 443 uses a publicly trusted certificate for the IP. Verify the timer
and a renewal dry run on the VM. Keep the static IP reserved.

Alternatively, with a DNS hostname you control:

```sh
bash deploy/gcp.sh relay.your-domain.example
```

This is an explicit, billable deployment command. It is not invoked by builds or
tests. Expect roughly $20–30/month for a lightly used single VM, disk, IPv4 and
traffic, varying with region/pricing. Set billing alerts in GCP; they are not a
spending cap. The script outputs the endpoint (and DNS record in hostname mode), then check `/health`
over HTTPS. A repeated invocation stops at the existing VM and changes nothing.

The script's shell syntax is checked locally; actual GCP provisioning/startup and
certificate issuance must be verified after deployment. Connection tests never
provision cloud resources.

For a remote connection proof, retrieve the operator credential only in your own
terminal, set `RELAY_ORIGIN=wss://your-relay-hostname`, then run `bun run pair`.
This command remains a disposable proof. Agent access uses the private Mac host
and daemon approval described above. Only QR rooms expire after five minutes.

This is a single-instance prototype: a relay restart ends open connections. QR
rooms must be generated again; approved device profiles reconnect after the host
re-registers. Agents keep running in the daemon while the relay is unavailable.

To stop ongoing VM charges, delete the relay VM in `<zone>` and its static
address in `<region>`. The private bucket and secret
remain separately billable until removed. No cleanup command is run automatically.

The durable Mac host accepts `RELAY_ORIGIN=wss://<IP-or-hostname>` and
`RELAY_ADMIN_TOKEN` in its environment. With these set, `bun run mobile:host`
connects to the cloud relay instead of starting one on port 41240. The pairing
page stays private on `127.0.0.1:41241`. Existing local profiles keep their relay;
pair once with the new QR to save the cloud endpoint. Keep the operator token
out of command arguments, git and logs. No Mac bridge or daemon state is uploaded.

## Operations and logs

Deployment uses one zone (`<zone>`), a private artifact bucket and an operator-token
secret replicated only in that zone's region (`<region>`). IAM and the VPC
are global control-plane resources. Agent state never leaves the Mac.

Logs stay in the VM's persistent systemd journal, bounded to 100 MiB and seven
days. Docker's duplicate JSON-file logging is disabled. There is no Cloud Logging
agent or HTTP access log. Relay lifecycle events are structured JSON: local trace
UUID, host/phone role, closure code, duration, aggregate forwarded byte count and
fixed failure reasons. Traces are random per connection and cannot be used for
relay authentication. There is one health summary per minute and a 200-events per
minute cap, with a suppression count. Never add request URLs/headers, room/device
IDs, peer keys, tokens, QR codes, messages or ciphertext to production logs.

Connect through IAP (no public SSH):

```sh
gcloud compute ssh <relay-vm> --project=<project> \
  --zone=<zone> --tunnel-through-iap
sudo journalctl -u chauffeur-relay -u caddy --since '30 minutes ago'
sudo journalctl -u chauffeur-relay-certificate --since '7 days ago'
systemctl status chauffeur-relay caddy chauffeur-relay-certificate.timer
systemctl list-timers chauffeur-relay-certificate.timer
sudo /opt/certbot/bin/certbot renew --dry-run
```

The relay cannot diagnose the contents of an E2E handshake or an agent RPC.
Correlate its connection times/codes with the Mac host and mobile errors. A cloud
probe uses temporary identities and synthetic data only:

```sh
# Supply RELAY_ORIGIN and RELAY_ADMIN_TOKEN privately in the environment.
bun deploy/smoke.ts
```

Freeze a rollout's deploy scripts and the two relay sources in a scratch folder
before executing it. Never edit a shell script while that invocation is running.
`gcp.sh` never rolls out later source changes to an existing machine.

An IP-mode deployment was verified on 2026-10-18: `https://<ip>/health` returned
`ok` with normal certificate validation. A synthetic cloud probe passed pinned Noise pairing
and encrypted delivery; the certificate renewal dry run succeeded. IAP SSH and
structured service journals were checked on the live VM. Caddy's IP mode sets
`default_sni` to the public IP so non-SNI clients receive the correct certificate
behind Compute Engine NAT. This is included in startup metadata for reboot.
No cloud agents or workspace migration is enabled by the relay.

Device sessions expire a peer after 20 seconds without incoming application
traffic, even if its counterpart continues sending data. This releases a phone
slot left half-open by Wi-Fi/cellular handover instead of waiting minutes for TCP
to time out. Current clients ping every five seconds with one five-second pong
deadline. The pinned Noise handshake and saved trust are required on every retry;
no user command is automatically replayed. A regression test models a silent
mobile socket while its counterpart stays active.

## Integrated desktop host

The packaged app includes `chauffeur-mobile-host`, built with `bun run build:host`.
Enable it in Settings › Connections with the WSS relay origin and its operator
credential. Chauffeur's daemon stores that credential in the Mac Keychain (the
isolated daemon's secrets folder during tests), passes it to its child on stdin,
and supervises the bridge. No Bun or Google Cloud CLI is required on the installed
machine. Closing the Mac window leaves remote access available; disabling stops
it without revoking devices. The relay configuration must be set once; an old
workspace launchd helper must be stopped before enabling the integrated host,
because both would claim the same pairing-page port and device slots.

The local health endpoint, and the one that gives the daemon a key to the pairing
page, are authenticated with a fresh per-launch control token, which the daemon shows
only once the host says that it holds its port. The page opens once with that key,
which the app asks the daemon for, and every other route needs what the page was given
then ([decision](../docs/adr/pairing-page-opens-from-the-app.md)).
Status RPCs expose only configuration/readiness/counts, never credentials. No
private host configuration methods are allowed through the mobile bridge.

### Invitation-only access on a hosted relay

Roll out this relay version before distributing a Mac build with
`[mobile] google_access = true`. The Google client ID must match the desktop
app's `[office] google_client_id`. On the GCP relay VM, edit the root-owned
`/etc/chauffeur-relay.env` with `sudoedit` and keep its mode at `0600`:

```dotenv
MOBILE_GOOGLE_CLIENT_ID=<desktop OAuth client ID>
MOBILE_GOOGLE_WORKSPACE=your-company.example
MOBILE_INVITED_EMAILS=friend@gmail.com,another@other-workspace.example
```

Use exact Google Workspace or Gmail addresses and separate them with commas.
Leave `MOBILE_INVITED_EMAILS` empty to admit only the configured Workspace.
Restart with `sudo systemctl restart chauffeur-relay` and check that
`https://<relay>/health` returns `ok`. The restart disconnects all active
mobile sessions. Authorized Macs re-register their remembered devices
automatically. A removed address can no longer register devices or generate
pairing codes. UI sign-in and approval on the Mac remain required to pair a new
phone. Existing operator clients can continue using the relay during rollout.
After the Macs have upgraded, set `MOBILE_REQUIRE_GOOGLE=true` and restart the
relay to require a Google grant for new pairing and device renewals. This stops
older builds from registering with the shared operator credential. For the
cloud smoke test in this mode, supply an authorized desktop Google ID token
in `RELAY_GOOGLE_ID_TOKEN`.

## A relay for everyone

`MOBILE_ACCESS=everyone` admits any Google account whose address Google has verified,
each with a share of the relay, instead of one Workspace and the addresses invited
([decision](../docs/adr/phone-for-everyone.md)). Give it a machine of its own: a flood
or a full relay there then touches no other. A Mac gets in by its user's Google account
only; `RELAY_ADMIN_TOKEN` still starts the relay, and only lists its accounts.

An account is known by Google's identifier (`sub`), in memory, until it has left and what
it used no longer counts. Its address is read to be checked, never kept nor logged.

### What one account may use

| | |
|---|---|
| Phones registered at once | 20 |
| Pairing codes waiting | 5 |
| Connections at once, silent ones included; a Mac keeps one per phone | 40, and 6 for one phone |
| Notifications | 30 a minute, 1,000 a day |
| Data between its phones and Macs, a message counting for 512 bytes at least | 512 MB an hour, 1 GB a day |
| Dictations | 6 a minute, 40 a day |

`src/accounts.ts` holds them. A refusal's whole body is its code, for the Mac to say:
`429` `too_many_devices`, `too_many_codes`, `too_many_connections`, `too_many_pushes`,
`too_much_data`, `voice_busy` or `voice_day`, with `Retry-After` when the end is known;
`503` `relay_full`, `voice_budget`, or `sign_in_unchecked` when Google could not be asked;
`account_not_admitted` and `account_blocked`. A refused WebSocket tells its Mac nothing, so
registering a phone answers for the connection that comes next.

### Settings

| Variable | For everyone | Otherwise | |
|---|---|---|---|
| `MOBILE_ACCESS` | `everyone` | unset | |
| `MOBILE_GOOGLE_CLIENT_ID` | required | with a Workspace | the Google client of the builds it serves |
| `RELAY_MAX_ROOMS` | 4000 | 100 | phones and codes, all accounts together |
| `RELAY_MAX_CONNECTIONS` | 4000 | 256 | |
| `RELAY_PUSHES_PER_MINUTE` | 600 | 120 | |
| `RELAY_VOICE_PER_DAY` | 500 | none | dictations, all accounts together |
| `RELAY_ACCOUNT_VOICE_PER_MINUTE`, `RELAY_ACCOUNT_VOICE_PER_DAY` | 6, 40 | none | one account's |
| `MISTRAL_SESSION_SECONDS` | unset | unset | see [the budget](#dictation-and-its-budget) |
| `MOBILE_BLOCKED_ACCOUNTS_FILE` | set by `startup.sh` | | see [blocking](#follow-it-and-block-an-account) |

A Google client of its own keeps a token given to this relay from opening another service
that trusts the same client.

### Its machine, its name, its cost

`bun test/load.ts` puts a crowd on it, then one account that takes all it can. Measured on
2026-12-28 on Debian 12 behind Caddy with TLS, every open phone calling its Mac once a second:

| | Connections | Relay | Caddy | With the greedy one |
|---|---|---|---|---|
| 500 accounts | 1,276 | 75 MB | 247 MB | 85 + 375 MB |
| Full, 1,700 accounts | 4,024 | 100 MB | 723 MB | 129 + 961 MB |

Nobody was cut off; the greedy account slowed the others (95% of answers under 0.6 s instead of
0.06 s with 500 accounts). Caddy is what costs, about 180 KB a connection. An `e2-small` (2 GB)
carries hundreds of accounts; take an `e2-medium` (4 GB) past some 500 phones open at once. In
Paris, about $14 or $28 a month, plus $6 for the address and the disk, and $0.12 for each GB
relayed.

Take a hostname, not `--ip`: a phone keeps its relay's address and pairs by it, so that
changing it later has every phone paired again. A hostname can move to another machine.

### Deploy it beside another relay

```sh
GCP_PROJECT=<project> GCP_REGION=<region> GCP_INSTANCE=<public-relay> \
  RELAY_VOICE_SECRET=<its-own-mistral-secret> RELAY_MEMORY=512m RELAY_CPUS=1.5 \
  MOBILE_ACCESS=everyone MOBILE_GOOGLE_CLIENT_ID=<client> \
  bash deploy/gcp.sh relay.your-domain.example
```

The limits above go the same way. Machine, address, account and secrets take the instance's
name; the network, the bucket and the push role are shared. A name still in the shell from
another relay is refused before anything is made (`test/deploy.test.ts`). For Android, the
project must be the phone app's Firebase project. For iPhone, put Apple's key in
`/etc/chauffeur-relay/`, readable by user 65532, which the relay sees as `/config/`:
`APNS_KEY_FILE=/config/<key>.p8` with the other `APNS_` variables in `/etc/chauffeur-relay.env`,
then restart it.

A machine that is the relay's alone also bounds strangers: 500 connections at once from one
address and 50 new ones a second, ten seconds to send a request, small kernel buffers for who
never reads. Check that they are there: `sudo nft list table inet chauffeur_relay`.

### Dictation and its budget

The relay counts sessions; it cannot count minutes. The phone stops at two minutes, but the token
it gets from Mistral opens as many sessions as it likes until it expires, after about 15 minutes:
a modified client can spend more than its share. **The wall is Mistral's spending limit.** Give
this relay's key a Mistral workspace of its own, then in the Admin Panel, Administration ›
Workspaces › that workspace › Limits, add one limit a day and one a month, and a quota so that
it cannot slow the organization's other uses. Once a limit is reached Mistral answers `402`, and
the relay `503` `voice_budget` until it starts again (at 00:00 UTC, the 1st for a month). The
relay's own day, `RELAY_VOICE_PER_DAY`, gives the same answer: keep it under what the daily limit
pays for (500 sessions of 30 seconds are about $1.50 at $0.006 a minute).

`MISTRAL_SESSION_SECONDS` asks for tokens that live less long (`ttl_seconds` in Mistral's API
reference, which says nothing of its bounds). Try it once with the real key before relying on it;
150 covers the longest dictation.

### Follow it, and block an account

Each minute, `relay_health` in the journal counts accounts, phones, codes and connections, what
was relayed, pushed and dictated since the last one, the day's dictations, and refusals by code.
No line names an account. To see which one uses what, on the machine:

```sh
sudo sh -c '. /etc/chauffeur-relay.env; curl -s -H "Authorization: Bearer $RELAY_ADMIN_TOKEN" http://127.0.0.1:8080/v1/accounts'
```

Add its `account` on a line of `/etc/chauffeur-relay/blocked`, with a `#` before any note. The
relay reads the file when it changes: the account is refused at its next renewal, and its phones
are out within twenty minutes.

### What stays possible

- Google accounts are free: a hundred of them fill the relay, and thirteen spend its day of
  dictation. One with a modified client can spend Mistral's daily limit alone.
- An account that saturates its share all month relays 60 GB, about $7. Set a billing alert.
- A flood from many addresses, with no account at all. The machine is small.
- Each iPhone notification opens a connection to Apple, which takes many a second for an attack:
  keep `RELAY_PUSHES_PER_MINUTE` as it is until they share one.

```sh
bun run build:host
CHAUFFEUR_TEST_DAEMON="$PWD/../target/debug/chauffeurd" \
CHAUFFEUR_TEST_MOBILE_HOST="$PWD/dist/chauffeur-mobile-host" bun test
```
