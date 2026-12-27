#!/usr/bin/env bash
# Installs and removes Chauffeur Staging in a throwaway home that holds an installed Chauffeur, with
# fake compilers: that Chauffeur stays as it is, and Staging's own settings are written once. Builds,
# opens and signs nothing. macOS only, as staging-app.sh is.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
test_dir=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$test_dir"' EXIT
home="$test_dir/home"
app="$home/Applications/Chauffeur Staging.app"
state="$home/.chauffeur-staging"
settings="$state/settings.toml"
fail() { cat "$test_dir/output" 2>/dev/null; echo "$1" >&2; exit 1; }

# The checkout, reduced to what the script reads.
checkout="$test_dir/checkout"
mkdir -p "$checkout"/{scripts,sidecar,relay,packages/remote,app/src-tauri/icons}
cp "$repo"/scripts/{staging-app,forget-transcripts}.sh "$checkout/scripts/"
cp "$repo/app/src-tauri/tauri.conf.json" "$checkout/app/src-tauri/"
cp "$repo/app/src-tauri/icons/source.png" "$checkout/app/src-tauri/icons/"
printf 'version = "1.2.3"\n' > "$checkout/Cargo.toml"
printf 'target\ndist\n' > "$checkout/.gitignore"
git -C "$checkout" init -q -b next
git -C "$checkout" add -A
git -C "$checkout" -c user.name=t -c user.email=t@t commit -q -m init

mkdir -p "$test_dir/bin"
fake() { printf '#!/bin/bash\n%s\n' "$2" > "$test_dir/bin/$1"; chmod +x "$test_dir/bin/$1"; }
# Its CLI, compiled: says what it is asked, and on which home.
# shellcheck disable=SC2016 # expanded by the fakes, when they run
fake cargo 'out="${CARGO_TARGET_DIR:-target}/staging"
mkdir -p "$out"
printf "#!/bin/sh\n" > "$out/chauffeurd"
printf "#!/bin/sh\necho \"\$CHAUFFEUR_HOME \${CHAUFFEUR_WORKSPACE_ID:-no workspace}: \$*\"\n" > "$out/chauffeur"
chmod +x "$out"/chauffeur*'
# shellcheck disable=SC2016
fake bun "case \$1 in
  -e) exec '$(command -v bun)' \"\$@\" ;;
  run) mkdir -p dist; touch dist/chauffeur-sidecar dist/chauffeur-mobile-host ;;
esac"
# shellcheck disable=SC2016
fake bunx 'app="${CARGO_TARGET_DIR:-../target}/staging/bundle/macos/Chauffeur Staging.app/Contents"
mkdir -p "$app/MacOS" && touch "$app/MacOS/chauffeur-app" && plutil -create xml1 "$app/Info.plist"'
fake codesign 'exit 0'
# Never the user's own: their preferences, their screen, their temporary folder.
fake defaults 'exit 0'
# shellcheck disable=SC2016
fake osascript '[[ $3 != - ]] || cp "$4" "$5"'
fake id "echo t$$"

# The installed Chauffeur, and what belongs to it around.
mkdir -p "$home"/{.chauffeur,.local/bin,chauffeur/workspaces/mine,Applications/Chauffeur.app/Contents/MacOS}
mkdir -p "$home/Library/WebKit/com.askdialog.chauffeur" "$home/.claude/projects"
echo '{"pid": 1, "port": 47833}' > "$home/.chauffeur/daemon.json"
printf 'github_org = "acme"\ndefault_repos = ["web", "api"]\n[repos.web.env]\nKEY = "secret"\n' > "$home/.chauffeur/settings.toml"
echo notes > "$home/chauffeur/workspaces/mine/notes.md"
echo program > "$home/Applications/Chauffeur.app/Contents/MacOS/chauffeur"
echo storage > "$home/Library/WebKit/com.askdialog.chauffeur/storage"
ln -s "$home/Applications/Chauffeur.app/Contents/MacOS/chauffeur" "$home/.local/bin/chauffeur"
# A chat's transcript, where Claude Code keeps those of the folder $1.
transcript() {
  local folder="$home/.claude/projects/${1//[^A-Za-z0-9]/-}"
  mkdir -p "$folder"
  echo "{\"cwd\":\"$1\"}" > "$folder/chat.jsonl"
}
transcript "$home/chauffeur/workspaces/mine"

# Every file of the home with its content, but Staging's.
others() { (cd "$home" && find . \( -type f -o -type l \) ! -ipath '*staging*' -exec ls -ld {} + -exec cksum {} + 2>/dev/null) || true; }
# Run from a shell that builds every checkout in one folder, where cargo can mix up their crates.
shared="$test_dir/shared"
staging() {
  env HOME="$home" PATH="$test_dir/bin:$PATH" CARGO_TARGET_DIR="$shared" \
    bash "$checkout/scripts/staging-app.sh" "$@" > "$test_dir/output" 2>&1
}
installed=$(others)
untouched() { [[ $(others) == "$installed" ]] || fail "$1 changed the installed Chauffeur."; }

staging --dry-run || fail "The dry run should succeed."
[[ -z $(find "$test_dir" -ipath '*staging*' ! -name '*staging-app.sh') ]] || fail "The dry run should write nothing."
untouched "The dry run"

mkdir "$shared"
ln -s "$shared" "$checkout/target"
! staging || fail "With target linked to a shared folder, it should refuse to build."
rm -r "$checkout/target" "$shared"

ln -s "$home/.chauffeur" "$state"
for action in --dry-run --remove ""; do
  ! staging $action <<< y || fail "With its state folder linked to the installed Chauffeur's, it should refuse ${action:-to install}."
done
untouched "Refusing a link"
rm "$state"

staging || fail "Installing should succeed."
[[ -d $app ]] || fail "Chauffeur Staging should be in ~/Applications."
[[ ! -e $shared ]] || fail "It should build in its checkout, not in the shared folder."
untouched "Installing"
grep -qx 'github_org = "acme"' "$settings" && grep -qx 'default_repos = \["web","api"\]' "$settings" ||
  fail "The first settings should have the installed Chauffeur's organization and default repos."
! grep -q secret "$settings" || fail "The first settings should have nothing else of the installed Chauffeur's."

grep -q "^export 'CHAUFFEUR_HOME=$state'$" "$state/bin/chauffeurd" || fail "Run by hand, its daemon should be on its own folders."

cli() { env CHAUFFEUR_HOME="$home/.chauffeur" CHAUFFEUR_WORKSPACE_ID=mine "$state/cli/chauffeur" "$@"; }
[[ $(cli ls) == "$state no workspace: ls" ]] ||
  fail "Run in a workspace of the installed Chauffeur, the CLI should act on Staging, not $(cli ls)."

echo 'branch_prefix = "changed"' > "$settings"
staging || fail "Installing again should succeed."
[[ $(cat "$settings") == 'branch_prefix = "changed"' ]] || fail "Installing again should keep the settings."

staging --remove <<< n || fail "Removing the app alone should succeed."
[[ ! -d $app && -f $settings ]] || fail "Without your consent, removing should take the app and keep its data."
untouched "Removing the app"

staging || fail "Installing after a removal should succeed."
mkdir -p "$home/chauffeur-staging/workspaces/try"

# Settings it cannot read stop it before the app already there is touched.
mv "$settings" "$settings.kept"
mv "$home/.chauffeur/settings.toml" "$test_dir/installed.toml"
echo 'github_org = ' > "$home/.chauffeur/settings.toml"
! staging || fail "With settings it cannot read, installing should fail."
[[ -d $app ]] || fail "An install that fails should leave the app already there."
mv "$test_dir/installed.toml" "$home/.chauffeur/settings.toml"
mv "$settings.kept" "$settings"

# A workspace that cannot be archived may still run something: its data stays.
fake_cli="$app/Contents/Helpers/chauffeur"
cp "$fake_cli" "$test_dir/cli"
printf '#!/bin/sh\nexit 1\n' > "$fake_cli"
! staging --remove <<< y || fail "Without archiving its workspaces, removing should fail."
[[ -d $app && -d $home/chauffeur-staging/workspaces/try ]] || fail "A removal that fails should delete nothing."
cp "$test_dir/cli" "$fake_cli"
transcript "$home/chauffeur-staging/workspaces/try"
staging --remove <<< y || fail "Removing everything should succeed."
grep -q "^$state no workspace: archive try --force$" "$test_dir/output" || fail "Removing should archive the workspaces."
[[ -z $(find "$home" "$checkout/target" -ipath '*staging*') ]] || fail "Left behind: $(find "$home" "$checkout/target" -ipath '*staging*')"
untouched "Removing everything"

echo "Chauffeur Staging OK (the installed Chauffeur untouched; settings written once; removed whole)"
