#!/usr/bin/env bash
# End-to-end check of the CLI against a real daemon, in a throwaway CHAUFFEUR_HOME.
set -euo pipefail
cd "$(dirname "$0")/.."
DAEMON_PACKAGE=chauffeurd
DAEMON_BINARY=chauffeurd
if [[ -f distribution/build-env.sh ]]; then
  # shellcheck source=/dev/null
  source distribution/build-env.sh
fi
# shellcheck source=release-channel.sh
source scripts/release-channel.sh
UPDATE_DMG="$CHAUFFEUR_DMG_PREFIX-99.0.0.dmg"
cargo build -q -p "$DAEMON_PACKAGE" -p chauffeur-cli
BIN="$PWD/target/debug"
T=$(mktemp -d)
T=$(cd "$T" && pwd -P)
export CHAUFFEUR_HOME="$T/home" CHAUFFEUR_WORKSPACES_DIR="$T/workspaces" CHAUFFEUR_REPOS_DIR="$T/repos"
# Run from a Chauffeur workspace, the CLI would refuse to start this throwaway daemon.
unset CHAUFFEUR_WORKSPACE_ID
export CHAUFFEUR_PORT_OVERRIDE=0 CHAUFFEURD="$BIN/$DAEMON_BINARY"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
# The agents' own folders, whose global instructions Settings › Instructions changes.
export CLAUDE_CONFIG_DIR="$T/claude-config" CODEX_HOME="$T/codex-home"
mkdir -p "$CLAUDE_CONFIG_DIR" "$CODEX_HOME"
# The import from Claude Code copies sessions into the agents' Claude folder: they go with $T.
cleanup() {
  "$BIN/chauffeur" daemon stop >/dev/null 2>&1 || true
  scripts/forget-transcripts.sh "$T" >/dev/null || true
  rm -rf "$T"
}
trap cleanup EXIT

for name in alpha beta; do
  mkdir -p "$T/seed/$name"
  git -C "$T/seed/$name" init -q -b main
  echo "$name" > "$T/seed/$name/README.md"
  git -C "$T/seed/$name" add -A
  git -C "$T/seed/$name" commit -q -m init
  git clone -q --bare "$T/seed/$name" "$T/origin/$name.git"
  git clone -q "$T/origin/$name.git" "$T/clones/$name"
done
mkdir -p "$CHAUFFEUR_HOME"
cat > "$CHAUFFEUR_HOME/settings.toml" <<TOML
github_org = ""
github_sources = false
default_repos = ["alpha", "beta"]
repo_order = ["beta", "alpha"]
branch_prefix = "e2e"
clone_roots = ["$T/clones"]
port_range_start = 47100
codex_auto_update = false
linear_enabled = false
daily_review = { enabled = false }
# The developer's own Ollama is never started for search.
search = { semantic = false }
[office]
url = ""
# Keep the missing-configuration checks independent of the distribution's defaults.
google_client_id = ""
google_client_secret = ""
dev_email = ""
# Explicit, so a distribution's own share service is never reached.
[design_share]
url = "" # e2e share url
# A login the e2e renews: its check holds once its login ran.
[sessions.e2e]
label = "E2E service"
check = "test -f $T/e2e-session && echo expires_at=2030-01-01T00:00:00Z"
login = "echo 'Open https://login.example/device'; echo 'Code: E2E1'; touch $T/e2e-session"
login_remote = "echo 'Open https://phone.example/device'; echo 'Code: E2E2'"
TOML

c() { "$BIN/chauffeur" "$@"; }
source scripts/e2e-lib.sh
c daemon start
echo "== reviews. history is empty on a fresh daemon and no model runs without reports"
bun scripts/app-call.ts reviews.info '{}' | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r["reports"] == [] and r["followups"] == [] and r["projection"] is None and not r["running"] and not r["auto_refresh_enabled"], r'
if bun scripts/app-call.ts reviews.refresh '{}' > "$T/reviews-refresh.txt" 2>&1; then
  echo "review insights ran without a report"; exit 1
fi
python3 -c 'import sys; text=open(sys.argv[1]).read(); assert "No review text" in text, text' "$T/reviews-refresh.txt"
if [[ -f distribution/e2e-extensions.sh ]]; then
  # shellcheck source=/dev/null
  source distribution/e2e-extensions.sh
fi
echo "== slack. a fresh daemon has no connected account and cannot import before sign-in"
bun scripts/app-call.ts slack.receive '{"focused":true,"ack":null}' | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r == {"link":None,"signed_out":False,"unanswered":False}, r'
bun scripts/app-call.ts slack.status '{}' | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r == {"identity":None,"pending":False}, r'
if bun scripts/app-call.ts slack.context '{"link":"chauffeur://slack/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa?scope=message"}' >"$T/slack-error" 2>&1; then
  echo "a signed-out daemon imported Slack context"; exit 1
fi
grep -q 'Connecte ton compte' "$T/slack-error"
echo "== prompts. saved prompts are files of the prompts folder the app names, edits and deletes"
bun scripts/app-call.ts prompts.list '{}' | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r == [], r'
if [[ -e "$CHAUFFEUR_HOME/prompts" ]]; then echo "listing the prompts made their folder"; exit 1; fi
bun scripts/app-call.ts prompts.save '{"name":"yes","text":"Yes, go ahead"}' >/dev/null
bun scripts/app-call.ts prompts.save '{"name":"Compact","text":"Compact:\n- keep the decisions\n"}' >/dev/null
cmp <(printf 'Yes, go ahead') "$CHAUFFEUR_HOME/prompts/yes.md"
cmp <(printf 'Compact:\n- keep the decisions\n') "$CHAUFFEUR_HOME/prompts/Compact.md"
printf 'Written by hand\n' > "$CHAUFFEUR_HOME/prompts/agreed.md"
printf 'not a prompt' > "$CHAUFFEUR_HOME/prompts/notes.txt"
bun scripts/app-call.ts prompts.save '{"name":"go","text":"Go","previous":"yes"}' | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r == [{"name":"agreed","text":"Written by hand"},{"name":"Compact","text":"Compact:\n- keep the decisions"},{"name":"go","text":"Go"}], r'
if [[ -e "$CHAUFFEUR_HOME/prompts/yes.md" ]]; then echo "a renamed prompt kept its old file"; exit 1; fi
refuses 'Another prompt is already named "go"' bun scripts/app-call.ts prompts.save '{"name":"GO","text":"t"}'
bun scripts/app-call.ts prompts.delete '{"name":"go"}' | python3 -c 'import sys,json; r=json.load(sys.stdin); assert [p["name"] for p in r] == ["agreed","Compact"], r'
refuses 'No prompt is named "go"' bun scripts/app-call.ts prompts.delete '{"name":"go"}'
echo "== instructions. global instructions are the agents' own files, changed line by line"
gi() { bun scripts/app-call.ts "$@"; }
gi instructions.get '{}' | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r["instructions"] == [] and r["claude"]["path"].startswith(sys.argv[1]) and r["codex"]["path"].startswith(sys.argv[1]), r' "$T"
if [[ -e "$CLAUDE_CONFIG_DIR/CLAUDE.md" || -e "$CODEX_HOME/AGENTS.md" ]]; then echo "reading the instructions made a file"; exit 1; fi
printf '# Mine\r\n\r\n<!-- kept -->\r\n- Answer in French.\r\n- Render with concurrency 1.' > "$CLAUDE_CONFIG_DIR/CLAUDE.md"
printf 'Codex intro.\n\n- Answer   in French.\n' > "$CODEX_HOME/AGENTS.md"
versions() { gi instructions.get '{}' | python3 -c 'import sys,json; r=json.load(sys.stdin); print(json.dumps({"claude_version": r["claude"].get("version"), "codex_version": r["codex"].get("version")}))'; }
gi instructions.get '{}' | python3 -c 'import sys,json; r=json.load(sys.stdin); s=[(i["text"], "claude" in i, "codex" in i) for i in r["instructions"]]; assert s == [("Answer in French.", True, True), ("Render with concurrency 1.", True, False), ("Codex intro.", False, True)], s'
v=$(versions)
gi instructions.change "$(python3 -c 'import sys,json; v=json.loads(sys.argv[1]); v["change"]={"kind":"share","text":"Render with concurrency 1.","from":{"agent":"claude","nth":0}}; print(json.dumps(v))' "$v")" >/dev/null
cmp <(printf 'Codex intro.\n\n- Answer   in French.\n- Render with concurrency 1.\n') "$CODEX_HOME/AGENTS.md"
cmp <(printf '# Mine\r\n\r\n<!-- kept -->\r\n- Answer in French.\r\n- Render with concurrency 1.') "$CLAUDE_CONFIG_DIR/CLAUDE.md"
# A file changed by hand since it was shown is not written.
printf '\n- Typed in a terminal.\n' >> "$CODEX_HOME/AGENTS.md"
refuses 'changed since it was shown' gi instructions.change "$(python3 -c 'import sys,json; v=json.loads(sys.argv[1]); v["change"]={"kind":"remove","text":"Answer in French.","at":[{"agent":"claude","nth":0},{"agent":"codex","nth":0}]}; print(json.dumps(v))' "$v")"
cmp <(printf '# Mine\r\n\r\n<!-- kept -->\r\n- Answer in French.\r\n- Render with concurrency 1.') "$CLAUDE_CONFIG_DIR/CLAUDE.md"
grep -q 'Typed in a terminal' "$CODEX_HOME/AGENTS.md"
# A link is shown as one and never written through.
mv "$CLAUDE_CONFIG_DIR/CLAUDE.md" "$T/dotfiles-claude.md" && ln -s "$T/dotfiles-claude.md" "$CLAUDE_CONFIG_DIR/CLAUDE.md"
gi instructions.get '{}' | python3 -c 'import sys,json; r=json.load(sys.stdin); assert "symbolic link" in r["claude"]["problem"], r'
refuses 'symbolic link' gi instructions.change "$(python3 -c 'import sys,json; v=json.loads(sys.argv[1]); v["change"]={"kind":"add","text":"x","agents":["claude"]}; print(json.dumps(v))' "$(versions)")"
[[ -L "$CLAUDE_CONFIG_DIR/CLAUDE.md" ]] || { echo "the link was replaced"; exit 1; }
echo "== errors. --json prints the daemon's error on stdout and exits by its kind"
set +e; missing=$(c --json show no-such-workspace 2>/dev/null); status=$?; set -e
[ "$status" = 3 ] || { echo "a missing workspace exited with $status"; exit 1; }
echo "$missing" | python3 -c 'import sys,json; e=json.load(sys.stdin)["error"]; assert e["code"] == 404 and "no-such-workspace" in e["message"], e'
echo "== no repos. only designs skip defaults and accept a repo later"
if bun scripts/app-call.ts workspace.create '{"name":"refused","no_repos":true}' >"$T/no-repos-error" 2>&1; then
  echo "a regular workspace was created without repos"; exit 1
fi
grep -q 'only a design' "$T/no-repos-error"
bun scripts/app-call.ts workspace.create '{"name":"standalone","no_repos":true,"chat_kind":"design","explore":true}' >/dev/null
c --json show standalone | python3 -c 'import sys,json; w=json.load(sys.stdin); assert w["worktrees"] == [] and w["state"] == "ready", w'
c add-repo standalone alpha
c --json show standalone | python3 -c 'import sys,json; w=json.load(sys.stdin); assert len(w["worktrees"]) == 1 and w["worktrees"][0]["repo"] == "alpha", w'
echo "== board. chauffeur board prints a workspace's board, --json as board.get returns it"
bun scripts/app-call.ts board.update '{"workspace":"standalone","ops":[{"op":"add","text":"Ticket 1"},{"op":"add","text":"Test on staging","planned_on":"2026-12-02"},{"op":"set_status","id":"s1","status":"done"},{"op":"set_note","text":"Staging first.","version":0}]}' >/dev/null
c board standalone | has '^2 steps, 1 done$'
c --json board standalone | python3 -c 'import sys,json; b=json.load(sys.stdin); assert [s["id"] for s in b["steps"]] == ["s1","s2"] and b["note"] == {"text":"Staging first.","version":1}, b'
c archive standalone --force
echo "== repos. the saved display order is used by the CLI"
c --json repos | python3 -c 'import sys,json; r=json.load(sys.stdin); assert [repo["name"] for repo in r["repos"]] == ["beta", "alpha"], r'
echo "== clone settings. a workspace merges its clone's local Claude settings, read at every config write"
mkdir -p "$T/clones/alpha/.claude"
echo '{"permissions":{"deny":["Edit(/secrets/**)"]}}' > "$T/clones/alpha/.claude/settings.local.json"
c new --repo alpha --name clone-settings >/dev/null
generated="$CHAUFFEUR_WORKSPACES_DIR/clone-settings/.claude/settings.json"
python3 -c 'import sys,json; p=json.load(open(sys.argv[1]))["permissions"]; assert p["deny"] == ["Edit(/alpha/secrets/**)"], p' "$generated"
echo '{"permissions":{"deny":["Edit(/private/**)"]}}' > "$T/clones/alpha/.claude/settings.local.json"
c add-repo clone-settings beta >/dev/null
python3 -c 'import sys,json; p=json.load(open(sys.argv[1]))["permissions"]; assert p["deny"] == ["Edit(/alpha/private/**)"], p' "$generated"
echo "== clone settings off. turned off, a workspace reads no clone's local settings"
cp "$CHAUFFEUR_HOME/settings.toml" "$T/settings-before-clone-off.toml"
perl -pi -e 's/^linear_enabled = false$/linear_enabled = false\nclone_local_claude_settings = false/' "$CHAUFFEUR_HOME/settings.toml"
grep -q '^clone_local_claude_settings = false$' "$CHAUFFEUR_HOME/settings.toml"
sleep 1.5   # the daemon reads settings.toml again within a second
c new --repo alpha --name clone-settings-off >/dev/null
python3 -c 'import sys,json; p=json.load(open(sys.argv[1])).get("permissions"); assert p is None or p["deny"] == [], p' "$CHAUFFEUR_WORKSPACES_DIR/clone-settings-off/.claude/settings.json"
mv "$T/settings-before-clone-off.toml" "$CHAUFFEUR_HOME/settings.toml"
sleep 1.5
c archive clone-settings-off --force
c archive clone-settings --force
rm -r "$T/clones/alpha/.claude"
c new --ticket E2E-1 --name e2e-one
echo "== children. a parent accepts more than five active child workspaces"
for index in 1 2 3 4 5 6 7; do
  c new --parent e2e-one --repo alpha --name "e2e-child-$index"
done
c --json ls | python3 -c 'import sys,json; r=json.load(sys.stdin); parent=next(w for w in r["workspaces"] if w["slug"] == "e2e-one"); children=[w for w in r["workspaces"] if w["parent_id"] == parent["id"]]; assert len(children) == 7 and all(w["state"] == "ready" for w in children), children'
for index in 1 2 3 4 5 6 7; do
  c archive "e2e-child-$index" --force
done
c ls
# Sections: one created, a workspace filed in it and listed under its header; deleted, the
# workspace goes back to no section.
c section new Back end | has "^Back end "
c move e2e-one "back END" | has "in section Back end$"
c ls | has "^── Back end (1)$"
c --json ls | python3 -c '
import sys, json
r = json.load(sys.stdin)
w = [w for w in r["workspaces"] if w["slug"] == "e2e-one"][0]
assert w["section"] == "Back end" and w["section_id"] == r["sections"][0]["id"], r
assert [s["name"] for s in r["sections"]] == ["Back end"], r'
refuses "a section is already named back end" c section new back end
c section rm "Back end" | has "^no sections"
c --json show e2e-one | python3 -c 'import sys,json; w=json.load(sys.stdin); assert w["section"] is None and w["section_id"] is None, w'
echo "== section shortcuts. several repos are launchable on their own and as a group"
c section new alpha --repo alpha
c section new beta --repo beta
c section new Shop --repo beta --repo alpha
c --json new --section alpha --name from-alpha | python3 -c 'import sys,json; r=json.load(sys.stdin); w=r["workspace"]; assert w["section"] == "alpha" and [t["repo"] for t in w["worktrees"]] == ["alpha"] and r["chat"]["agent_session_id"] is None, r'
c --json new --section beta --name from-beta | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r["workspace"]["section"] == "beta" and [t["repo"] for t in r["workspace"]["worktrees"]] == ["beta"], r'
c --json new --section Shop --name from-shop | python3 -c 'import sys,json; r=json.load(sys.stdin); w=r["workspace"]; assert w["section"] == "Shop" and [t["repo"] for t in w["worktrees"]] == ["beta", "alpha"] and r["chat"]["agent_session_id"] is None, r'
echo "== repo groups. exact repo sets are filed automatically and mismatched moves are refused"
c --json new --repo alpha --repo beta --name auto-shop | python3 -c 'import sys,json; w=json.load(sys.stdin)["workspace"]; assert w["section"] == "Shop", w'
refuses "Shop requires exactly these repos" c move from-alpha Shop
refuses "alpha requires exactly these repos" c move auto-shop alpha
refuses "Shop requires exactly these repos" c new --section Shop --repo alpha --name mismatched
drag_request=$(c --json show from-shop | python3 -c 'import sys,json; w=json.load(sys.stdin); print(json.dumps(dict(workspace="from-alpha", before=w["id"], pinned=False, section=w["section_id"])))')
refuses "Shop requires exactly these repos" bun scripts/app-call.ts workspace.move "$drag_request"
c --json show from-alpha | python3 -c 'import sys,json; w=json.load(sys.stdin); assert w["section"] == "alpha", w'
c move auto-shop --none
c move auto-shop Shop | has "in section Shop$"
c archive auto-shop --force
c section repos Shop alpha
c --json section ls | python3 -c 'import sys,json; r=json.load(sys.stdin); assert [(s["name"], s["repos"]) for s in r["sections"]] == [("alpha", ["alpha"]), ("beta", ["beta"]), ("Shop", ["alpha"])], r'
c --json show from-shop | python3 -c 'import sys,json; w=json.load(sys.stdin); assert [t["repo"] for t in w["worktrees"]] == ["beta", "alpha"], w'
c section repos Shop
refuses "Shop has no default repos" c new --section Shop --name cleared
for name in from-alpha from-beta from-shop; do c archive "$name" --force; done
for name in alpha beta Shop; do c section rm "$name"; done
test -d "$CHAUFFEUR_WORKSPACES_DIR/e2e-one/alpha"
test -d "$CHAUFFEUR_WORKSPACES_DIR/e2e-one/beta"
PATH_A=$(c --json worktree add --workspace e2e-one --repo alpha --name probe | python3 -c 'import sys,json; print(json.load(sys.stdin)["path"])')
test -d "$PATH_A/alpha"
c worktree remove probe --workspace e2e-one
test ! -d "$PATH_A/alpha"
c --json show e2e-one | python3 -c 'import sys,json; w=json.load(sys.stdin); assert w["state"]=="ready", w'
c status e2e-one

echo "== routines. made from a chat in a workspace of its own, edited as versions, run by hand, activated"
c new --name e2e-routine-src --prompt "Triage the new tickets" >/dev/null
c --json routine new --from e2e-routine-src --name Triage | python3 -c '
import sys, json
r = json.load(sys.stdin)
assert r["state"] == "draft" and r["version"] == 1, r
assert r["spec"]["prompt"].strip() == "Triage the new tickets" and sorted(r["spec"]["repos"]) == ["alpha", "beta"], r'
ROUTINE_WS=$(c --json routine show Triage | python3 -c 'import sys,json; print(json.load(sys.stdin)["workspace_id"])')
c --json show "$ROUTINE_WS" | python3 -c 'import sys,json; w=json.load(sys.stdin); assert w["section"] == "Routines" and w["slug"] == "routine-triage", w'
ROUTINE_FILE="$CHAUFFEUR_WORKSPACES_DIR/routine-triage/.chauffeur/routine.toml"
sed 's/"08:00"/"07:30"/' "$ROUTINE_FILE" > "$T/routine.toml"
c routine edit Triage --file "$T/routine.toml" | has "v2"
grep -q '"07:30"' "$ROUTINE_FILE"
printf 'name = "Triage"\n' | refuses "the routine's file is not valid" c routine edit Triage --file -
# Inside the routine's workspace, the routine is that workspace's.
CHAUFFEUR_WORKSPACE_ID="$ROUTINE_WS" c --json routine show | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r["version"] == 2, r'
c --json routine run Triage | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r["trigger"] == "manual" and r["version"] == 2, r'
c routine activate Triage | has "(active, next run "
c routine history Triage | has "^run .* by hand, v2"
c routine pause Triage | has "(paused)"
# Direct controls save the same versioned TOML file as the CLI. A preview is read-only.
routine_settings='{"routine":"Triage","expected_version":2,"notifications":"chat_open","notify_on_failure":false,"schedule":{"every_minutes":10,"times":[],"days":[]}}'
bun scripts/app-call.ts routine.update_settings "$(python3 -c 'import json,sys; print(json.dumps(dict(json.loads(sys.argv[1]), preview=True)))' "$routine_settings")" >/dev/null
c --json routine show Triage | python3 -c 'import json,sys; assert json.load(sys.stdin)["version"] == 2'
bun scripts/app-call.ts routine.update_settings "$routine_settings" | python3 -c '
import json,sys
r=json.load(sys.stdin)
assert r["version"] == 3 and r["spec"]["schedule"]["every_minutes"] == 10 and r["spec"]["notifications"] == "chat_open", r'
c --json routine show Triage | python3 -c '
import json,sys
r=json.load(sys.stdin); assert r["file"] == open(sys.argv[1]).read() and not r["spec"]["notify_on_failure"], r' "$ROUTINE_FILE"

# Activity: the user's messages of a period, a routine's own (its refining chat, its runs) left out.
c --json activity --since 1h | python3 -c '
import sys, json
r = json.load(sys.stdin)
messages = [m["text"] for w in r["workspaces"] for chat in w["chats"] for m in chat["messages"]]
assert messages == ["Triage the new tickets"], r
assert r["workspaces"][0]["path"].endswith("/e2e-routine-src"), r'
c activity --since 1h | has "^- .*  Triage the new tickets$"
refuses "\"yesterday\" is not a time" c activity --since yesterday
c routine rm Triage | has "its workspace stays"
echo "== run. a command the user keeps runs and says where it answers"
cp "$CHAUFFEUR_HOME/settings.toml" "$T/settings-before-run.toml"
c new --repo alpha --name e2e-run >/dev/null
bun scripts/app-call.ts process.save_command '{"workspace":"e2e-run","repo":"alpha","command":"exec python3 -m http.server $((CHAUFFEUR_PORT + 1)) --bind 127.0.0.1","keep":"me"}' | python3 -c 'import sys,json; r=json.load(sys.stdin); assert (r["name"], r["default"], r["keep"]) == ("dev", True, "me"), r'
grep -q '^\[repos.alpha.scripts.run.dev\]$' "$CHAUFFEUR_HOME/settings.toml"
c run e2e-run alpha >/dev/null
run_state() { c --json ps e2e-run | python3 -c 'import sys,json; [p]=[p for p in json.load(sys.stdin)["processes"] if p["name"] == "alpha:dev"]; print(p["id"] if sys.argv[1] == "id" else (p.get("port_offset"), p["running"], p["stopped"]))' "$1"; }
for _ in $(seq 1 100); do [ "$(run_state at)" = "(1, True, False)" ] && break; sleep 0.1; done
[ "$(run_state at)" = "(1, True, False)" ] || { echo "the run command does not say where it answers: $(run_state at)"; exit 1; }
c stop "$(run_state id)" >/dev/null
[ "$(run_state at)" = "(None, False, True)" ] || { echo "a run command stopped by the user: $(run_state at)"; exit 1; }
echo "== setup. one that fails is told by its workspace until the user has seen it"
printf '\n[repos.beta.scripts]\nsetup = "echo why; exit 3"\n' >> "$CHAUFFEUR_HOME/settings.toml"
sleep 1.5   # the daemon reads settings.toml again within a second
c new --repo beta --name e2e-setup >/dev/null
failed_setups() { c --json show e2e-setup | python3 -c 'import sys,json; print([(s["repo"], s["exit_code"], s["tail"]) for s in json.load(sys.stdin).get("failed_setups", [])])'; }
for _ in $(seq 1 100); do [ "$(failed_setups)" != "[]" ] && break; sleep 0.1; done
[ "$(failed_setups)" = "[('beta', 3, ['why'])]" ] || { echo "a setup that failed: $(failed_setups)"; exit 1; }
bun scripts/app-call.ts setup.seen '{"repo":"beta","command":"echo why; exit 3","exit_code":3}' >/dev/null
[ "$(failed_setups)" = "[]" ] || { echo "a setup the user has seen: $(failed_setups)"; exit 1; }
echo "== setup. one in an agent's own folder is waited for, told to the agent, and run again"
sed -i.bak 's/^setup = "echo why; exit 3"$/setup = "sleep 1; [ -e fixed ] || { echo missing; exit 4; }"/' "$CHAUFFEUR_HOME/settings.toml"
sleep 1.5
c worktree add --workspace e2e-setup --repo beta --name own | tail -1 | has "beta/*  \[.*its setup failed (exit 4).*chauffeur worktree setup own --again"
[ "$(failed_setups)" = "[]" ] || { echo "a setup of an agent's own folder: $(failed_setups)"; exit 1; }
set +e; own=$(c worktree setup own --workspace e2e-setup); status=$?; set -e
[ "$status" = 1 ] && has "its setup failed (exit 4)" <<< "$own" || { echo "a setup that failed ($status): $own"; exit 1; }
touch "$CHAUFFEUR_WORKSPACES_DIR/e2e-setup/.worktrees/own/beta/fixed"
c worktree setup own --again --workspace e2e-setup | has "^beta  set up: "
c worktree remove own --workspace e2e-setup
mv "$T/settings-before-run.toml" "$CHAUFFEUR_HOME/settings.toml"
sleep 1.5
c archive e2e-run --force
c archive e2e-setup --force
echo "== sessions. a declared login is checked, renewed through its link, then holds"
c new --name e2e-sessions >/dev/null
c --json session ls --workspace e2e-sessions | python3 -c '
import sys, json
s = json.load(sys.stdin)["sessions"]
assert [(x["name"], x["state"], x["repo"]) for x in s] == [("e2e", "expired", None)], s'
if c session check e2e --workspace e2e-sessions >/dev/null; then echo "a session held before its login"; exit 1; fi
c --json session login e2e --workspace e2e-sessions | python3 -c '
import sys, json
r = json.load(sys.stdin)
assert r["url"] == "https://login.example/device" and "Code: E2E1" in r["output"], r'
for _ in $(seq 1 50); do c session check e2e --workspace e2e-sessions >/dev/null 2>&1 && break; sleep 0.1; done
c session check e2e --workspace e2e-sessions | has "holds until 2030-01-01"
c --json session login e2e --remote --workspace e2e-sessions | python3 -c '
import sys, json
r = json.load(sys.stdin)
assert r["url"] == "https://phone.example/device" and "Code: E2E2" in r["output"] and r["session"]["remote_login"], r'
echo "== sessions. ensure asks the user in the chat; declined it fails, logged in it answers"
rm -f "$T/e2e-session"
c chat e2e-sessions >/dev/null
open_session_request() {
  for _ in $(seq 1 100); do
    id=$(c --json status e2e-sessions | python3 -c '
import sys, json
r = json.load(sys.stdin)
ids = [o["request"]["request_id"] for o in r.get("open_requests", []) if o["request"]["type"] == "session_request"]
print(ids[0] if ids else "")')
    [ -n "$id" ] && { echo "$id"; return; }
    sleep 0.1
  done
  echo "no session request was asked: $(cat "$T/ensure.err" 2>/dev/null)" >&2; exit 1
}
c session ensure e2e --workspace e2e-sessions >/dev/null 2>"$T/ensure.err" & ensure=$!
request=$(open_session_request)
c respond e2e-sessions "$request" deny >/dev/null
if wait $ensure; then echo "ensure answered though the user declined"; exit 1; fi
grep -q "declined" "$T/ensure.err"
c session ensure e2e --workspace e2e-sessions >/dev/null & ensure=$!
open_session_request >/dev/null
c session login e2e --workspace e2e-sessions >/dev/null
wait $ensure
echo "== a brief read from standard input keeps its backticks and \$ as written"
c new --name e2e-stdin-brief --prompt - >/dev/null <<'EOF'
Accept old links in `share_id_of` and in `chauffeur new --workspace-share`, with $HOME untouched.
EOF
c --json routine new --from e2e-stdin-brief --name Stdin | python3 -c '
import sys, json
r = json.load(sys.stdin)
assert r["spec"]["prompt"].strip() == "Accept old links in `share_id_of` and in `chauffeur new --workspace-share`, with $HOME untouched.", r'
c routine rm Stdin >/dev/null
c routine ls | has "^no routines"
c archive routine-triage --force >/dev/null
c archive e2e-routine-src --force >/dev/null
# Find routines: nothing waits before an analysis, and one with no day to read is refused.
c routine suggestions | has "^no suggestion waiting"
refuses "reads from 1 to 90 days back, not 0" c routine find --days 0

if [[ -f distribution/e2e-database.sh ]]; then
  # shellcheck source=/dev/null
  source distribution/e2e-database.sh
fi
# Chats: a second one renamed, closed (listed with --all only), reopened, then deleted for good.
chat_ids() { c --json chats e2e-one "$@" | python3 -c 'import sys,json; print(" ".join(c["id"] for c in json.load(sys.stdin)["chats"]))'; }
FIRST=$(c --json chat e2e-one --agent claude | python3 -c 'import sys,json; print(json.load(sys.stdin)["id"])')
SECOND=$(c --json chat e2e-one | python3 -c 'import sys,json; print(json.load(sys.stdin)["id"])')
echo "== child models. new uses its calling chat with a parent named by slug"
gi settings.get '{}' | python3 -c 'import json,sys; assert json.load(sys.stdin)["child_models"] == {"enabled": False, "rules": []}'
gi settings.set '{"child_models":{"enabled":true,"rules":[{"parent_agent":"claude","child_agent":"codex","child_model":"e2e-child-model"}]}}' >/dev/null
CHAUFFEUR_CHAT_ID="$FIRST" c --json new --parent e2e-one --repo alpha --name model-rule-child | python3 -c 'import json,sys; c=json.load(sys.stdin)["chat"]; assert (c["agent"], c["model"]) == ("codex","e2e-child-model"), c'
c archive model-rule-child --force >/dev/null
gi settings.set '{"child_models":{"enabled":false,"rules":[]}}' >/dev/null
c chat rename "$SECOND" Second look | has "Second look$"
c chat close "$SECOND" | has "\[closed, last active "
test "$(chat_ids)" = "$FIRST"
c chats e2e-one --all | has "^$SECOND .*Second look  \[closed"
c chat reopen "$SECOND" >/dev/null
test "$(chat_ids)" = "$FIRST $SECOND"
refuses "Pass --yes to go ahead without being asked" c chat delete "$SECOND" </dev/null
c chat delete "$SECOND" --yes >/dev/null
test "$(chat_ids --all)" = "$FIRST"
refuses "$SECOND not found" c chat rename "$SECOND" again
# A shell command (`!`), the app's way (the Unix socket the CLI uses refuses it): run in the
# workspace folder, no agent started.
shell_params() { python3 -c 'import sys,json; print(json.dumps({"chat": sys.argv[1], "command": sys.argv[2]}))' "$@"; }
# The call answers once the command started; its `shell_ended` says how it ended.
SHELL_ID=$(bun scripts/app-call.ts chat.shell "$(shell_params "$FIRST" 'pwd; echo "$CHAUFFEUR_WORKSPACE_NAME" >&2; exit 4')" | python3 -c 'import sys,json; print(json.load(sys.stdin)["shell_id"])')
shell_ended() { sqlite3 "$CHAUFFEUR_HOME/chauffeur.db" "select payload from events where payload like '%\"shell_ended\"%' and payload like '%$1%'"; }
for _ in $(seq 1 100); do [ -n "$(shell_ended "$SHELL_ID")" ] && break; sleep 0.1; done
shell_ended "$SHELL_ID" | python3 -c '
import sys, json
r = json.loads(sys.stdin.read())["event"]["event"]
assert r["exit_code"] == 4 and not r["timed_out"], r
assert r["output"].split("\n")[:2] == [sys.argv[1], "e2e-one"], r' "$(cd "$CHAUFFEUR_WORKSPACES_DIR/e2e-one" && pwd -P)"
c --json chats e2e-one | python3 -c 'import sys,json; c=json.load(sys.stdin)["chats"][0]; assert c["status"] == "idle" and not c.get("agent_session_id"), c'
echo "== send. a message whose agent cannot start stays in its chat, a restart included, and the command says so"
c new --name e2e-unsent --repo alpha >/dev/null
UNSENT=$(c --json chat e2e-unsent | python3 -c 'import sys,json; print(json.load(sys.stdin)["id"])')
c daemon stop >/dev/null
CHAUFFEUR_SIDECAR="$T/no-sidecar" c daemon start >/dev/null
refuses "do not send it again" c send "$UNSENT" "Fix the crash"
c daemon stop >/dev/null
c daemon start >/dev/null
c --json chats e2e-unsent | python3 -c '
import sys, json
c = json.load(sys.stdin)["chats"][0]
assert c["status"] == "error" and [m.get("in_doubt", False) for m in c["undelivered"]] == [False], c'
c archive e2e-unsent --force >/dev/null
# A design chat: on Claude Code unless Codex is asked for, its permission mode fixed; deleted like any chat.
DESIGN=$(c --json chat e2e-one --design | python3 -c '
import sys,json; c=json.load(sys.stdin)
assert c["kind"] == "design" and c["agent"] == "claude" and c["permission_mode"] == "auto" and "brief" not in c, c
print(c["id"])')
CODEX_DESIGN=$(c --json chat e2e-one --design --agent codex | python3 -c '
import sys,json; c=json.load(sys.stdin)
assert c["kind"] == "design" and c["agent"] == "codex" and c["permission_mode"] == "auto", c
print(c["id"])')
c chat delete "$CODEX_DESIGN" --yes >/dev/null
refuses "Usage: chauffeur chat --design --from <CHAT> <WORKSPACE>" c chat e2e-one --from "$FIRST"
# Its canvas: canvas.json read from its folder, the screens served on their own origin only.
c canvas "$DESIGN" | has "no screens yet"
DDIR="$CHAUFFEUR_WORKSPACES_DIR/e2e-one/.chauffeur/designs/$DESIGN"
mkdir -p "$DDIR"
echo '<p>signed out</p>' > "$DDIR/signed-out.html"
echo 'x' > "$DDIR/notes.txt"
echo '{"pages": [{"name": "Login", "sections": [{"title": "Sign in", "screens": [{"file": "signed-out.html", "label": "Signed out"}, {"file": "gone.html"}]}]}]}' > "$DDIR/canvas.json"
c canvas "$DESIGN" | has "gone.html  390×844  \[missing\]"
URL=$(c --json canvas "$DESIGN" | python3 -c '
import sys,json; c=json.load(sys.stdin); s=c["pages"][0]["sections"][0]["screens"]
assert s[0]["label"] == "Signed out" and "url" not in s[1], c
print(s[0]["url"])')
curl -sfD "$T/screen-headers" "$URL" | has "signed out"
grep -qi "^content-security-policy: .*frame-ancestors" "$T/screen-headers"
test "$(curl -s -o /dev/null -w '%{http_code}' "${URL%signed-out.html}notes.txt")" = 404
# Export PNG: only screens of the canvas that are in the folder (the rendering itself needs a
# Chrome and the clipboard: covered by the daemon's tests with a fake, never run here).
if EXPORT_ERROR=$(c export "$DESIGN" gone.html 2>&1); then
  echo "an export of a missing screen was accepted"; exit 1
fi
grep -q "gone.html is missing from the design folder" <<< "$EXPORT_ERROR"
if EXPORT_ERROR=$(c export "$DESIGN" other.html 2>&1); then
  echo "an export of an unlisted screen was accepted"; exit 1
fi
grep -q "other.html is not a screen of this design" <<< "$EXPORT_ERROR"
refuses "Usage: chauffeur export <CHAT> <FILES>..." c export "$DESIGN"
# Comments (story 51): on a screen of the canvas, in comments.json, listed by screen; a reply follows its thread.
c comments "$DESIGN" | has "no comments yet"
# Sharing (story 51): off without a share service (Core names none); with one, the state of an
# unshared design, and without Google OAuth settings a share is refused.
c share "$DESIGN" | has "sharing is off"
sed -i.bak 's|^url = "" # e2e share url$|url = "https://share.example.com"|' "$CHAUFFEUR_HOME/settings.toml"
sleep 1.5
c share "$DESIGN" | has "not shared"
refuses "Set office.google_client_id" c share "$DESIGN" --with bob@example.com
refuses "Set office.google_client_id" c share "$DESIGN" --team
refuses "only a design chat is shared" c share "$FIRST"
echo "== design questions. an unshared canvas cannot publish to reviewers"
refuses "Share the design before publishing questions" bun scripts/app-call.ts design.question_publish \
  "{\"chat\":\"$DESIGN\",\"question\":{\"id\":\"question-1\",\"text\":\"Which design?\",\"options\":[]}}"
# Workspace sharing (story 53): unshared at first; refused without the sign-in; no suggestion to dismiss.
c share-workspace e2e-one | has "not shared"
refuses "Set office.google_client_id" c share-workspace e2e-one --suggest bob@example.com
refuses "This workspace is not shared" c share-workspace e2e-one --stop
refuses "Set office.google_client_id" c import-design e2e-one "https://share.example.com/s/0123456789abcdef"
refuses "other.html is not a screen of this design" c comment "$DESIGN" other.html "nope"
CID=$(c --json comment "$DESIGN" signed-out.html "Too low" --at 48,83 | python3 -c 'import sys,json; c=json.load(sys.stdin); assert c["pin"]["x"] == 48 and "sent" not in c, c; print(c["id"])')
c comment "$DESIGN" signed-out.html "Seen" --reply-to "$CID" >/dev/null
python3 -c 'import json,sys; f=json.load(open(sys.argv[1])); assert [c.get("reply_to") for c in f["comments"]] == [None, sys.argv[2]], f' "$DDIR/comments.json" "$CID"
c comments "$DESIGN" | has "signed-out.html"
c comments "$DESIGN" | has "\[new\]: Too low"
c comments "$DESIGN" | has "      .*: Seen"
# A markdown file's comments (story 57): on a passage of a plan, kept in the notes' comments.json;
# a reply follows its thread; any other file is refused; sending needs a chat that wrote the file.
mkdir -p "$CHAUFFEUR_WORKSPACES_DIR/e2e-one/.chauffeur/plans" && printf '# Plan\n\nShip it on Friday.\n' > "$CHAUFFEUR_WORKSPACES_DIR/e2e-one/.chauffeur/plans/plan.md"
c file-comments e2e-one .chauffeur/plans/plan.md | has "no comments yet"
refuses "takes no comments" c file-comment e2e-one .chauffeur/designs/"$DESIGN"/canvas.json "nope"
FCID=$(c --json file-comment e2e-one .chauffeur/plans/plan.md "Too early" --quote "on Friday" | python3 -c 'import sys,json; c=json.load(sys.stdin); assert c["quote"] == "on Friday" and c["screen"] == ".chauffeur/plans/plan.md", c; print(c["id"])')
c file-comment e2e-one .chauffeur/plans/plan.md "Monday then" --reply-to "$FCID" >/dev/null
python3 -c 'import json,sys; f=json.load(open(sys.argv[1])); assert [c.get("reply_to") for c in f["comments"]] == [None, sys.argv[2]], f' "$CHAUFFEUR_WORKSPACES_DIR/e2e-one/.chauffeur/comments.json" "$FCID"
c file-comments e2e-one .chauffeur/plans/plan.md | has 'on "on Friday"  \[new\]: Too early'
if out=$(c file-comments e2e-one .chauffeur/plans/plan.md --send 2>&1); then echo "comments were sent with no chat to send them to"; exit 1; fi
grep -q "say which chat with --to" <<<"$out"
# A markdown file shared alone (story 57): unshared at first; refused without the sign-in, and for
# a file that is not markdown.
c share-file e2e-one .chauffeur/plans/plan.md | has "not shared"
refuses "Set office.google_client_id" c share-file e2e-one .chauffeur/plans/plan.md --with bob@example.com
refuses "Share a markdown file or an HTML/PDF document" c share-file e2e-one .chauffeur/comments.json
refuses ".chauffeur/plans/plan.md is not shared" c share-file e2e-one .chauffeur/plans/plan.md --stop
# The capture script only on a screen framed by the app (capture=1), never on the file nor on a plain fetch.
PLAIN=$(curl -sf "$URL")
if has "chauffeur:element" <<< "$PLAIN"; then echo "the capture script was served without capture=1"; exit 1; fi
curl -s "$URL?capture=1" | has "chauffeur:element"
grep -q "chauffeur:element" "$DDIR/signed-out.html" && { echo "the capture script was written into the file"; exit 1; }
c chat delete "$DESIGN" --yes >/dev/null
test "$(chat_ids --all)" = "$FIRST"
# Tickets attached and detached after creation: with Linear off, by identifier only, as at creation.
c ticket add e2e-2 E2E-3 --workspace e2e-one | has "E2E-2 .*(not read from Linear)"
c --json show e2e-one | python3 -c '
import sys, json
tickets = json.load(sys.stdin)["tickets"]
assert [t["identifier"] for t in tickets] == ["E2E-1", "E2E-2", "E2E-3"], tickets
assert all(t["title"] is None for t in tickets), tickets'
grep -q "Linear tickets: E2E-1, E2E-2, E2E-3" "$CHAUFFEUR_WORKSPACES_DIR/e2e-one/CLAUDE.md"
c ticket remove E2E-1 e2e-3 --workspace e2e-one >/dev/null
c ticket refresh --workspace e2e-one >/dev/null
test "$(c --json show e2e-one | python3 -c 'import sys,json; print(" ".join(t["identifier"] for t in json.load(sys.stdin)["tickets"]))')" = "E2E-2"
refuses "is not a Linear ticket identifier" c ticket add --workspace e2e-one -- '--upload-pack=touch /tmp/pwned'
test ! -e "$CHAUFFEUR_WORKSPACES_DIR/e2e-one/.chauffeur/tickets.md"
c archive e2e-one
test ! -d "$CHAUFFEUR_WORKSPACES_DIR/e2e-one"
c ls --all
c restore e2e-one
test -f "$CHAUFFEUR_WORKSPACES_DIR/e2e-one/alpha/README.md"
c archive e2e-one --force

# The Linear key goes through the daemon too, into this daemon's own secrets.
echo "lin_api_e2e" | c linear login >/dev/null
test "$(cat "$CHAUFFEUR_HOME/secrets/linear-api-key")" = "lin_api_e2e"

# The PRs an agent opened from its own worktrees (one per sub-ticket, say) are the workspace's too:
# listed, then merged, the second stacked on the first and so pointed at main before its merge.
# gh is a stand-in knowing those two PRs; the daemon finds it through a login "shell" that puts it
# first on PATH.
c daemon stop >/dev/null
mkdir -p "$T/bin"
cat > "$T/bin/gh" <<GH
#!/bin/bash
pr() { echo "[{\"number\":\$1,\"baseRefName\":\"\$2\",\"url\":\"https://example.com/alpha/pull/\$1\",\"state\":\"OPEN\",\"title\":\"Sub-ticket\",\"isDraft\":false,\"statusCheckRollup\":[],\"reviewDecision\":\"\",\"mergeable\":\"MERGEABLE\"}]"; }
case "\$1 \$2" in
  "api --hostname")
    case "\$4" in
      user) echo '{"login":"octocat"}' ;;
      user/orgs) echo acme ;;
      *) exit 1 ;;
    esac ;;
  "pr list")
    for arg in "\$@"; do [ "\$prev" = --head ] && head=\$arg; prev=\$arg; done
    case "\$head" in
      *--sub-1) pr 7 main ;;
      *--sub-2) pr 8 e2e/e2e-prs--sub-1 ;;
      e2e/e2e-prs) if [ "\$(basename "\$PWD")" = alpha ]; then pr 5 main; else echo '[]'; fi ;;
      *) echo '[]' ;;
    esac ;;
  "repo view") echo '{"squashMergeAllowed":true,"mergeCommitAllowed":true,"rebaseMergeAllowed":false,"viewerPermission":"WRITE"}' ;;
  # Every repo the account reaches: one of its own, one of an organization named like a clone.
  "api --paginate")
    if [ "\$3" = --slurp ]; then
      [ -d "$T/release" ] || exit 1
      echo '[[{"tag_name":"core-v99.0.0","draft":false,"prerelease":false,"assets":[{"name":"$UPDATE_DMG"},{"name":"$UPDATE_DMG.sha256"}]}]]'
      exit 0
    fi
    echo '{"name":"blog","full_name":"octocat/blog","private":true,"owner_type":"User","default_branch":"main","description":"Mine","pushed_at":"2026-11-01T00:00:00Z"}'
    echo '{"name":"alpha","full_name":"someorg/alpha","private":false,"owner_type":"Organization","default_branch":"main","description":null,"pushed_at":null}' ;;
  "repo clone") git clone -q "$T/origin/alpha.git" "\$4" ;;
  "repo create") echo "\$*" >> "$T/created.log" ;;
  "pr edit") echo "edit \$3 \$4 \$5" >> "$T/merges.log" ;;
  "pr merge") echo "\$(basename "\$PWD") \$3 \$4" >> "$T/merges.log" ;;
  # As "$T/checks" tells it, one line per reading, the last one again; else asked once a merge
  # command is over: whether it is merged, or only in a queue.
  "pr view")
    if [ -f "$T/checks" ]; then python3 "$T/checks.py" \$3; else echo "{\"number\":\$3,\"state\":\"MERGED\"}"; fi ;;
  # A newer release, once the update step below published one in $T/release.
  "release view") [ -d "$T/release" ] || exit 1
    echo '{"tagName":"v99.0.0","assets":[{"name":"$UPDATE_DMG"},{"name":"$UPDATE_DMG.sha256"}]}' ;;
  "release download") for arg in "\$@"; do [ "\$prev" = --dir ] && dir=\$arg; prev=\$arg; done
    cp "$T/release/"* "\$dir/" ;;
  *) exit 1 ;;
esac
GH
printf '#!/bin/bash\nexport PATH="%s/bin:$PATH"\n[ -f "%s/profile" ] && . "%s/profile"\nexec /bin/bash -c "$4"\n' "$T" "$T" "$T" > "$T/login-shell"
cat > "$T/checks.py" <<PY
import json, sys
print(sys.argv[1], file=open("$T/readings", "a"))
lines = open("$T/checks").read().splitlines()
if len(lines) > 1: open("$T/checks", "w").write("\\n".join(lines[1:]))
checks = [dict(zip(("name", "conclusion"), check.split(":"))) for check in lines[0].split() if ":" in check]
mergeable = "CONFLICTING" if "conflict" in lines[0] else "MERGEABLE"
print(json.dumps({"number": int(sys.argv[1]), "state": "OPEN", "statusCheckRollup": checks,
    "baseRefName": "main", "headRefOid": "0123456789abcdef", "mergeable": mergeable}))
PY
chmod +x "$T/bin/gh" "$T/login-shell"
SHELL="$T/login-shell" c daemon start >/dev/null
echo "== github. an existing login is detected with a gh lacking auth status JSON flags"
c --json github status | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r["account"] == "octocat" and r["organizations"] == ["acme"], r'
echo "== repos. every GitHub owner's repos, owner/name outside the main organization, cloned per owner"
sed -i.bak 's/^github_sources = false$/github_sources = true/' "$CHAUFFEUR_HOME/settings.toml"
sleep 1.5
c --json repos --refresh | python3 -c '
import sys, json
repos = {r["key"]: r for r in json.load(sys.stdin)["repos"]}
assert set(repos) == {"octocat/blog", "someorg/alpha", "alpha", "beta"}, repos
blog = repos["octocat/blog"]
assert (blog["name"], blog["owner"], blog["owner_is_org"], blog["private"], blog["local"], blog["clone_path"]) == ("blog", "octocat", False, True, False, None), blog
# The clone named alpha is not someorg/alpha'"'"'s: it stays, on this machine only.
assert repos["alpha"]["local"] and not repos["someorg/alpha"]["clone_path"], repos
'
if c new --name e2e-twice --repo alpha --repo someorg/alpha > "$T/twice.out" 2>&1; then exit 1; fi
grep -q "would share the folder alpha" "$T/twice.out"
c new --name e2e-owner --repo octocat/blog >/dev/null
test -d "$CHAUFFEUR_REPOS_DIR/octocat/blog/.git"
OWNER_WS=$(c --json show e2e-owner | python3 -c 'import sys,json; w=json.load(sys.stdin); assert [t["repo"] for t in w["worktrees"]] == ["blog"], w; print(w["path"])')
test -f "$OWNER_WS/blog/README.md"
c --json repos | python3 -c 'import sys,json; r={r["key"]: r for r in json.load(sys.stdin)["repos"]}["octocat/blog"]; assert r["clone_path"].endswith("/repos/octocat/blog") and r["last_used"], r'
c archive e2e-owner --force >/dev/null
echo "== repos. a short name GitHub alone knows resolves while nothing is cached (an upgrade empties it)"
sqlite3 "$CHAUFFEUR_HOME/chauffeur.db" "delete from github_repos"
c new --name e2e-upgrade --repo blog >/dev/null
c --json show e2e-upgrade | python3 -c 'import sys,json; w=json.load(sys.stdin); assert [t["repo"] for t in w["worktrees"]] == ["blog"], w'
c archive e2e-upgrade --force >/dev/null
echo "== repos. a repo created on GitHub is listed at once, refused twice, and a workspace clones it"
c repos create octocat/fresh --description "A new one" >/dev/null
test "$(cat "$T/created.log")" = "repo create octocat/fresh --add-readme --private --description A new one"
c --json repos | python3 -c 'import sys,json; r={r["key"]: r for r in json.load(sys.stdin)["repos"]}["octocat/fresh"]; assert r["private"] and not r["owner_is_org"] and r["description"] == "A new one", r'
if c repos create octocat/fresh > "$T/again.out" 2>&1; then exit 1; fi
grep -q "already exists" "$T/again.out"
test "$(wc -l < "$T/created.log")" -eq 1
c new --name e2e-fresh --repo octocat/fresh >/dev/null
test -d "$CHAUFFEUR_REPOS_DIR/octocat/fresh/.git"
c archive e2e-fresh --force >/dev/null
mv "$CHAUFFEUR_HOME/settings.toml.bak" "$CHAUFFEUR_HOME/settings.toml"
sleep 1.5
c new --name e2e-prs >/dev/null
for sub in sub-1 sub-2; do
  SUB=$(c --json worktree add --workspace e2e-prs --repo alpha --name $sub | python3 -c 'import sys,json; print(json.load(sys.stdin)["path"])')
  echo $sub > "$SUB/alpha/$sub.txt"
  git -C "$SUB/alpha" add -A
  git -C "$SUB/alpha" commit -q -m $sub
done
c --json prs e2e-prs | python3 -c '
import sys, json
prs = json.load(sys.stdin)["prs"]
subs = [(p["group"], p["number"], p["ahead"]) for p in prs if p["group"]]
assert subs == [("sub-1", 7, 1), ("sub-2", 8, 1)], prs
assert [p["repo"] for p in prs if p["group"] is None] == ["alpha", "beta"], prs
'
c prs e2e-prs | has "alpha (sub-2)"
echo "== checks. one command waits for the checks of the PR of the folder it runs in, and says what is left to do"
SUB=$(c --json show e2e-prs | python3 -c 'import sys,json; print(next(w["path"] for w in json.load(sys.stdin)["worktrees"] if w["group"] == "sub-1"))')
# A first job ends, the next one starts since, then both are over, as two readings in a row find them.
printf '%s\n' lint:SUCCESS "lint:SUCCESS test:" "lint:SUCCESS test:FAILURE" > "$T/checks"
if (cd "$SUB" && c checks --workspace e2e-prs --every 0) > "$T/checks.out"; then exit 1; fi
test "$(cat "$T/checks.out")" = "alpha #7 at 012345678: 1 of 2 checks failed: test"
test "$(grep -cx 7 "$T/readings")" -eq 4   # one more once they looked finished
# From the workspace's folder, every open one.
echo lint:SUCCESS > "$T/checks"
(cd "$SUB/../../.." && c checks --workspace e2e-prs --every 0) > "$T/checks.out"
test "$(sort "$T/checks.out")" = "$(for n in 5 7 8; do echo "alpha #$n at 012345678: its check passed"; done)"
echo conflict > "$T/checks"
if c checks --workspace e2e-prs --pr alpha:e2e/e2e-prs --every 0 > "$T/checks.out"; then exit 1; fi
test "$(cat "$T/checks.out")" = "alpha #5 at 012345678: no check starts on it; it conflicts with main, which keeps checks from starting: solve that first"
# No longer than asked for: what still runs is named, and the exit code says that it stopped waiting.
echo "lint:SUCCESS test:" > "$T/checks"
c checks --workspace e2e-prs --pr alpha:e2e/e2e-prs --timeout 0 > "$T/checks.out" && exit 1 || test $? -eq 2
test "$(cat "$T/checks.out")" = "alpha #5 at 012345678: still running: test"
rm "$T/checks"
test "$(c checks --workspace e2e-prs --pr alpha:e2e/e2e-prs)" = "alpha #5: it was merged"
if (cd "$SUB/../../../beta" && c checks --workspace e2e-prs) > "$T/checks.out"; then exit 1; fi
test "$(cat "$T/checks.out")" = "beta: no open pull request on e2e/e2e-prs"
# Both repos are on the workspace's branch, only alpha has a PR on it: merging beta's merges nothing.
if c merge e2e-prs --pr beta:e2e/e2e-prs > "$T/merge-beta.out"; then exit 1; fi
grep -q "beta has no open pull request on e2e/e2e-prs" "$T/merge-beta.out"
test ! -e "$T/merges.log"
c merge e2e-prs | has "alpha .*--sub-2 merged"
test "$(cat "$T/merges.log")" = "$(printf 'alpha 5 --squash\nalpha 7 --squash\nedit 8 --base main\nalpha 8 --squash')"
# An image an agent's answer names is served from the workspace, with the token; no other file is.
WS=$(c --json show e2e-prs | python3 -c 'import sys,json; w=json.load(sys.stdin); print(w["id"], w["path"])')
ID=${WS%% *}; WS_PATH=${WS#* }
python3 -c 'import zlib, struct, sys
def chunk(kind, data): return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
rows = b"".join(b"\x00" + b"\xff\x00\x00" * 8 for _ in range(8))
sys.stdout.buffer.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 8, 8, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))' > "$WS_PATH/alpha/pixel.png"
URL="http://127.0.0.1:$(python3 -c "import json; print(json.load(open('$CHAUFFEUR_HOME/daemon.json'))['port'])")/images/$ID"
TOKEN=$(cat "$CHAUFFEUR_HOME/token")
test "$(curl -s -o /dev/null -w '%{http_code} %{content_type}' "$URL?token=$TOKEN&path=alpha/pixel.png")" = "200 image/png"
test "$(curl -s -o /dev/null -w '%{http_code}' "$URL?token=$TOKEN&path=$WS_PATH/alpha/pixel.png")" = "200"
test "$(curl -s -o /dev/null -w '%{http_code}' "$URL?token=$TOKEN&path=alpha/README.md")" = "404"
test "$(curl -s -o /dev/null -w '%{http_code}' "$URL?path=alpha/pixel.png")" = "401"
# The notification sound: a file of the user's is served only while it is set, and only as audio.
SOUND_URL="${URL%/images/*}/sound"
test "$(curl -s -o /dev/null -w '%{http_code}' "$SOUND_URL?token=$TOKEN")" = "404"
printf 'RIFF\0\0\0\0WAVEfmt ' > "$T/ding.wav"
printf '\n[notifications]\nsound = "%s"\n' "$T/ding.wav" >> "$CHAUFFEUR_HOME/settings.toml"
sleep 1.5   # the daemon reads settings.toml again within a second
test "$(curl -s -o /dev/null -w '%{http_code} %{content_type}' "$SOUND_URL?token=$TOKEN")" = "200 audio/wav"
test "$(curl -s -o /dev/null -w '%{http_code}' "$SOUND_URL")" = "401"
# A variable exported in the login shell's profile since the daemon started: reloading the
# environment names it, never its value.
c env reload | has "Nothing changed"
echo 'export E2E_MCP_TOKEN=s3cr3t' > "$T/profile"
c env reload > "$T/reload.out"
grep -q "Added: E2E_MCP_TOKEN" "$T/reload.out"
if grep -q s3cr3t "$T/reload.out"; then exit 1; fi
c --json env reload | python3 -c '
import sys, json
r = json.load(sys.stdin)
assert r["added"] == [] and r["profile"] == "~/.profile" and r["shell"].endswith("/login-shell"), r'
echo "== security audit. the workspace follows a detached Codex Security scan and can open its report"
printf 'export HOME="%s/audit-home"\n' "$T" >> "$T/profile"
c env reload >/dev/null
python3 scripts/fixtures/codex-security.py "$T/audit-home" "$CHAUFFEUR_WORKSPACES_DIR/e2e-prs/alpha"
bun scripts/app-call.ts security_audit.list '{"workspace":"e2e-prs"}' | python3 -c '
import json,sys
current, previous = json.load(sys.stdin)
assert current["id"] == "current" and current["status"] == "running", current
assert current["progress"] == {"completed":1,"total":2,"unit":"passes"}, current
assert current["heartbeat_at"] and not current["has_report"] and not current["owner_chat"], current
assert previous["id"] == "previous" and previous["status"] == "completed" and previous["has_report"], previous'
bun scripts/app-call.ts security_audit.report '{"workspace":"e2e-prs","scan":"previous"}' | python3 -c 'import json,sys; assert json.load(sys.stdin).startswith("# Example audit report")'
refuses "security audit in this workspace" bun scripts/app-call.ts security_audit.report '{"workspace":"e2e-prs","scan":"outside"}'
refuses "security audit report" bun scripts/app-call.ts security_audit.report '{"workspace":"e2e-prs","scan":"current"}'
refuses "original Codex chat" bun scripts/app-call.ts security_audit.cancel '{"workspace":"e2e-prs","scan":"current"}'
refuses "already ended" bun scripts/app-call.ts security_audit.cancel '{"workspace":"e2e-prs","scan":"previous"}'
sed -i.bak '/^export HOME=/d' "$T/profile"
c env reload >/dev/null
c archive e2e-prs --force >/dev/null
# An exploration continues as a workspace only once what its commands left in its checkouts is
# discarded, on the user's say-so: refused with the files named, then --discard deletes them.
c new --explore --name e2e-look >/dev/null
LOOK="$CHAUFFEUR_WORKSPACES_DIR/e2e-look"
echo scribble >> "$LOOK/alpha/README.md"
mkdir -p "$LOOK/beta/.cache"
touch "$LOOK/beta/.cache/out"
if c promote e2e-look 2> "$T/promote.err"; then echo "promoted with leftovers"; exit 1; fi
# Creation timestamps and saved repo order can change the display order of leftovers.
python3 - "$T/promote.err" <<'PY_CHECK'
import pathlib, sys
message = pathlib.Path(sys.argv[1]).read_text()
print(message.strip())
assert "alpha: README.md" in message and "beta: .cache/" in message, message
PY_CHECK
grep -q -- "--discard" "$T/promote.err"
grep -q scribble "$LOOK/alpha/README.md"
test -e "$LOOK/beta/.cache/out"
c --json show e2e-look | python3 -c 'import sys,json; w=json.load(sys.stdin); assert w["explore"], w'
c promote e2e-look --discard | has e2e-look
test "$(cat "$LOOK/alpha/README.md")" = alpha
test ! -e "$LOOK/beta/.cache"
test "$(git -C "$LOOK/alpha" branch --show-current)" = e2e/e2e-look
c archive e2e-look --force >/dev/null

echo "== reactivation. an archived exploration comes back in its folder, on its base branch as it is now"
c new --explore --repo alpha --name e2e-back >/dev/null
BACK="$CHAUFFEUR_WORKSPACES_DIR/e2e-back"
c archive e2e-back --force >/dev/null
test ! -e "$BACK/alpha"
git clone -q "$T/origin/alpha.git" "$T/mover"
echo later > "$T/mover/later.txt"
git -C "$T/mover" add -A
git -C "$T/mover" commit -q -m "later work"
git -C "$T/mover" push -q origin HEAD:main
LATER=$(git -C "$T/mover" rev-parse HEAD)
c restore e2e-back | has "e2e-back"
c --json show e2e-back | python3 -c 'import sys,json; w=json.load(sys.stdin); assert w["state"] == "ready" and w["explore"], w'
test "$(git -C "$BACK/alpha" rev-parse HEAD)" = "$LATER"
c --json show e2e-back | python3 -c 'import sys,json; w=json.load(sys.stdin); assert w["port_count"] == 0, w'
c archive e2e-back --force >/dev/null

echo "== update. a newer release replaces the app the daemon runs from"
# A daemon built from source never offers one.
c --json update | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r["available"] is None and r["phase"] == "idle", r'
if [ "$(uname)" = Darwin ]; then
  mkdir -p "$T/image/Chauffeur.app/Contents/MacOS" "$T/staged" "$T/Applications/Chauffeur.app/Contents/MacOS"
  echo new > "$T/image/Chauffeur.app/Contents/MacOS/chauffeurd"
  echo old > "$T/Applications/Chauffeur.app/Contents/MacOS/chauffeurd"
  hdiutil create -quiet -format UDZO -srcfolder "$T/image" "$T/staged/$UPDATE_DMG"
  (cd "$T/staged" && shasum -a 256 "$UPDATE_DMG" > "$UPDATE_DMG.sha256")
  c daemon stop >/dev/null
  # The daemon passes for one run from $T/Applications/Chauffeur.app. GitHub does not answer yet:
  # whether a newer version is published is unknown, which is not being up to date.
  CHAUFFEUR_RELEASE_REPO=acme/chauffeur CHAUFFEUR_APP_BUNDLE="$T/Applications/Chauffeur.app" SHELL="$T/login-shell" c daemon start >/dev/null
  if c update > "$T/update.out"; then exit 1; fi
  grep -q "could not check for updates" "$T/update.out"
  # Published after the daemon's own look: `chauffeur update` asks GitHub again and sees it at once.
  mv "$T/staged" "$T/release"
  c update | has "Chauffeur 99.0.0 is available"
  c --json update --install | python3 -c 'import sys,json; r=json.load(sys.stdin); assert r["phase"] == "installed" and r["available"] == "99.0.0", r'
  test "$(cat "$T/Applications/Chauffeur.app/Contents/MacOS/chauffeurd")" = new
  test "$(ls -A "$T/Applications")" = Chauffeur.app
  test ! -e "$CHAUFFEUR_HOME/updates"
  c daemon stop >/dev/null
  SHELL="$T/login-shell" c daemon start >/dev/null
fi

echo "== ollama. local models are read from Ollama's folder, without starting it, and join Codex's catalog"
mkdir -p "$T/ollama-models/manifests/registry.ollama.ai/library/tiny"
echo '{"layers":[{"size":40},{"size":2}]}' > "$T/ollama-models/manifests/registry.ollama.ai/library/tiny/latest"
echo "export OLLAMA_MODELS=$T/ollama-models" >> "$T/profile"
c env reload >/dev/null
c --json ollama | python3 -c '
import sys,json; s=json.load(sys.stdin); print(s)
assert s["models"] == [{"name": "tiny", "size": 42}] and s["install"] and s["pulls"] == [], s'
c --json models | python3 -c '
import sys,json; agents={a["agent"]: a for a in json.load(sys.stdin)["agents"]}
local=[m for m in agents["codex"]["models"] if m["id"] == "ollama/tiny"]
assert local and local[0]["name"] == "tiny (local)", agents["codex"]'
c ollama | has "tiny"
refuses "is not a model name" c ollama pull "bad name"

# From inside a workspace or an agent's session, the daemon commands refuse to stop the default
# daemon (~/.chauffeur): the one the agent's own chats run on. This throwaway daemon passes for it
# under a HOME of its own; an explicit CHAUFFEUR_HOME of another folder is still stopped.
mkdir -p "$T/user" && ln -s "$T/home" "$T/user/.chauffeur"
echo "== claude-code. the import's dry run places a session on its live branch, changing nothing"
CC="$T/claude-code"
mkdir -p "$CC/claude/projects/-e2e"
git clone -q "$T/origin/alpha.git" "$CC/web"
git -C "$CC/web" remote set-url origin https://github.com/e2e/web.git
git -C "$CC/web" config "url.$T/origin/alpha.git.insteadOf" https://github.com/e2e/web.git
git -C "$CC/web" switch -q -c feat/cc
echo cc > "$CC/web/cc.txt" && git -C "$CC/web" add -A && git -C "$CC/web" commit -q -m cc
git -C "$CC/web" switch -q main
NOW=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
# A transcript as Claude Code writes it: <id> <title> <folder> <branch> <tool uses>, a prompt and
# the answer it chains to. Its id is one as Claude Code makes them: the agent sidecar reads no other.
cc_session() {
  local common="\"sessionId\":\"$1\",\"cwd\":\"$3\",\"gitBranch\":\"$4\",\"entrypoint\":\"cli\",\"version\":\"2.1.0\",\"userType\":\"external\",\"isSidechain\":false,\"timestamp\":\"$NOW\""
  {
    echo "{\"type\":\"ai-title\",\"aiTitle\":\"$2\"}"
    echo "{\"type\":\"user\",\"uuid\":\"$1-u\",\"parentUuid\":null,$common,\"message\":{\"role\":\"user\",\"content\":\"$2, please\"}}"
    echo "{\"type\":\"assistant\",\"uuid\":\"$1-a\",\"parentUuid\":\"$1-u\",$common,\"message\":{\"id\":\"msg_$1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-haiku-5-5\",\"content\":[{\"type\":\"text\",\"text\":\"On it.\"}$5],\"stop_reason\":\"end_turn\",\"stop_sequence\":null,\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}"
  } > "$CC/claude/projects/-e2e/$1.jsonl"
}
cc_edit() { echo ",{\"type\":\"tool_use\",\"id\":\"toolu_$(basename "$1" .txt)\",\"name\":\"Edit\",\"input\":{\"file_path\":\"$1\"}}"; }
cc_session 11111111-1111-4111-8111-111111111111 "E2E work" "$CC/web" feat/cc "$(cc_edit "$CC/web/cc.txt")"
cc_files() { (cd "$CC" && find . -type f -print0 | sort -z | xargs -0 shasum | shasum); }
cc_before=$(cc_files)
c import claude-code --dry-run --claude-dir "$CC/claude" > "$T/cc-plan"
has "E2E work  ($CC/web)  → feat/cc" < "$T/cc-plan"
has -x "  branch   feat/cc   feat/cc, e2e/web, 1 chat(s)" < "$T/cc-plan"
has -x "Dry run: nothing changed." < "$T/cc-plan"
[ "$(cc_files)" = "$cc_before" ] || { echo "the dry run changed Claude Code's files or the clone"; exit 1; }
echo "== claude-code. the import makes the workspaces, a parent with its children, the history, and runs once"
# An orchestration that wrote on two branches, each in a worktree; a session that wrote nothing
# (history); one still running in Claude Code (refused).
for b in o1 o2; do
  git -C "$CC/web" worktree add -q -b "feat/$b" "$CC/wt/$b" main
  echo "$b" > "$CC/wt/$b/$b.txt" && git -C "$CC/wt/$b" add -A && git -C "$CC/wt/$b" commit -q -m "$b"
done
cc_session 22222222-2222-4222-8222-222222222222 "E2E orchestration" "$CC/web" main \
  "$(cc_edit "$CC/wt/o1/o1.txt")$(cc_edit "$CC/wt/o2/o2.txt")"
cc_session 33333333-3333-4333-8333-333333333333 "E2E question" "$CC/web" main ""
cc_session 44444444-4444-4444-8444-444444444444 "E2E open" "$CC/web" main ""
mkdir -p "$CC/claude/sessions"
echo "{\"pid\":$$,\"sessionId\":\"44444444-4444-4444-8444-444444444444\"}" > "$CC/claude/sessions/$$.json"
# The import reads each session back from its copy through the agent sidecar: built from here.
(cd sidecar && bun run build >/dev/null)
# Branches to release, asked first: without --yes and nobody to answer, nothing is imported.
refuses "Pass --yes" c import claude-code --claude-dir "$CC/claude" </dev/null
git -C "$CC/wt/o1" symbolic-ref -q HEAD >/dev/null || { echo "feat/o1 was released without a yes"; exit 1; }
c --json import claude-code --yes --claude-dir "$CC/claude" > "$T/cc-import.json" ||
  { echo "the import failed:"; cat "$T/cc-import.json"; exit 1; }
python3 -c '
import sys, json
r = json.load(open(sys.argv[1]))
s = {s["title"]: s for s in r["sessions"]}
assert not r["dry_run"], r
for title in ("E2E work", "E2E orchestration", "E2E question"):
    assert s[title]["outcome"] == "imported", s[title]
assert s["E2E open"]["outcome"] == "running", s["E2E open"]
w = {w["name"]: w for w in r["workspaces"]}
assert w["feat/cc"]["outcome"] == "imported" and w["feat/cc"]["workspace"] == "feat-cc", w
parent = w["e2e-orchestration"]
assert parent["kind"] == "parent" and parent["outcome"] == "imported", parent
for b in ("feat/o1", "feat/o2"):
    assert w[b]["parent"] == "e2e-orchestration" and w[b]["outcome"] == "imported", w[b]
h = r["histories"][0]
assert h["sessions"] == ["33333333-3333-4333-8333-333333333333"] and h["workspace"], h
print(parent["workspace"], h["workspace"])' "$T/cc-import.json" > "$T/cc-made"
read -r CC_PARENT CC_HISTORY < "$T/cc-made"
c ls > "$T/cc-ls"
has "↳ feat-o1" < "$T/cc-ls"
has "↳ feat-o2" < "$T/cc-ls"
# <workspace> <session id> [--all]: a chat of the workspace resumes that session.
has_chat() {
  c --json chats ${3:-} "$1" | python3 -c '
import sys, json
chats = json.load(sys.stdin)["chats"]
assert any(c.get("agent_session_id") == sys.argv[1] for c in chats), chats' "$2"
}
has_chat "$CC_PARENT" 22222222-2222-4222-8222-222222222222
has_chat feat-cc 11111111-1111-4111-8111-111111111111
# The history's, a closed tab.
has_chat "$CC_HISTORY" 33333333-3333-4333-8333-333333333333 --all
# The worktrees the orchestration wrote in: released, on a detached HEAD.
if git -C "$CC/wt/o1" symbolic-ref -q HEAD; then echo "feat/o1 was not released"; exit 1; fi
# Again: nothing more.
c --json import claude-code --yes --claude-dir "$CC/claude" | python3 -c '
import sys, json
r = json.load(sys.stdin)
assert not [s for s in r["sessions"] if s["outcome"] == "imported"], r["sessions"]'
c ls > "$T/cc-ls-again"
cmp -s "$T/cc-ls" "$T/cc-ls-again" || { echo "a second import made something"; diff "$T/cc-ls" "$T/cc-ls-again"; exit 1; }
echo "== conductor. the import plans without changing anything, copies workspaces, and runs once"
mkdir -p "$T/conductor"
scripts/conductor-fixture.sh "$T/conductor"
CDB="$T/conductor/conductor.db"
LIMA="$T/conductor/workspaces/alpha/lima"
OSLO="$T/conductor/workspaces/alpha/oslo"
conductor_files() { (cd "$T/conductor" && find . -type f -print0 | sort -z | xargs -0 shasum | shasum); }
before=$(conductor_files)
c import conductor --dry-run --db "$CDB" > "$T/conductor-plan"
grep -q "variables, to your settings: API_TOKEN" "$T/conductor-plan"
grep -q "scripts typed in Conductor, to your settings: setup, run, run_mode" "$T/conductor-plan"
grep -q "^  Pricing filters   fix-1-pricing, fixture/alpha, 4 uncommitted file(s), 2 chat(s), branch released in Conductor$" "$T/conductor-plan"
grep -q "^  Linked work   feat/linked, fixture/alpha + fixture/beta" "$T/conductor-plan"
grep -q "^  (1 archived in Conductor, left out: --include-archived brings their chat history)$" "$T/conductor-plan"
if grep -q "Old work" "$T/conductor-plan"; then echo "an archived workspace was planned without --include-archived"; exit 1; fi
grep -q "^  Cloudy   skipped: a Conductor Cloud workspace: transfer it to local in Conductor" "$T/conductor-plan"
grep -q "^These Conductor workspaces will have their branch released:$" "$T/conductor-plan"
grep -q "^  Linked work       feat/linked$" "$T/conductor-plan"
grep -q "^Dry run: nothing changed.$" "$T/conductor-plan"
c --json import conductor --dry-run --include-archived --db "$CDB" > "$T/conductor-plan.json"
python3 -c '
import sys, json
r = json.load(open(sys.argv[1]))
w = {w["name"]: w for w in r["workspaces"]}
assert r["dry_run"] and w["Old work"]["outcome"] == "import" and w["Old work"]["archived"], r
assert w["Pricing filters"]["changes"] == 4 and w["Pricing filters"]["release"], w
assert r["repos"][0]["env"] == ["API_TOKEN"] and r["repos"][0]["clone"] == "conductor", r' "$T/conductor-plan.json"
if grep -rq "s3cret-fixture-value" "$T/conductor-plan" "$T/conductor-plan.json" "$CHAUFFEUR_HOME/settings.toml"; then
  echo "a variable's value was shown, or written before the import"; exit 1
fi
[ "$(conductor_files)" = "$before" ] || { echo "the dry run changed Conductor's files"; exit 1; }
# Without --yes and nobody to answer, nothing is imported.
refuses "Pass --yes" c import conductor --db "$CDB" </dev/null
[ "$(conductor_files)" = "$before" ] || { echo "a refused import changed Conductor's files"; exit 1; }
lima_files() { (cd "$LIMA" && find . -type f -print0 | sort -z | xargs -0 shasum | shasum); }
lima_before=$(lima_files)
LIMA_HEAD=$(git -C "$LIMA" rev-parse HEAD)
c --json import conductor --yes --db "$CDB" > "$T/conductor-done.json"
python3 -c '
import sys, json
r = json.load(open(sys.argv[1]))
w = {w["name"]: w for w in r["workspaces"]}
assert w["Pricing filters"]["outcome"] == "imported" and w["Pricing filters"]["workspace"] == "pricing-filters", w
assert w["Linked work"]["outcome"] == "imported" and w["Linked work"]["workspace"] == "linked-work", w
assert w["Cloudy"]["outcome"] == "skipped", w' "$T/conductor-done.json"
if grep -q "s3cret-fixture-value" "$T/conductor-done.json" "$CHAUFFEUR_HOME/logs/chauffeurd.log"; then echo "a variable's value was shown or logged"; exit 1; fi
# Copied on the same branch with the uncommitted and untracked changes; Conductor's copy detached
# on the same commit, its files untouched.
PF="$CHAUFFEUR_WORKSPACES_DIR/pricing-filters"
test "$(git -C "$PF/alpha" branch --show-current)" = fix-1-pricing
test "$(cat "$PF/alpha/README.md")" = "alpha, edited"
test "$(cat "$PF/alpha/staged.txt")" = staged
test "$(cat "$PF/alpha/notes/untracked.txt")" = untracked
test ! -e "$PF/alpha/old.txt"
if git -C "$LIMA" symbolic-ref -q HEAD; then echo "Conductor's lima still holds its branch"; exit 1; fi
test "$(git -C "$LIMA" rev-parse HEAD)" = "$LIMA_HEAD"
[ "$(lima_files)" = "$lima_before" ] || { echo "the import changed Conductor's worktree files"; exit 1; }
if git -C "$OSLO" symbolic-ref -q HEAD; then echo "Conductor's oslo still holds its branch"; exit 1; fi
# The /add-dir folder is a second repo, on the same branch.
c --json show linked-work | python3 -c 'import sys,json; w=json.load(sys.stdin); assert sorted(t["repo"] for t in w["worktrees"]) == ["alpha", "beta"] and w["branch"] == "feat/linked", w'
test "$(git -C "$CHAUFFEUR_WORKSPACES_DIR/linked-work/beta" branch --show-current)" = feat/linked
# The chats as Markdown (a cancelled message left out, an empty chat not written), the notes, and
# the agents told where they are.
grep -q "codename PAPAYA-42" "$PF/.chauffeur/conductor/Price filter.md"
grep -q "^- \*Bash\*: \`rg price\`$" "$PF/.chauffeur/conductor/Price filter.md"
if grep -q "never sent" "$PF/.chauffeur/conductor/Price filter.md"; then echo "a cancelled message was imported"; exit 1; fi
grep -q "^## Codex · 2026-10-03 09:01 UTC$" "$PF/.chauffeur/conductor/Review.md"
test ! -e "$PF/.chauffeur/conductor/Empty.md"
grep -q "Ship the price filter" "$PF/.chauffeur/conductor/context/plan.md"
grep -q "Its earlier chats are in \`.chauffeur/conductor/\`" "$PF/CLAUDE.md"
# The typed scripts and the variable in the user's settings, given to the repo's scripts. The
# function's status is that of the whole chain: under `set -e`, a failing `grep` before `&&` stops
# nothing, nor does any command of a function called before `||`.
S="$CHAUFFEUR_HOME/settings.toml"
typed_settings_kept() {
  grep -q "^\[repos.alpha.scripts\]$" "$S" &&
    grep -q '^setup = "echo conductor-setup > .conductor-setup-ran"$' "$S" &&
    grep -q '^run = "echo run"$' "$S" &&
    grep -q '^run_mode = "nonconcurrent"$' "$S" &&
    grep -q "^\[repos.alpha.env\]$" "$S" &&
    grep -q '^API_TOKEN = "s3cret-fixture-value"$' "$S"
}
typed_settings_kept || { echo "the import did not write the repo's typed settings"; exit 1; }
grep -q "^clone_roots = .*\"$T/conductor/clones\"" "$S"
# Saving the settings window's repos table, as the app does, keeps them.
bun scripts/app-call.ts settings.get '{}' | python3 -c 'import sys,json; print(json.dumps({"workspaces": {"repos": json.load(sys.stdin)["workspaces"]["repos"]}}))' > "$T/repos-table.json"
bun scripts/app-call.ts settings.set "$(cat "$T/repos-table.json")" >/dev/null
typed_settings_kept || { echo "saving the repos table erased a repo's typed settings"; exit 1; }
for _ in $(seq 1 100); do [ -e "$PF/alpha/.conductor-setup-ran" ] && break; sleep 0.1; done
test "$(cat "$PF/alpha/.conductor-setup-ran")" = conductor-setup
# Again, archived ones included: only the archived one is new, as an archived workspace with its chat.
c --json import conductor --yes --include-archived --db "$CDB" | python3 -c '
import sys, json
r = json.load(sys.stdin)
w = {w["name"]: w["outcome"] for w in r["workspaces"]}
assert w == {"Pricing filters": "already_imported", "Linked work": "already_imported", "Old work": "imported", "Cloudy": "skipped"}, w'
c --json show old-work | python3 -c 'import sys,json; w=json.load(sys.stdin); assert w["state"] == "archived", w'
grep -q "An old question" "$CHAUFFEUR_HOME/archive/old-work/conductor/Old chat.md"
c import conductor --yes --include-archived --db "$CDB" | has "^Old work: already imported, as old-work$"
# A Conductor whose schema this Chauffeur does not know: stopped before any change.
cp "$CDB" "$T/conductor-other.db"
sqlite3 "$T/conductor-other.db" "ALTER TABLE workspaces DROP COLUMN linked_directory_paths"
settings_before=$(shasum < "$CHAUFFEUR_HOME/settings.toml")
refuses "is not one this Chauffeur knows (no column workspaces.linked_directory_paths)" c import conductor --yes --db "$T/conductor-other.db"
test "$(shasum < "$CHAUFFEUR_HOME/settings.toml")" = "$settings_before"
c archive pricing-filters --force >/dev/null
c archive linked-work --force >/dev/null
outside() { env -u CHAUFFEUR_HOME -u CHAUFFEUR_WORKSPACE_ID -u CHAUFFEUR_WORKSPACE_PATH -u CLAUDECODE -u CODEX_THREAD_ID -u AI_AGENT HOME="$T/user" "$@"; }
if outside CHAUFFEUR_WORKSPACE_ID=01e2e "$BIN/chauffeur" daemon stop 2> "$T/refused.err"; then
  echo "daemon stop from a workspace stopped the default daemon"; exit 1
fi
grep -q "refusing to stop the Chauffeur daemon of $T/user/.chauffeur" "$T/refused.err"
grep -q "your own chats run on" "$T/refused.err"
grep -q "CHAUFFEUR_HOME=<temp dir> chauffeur daemon stop" "$T/refused.err"
if grep -q -- "--" "$T/refused.err"; then echo "the refusal names a flag: $(cat "$T/refused.err")"; exit 1; fi
# An agent's session that cleared the workspace's variables, and the default folder named outright.
if outside CLAUDECODE=1 CHAUFFEUR_HOME="$T/user/.chauffeur" "$BIN/chauffeur" daemon stop 2> "$T/refused.err"; then
  echo "daemon stop from an agent's session stopped the default daemon"; exit 1
fi
grep -q "(CLAUDECODE is set)" "$T/refused.err"
# (install and uninstall are left to the unit tests: should they go ahead, launchctl would act on
# the user's real LaunchAgent, whatever HOME says.)
c daemon status >/dev/null
# A throwaway daemon is stopped from a workspace, named by its CHAUFFEUR_HOME.
CHAUFFEUR_WORKSPACE_ID=01e2e CLAUDECODE=1 c daemon stop | has "chauffeurd stopped"
# Start, refused in a workspace, says so rather than that the daemon is not running.
if CHAUFFEUR_WORKSPACE_ID=01e2e c daemon start 2> "$T/refused.err"; then exit 1; fi
grep -q "refusing to start a daemon from inside a Chauffeur workspace" "$T/refused.err"
if grep -q "is not running" "$T/refused.err"; then cat "$T/refused.err"; exit 1; fi
# The user's override, which the refusal never names; and outside, the default daemon stops as before.
c daemon start >/dev/null
outside CHAUFFEUR_WORKSPACE_ID=01e2e "$BIN/chauffeur" daemon stop --real-daemon | has "chauffeurd stopped"
if c daemon status >/dev/null; then echo "the override did not stop the daemon"; exit 1; fi
c daemon start >/dev/null
outside "$BIN/chauffeur" daemon stop | has "chauffeurd stopped"
if c daemon status >/dev/null; then echo "daemon stop outside a workspace did not stop it"; exit 1; fi
echo "E2E CLI OK"
