#!/usr/bin/env bash
# Chauffeur Staging: a second Chauffeur, built from this checkout and installed beside the user's
# own on the same Mac, to try a version before it is published (docs/packaging-macos.md).
#
#   scripts/staging-app.sh             builds and installs ~/Applications/Chauffeur Staging.app; one
#                                      already there is replaced and keeps its data
#   scripts/staging-app.sh --open      the same, then opens it in the background
#   scripts/staging-app.sh --dry-run   says what it would do, and changes nothing
#   scripts/staging-app.sh --remove    removes it and, once you confirm, its data
#
# Nothing it uses is the installed Chauffeur's. Its folders, ports and tools are compiled into the
# app (app/src-tauri/src/own_env.rs). Its daemon and CLI are in Contents/Helpers: beside the app's
# program, as in the disk image, they would make it link that CLI into ~/.local/bin, replace a
# daemon of another build and look for updates.
set -euo pipefail
cd "$(dirname "$0")/.."

NAME="Chauffeur Staging"
IDENTIFIER=com.askdialog.chauffeur.staging
APP="$HOME/Applications/$NAME.app"
STATE="$HOME/.chauffeur-staging"
FOLDER="$HOME/chauffeur-staging"
CLI="$STATE/cli/chauffeur"
# Short: Claude Code gives up a temporary folder whose path is too long (explore_tmp.rs).
TEMP="/tmp/chauffeur-s$(id -u)"
OWN_ENV="CHAUFFEUR_HOME=$STATE
CHAUFFEUR_WORKSPACES_DIR=$FOLDER/workspaces
CHAUFFEUR_REPOS_DIR=$FOLDER/repos
CHAUFFEUR_TMP_DIR=$TEMP
CHAUFFEUR_CLI=$CLI
CHAUFFEUR_MOBILE_HOST_PORT=47835
CHAUFFEUR_PAIRING_PAGE_PORT=47835"
# What the app, its daemon and the build leave on disk.
DATA=(
  "$STATE" "$FOLDER" "$TEMP"
  "$HOME/Library/Application Support/$IDENTIFIER" "$HOME/Library/Caches/$IDENTIFIER"
  "$HOME/Library/HTTPStorages/$IDENTIFIER" "$HOME/Library/HTTPStorages/$IDENTIFIER.binarycookies"
  "$HOME/Library/Preferences/$IDENTIFIER.plist" "$HOME/Library/WebKit/$IDENTIFIER"
  "$HOME/Library/Saved Application State/$IDENTIFIER.savedState"
  "$PWD/target/staging" "$PWD/target/staging-app"
)

fail() { echo "staging-app.sh: $1" >&2; exit 1; }

# The installed Chauffeur's running daemon, its CLI's link, and the app that opens chauffeur://
# links: compared before and after, since nothing here may change them.
installed_chauffeur() {
  cat "$HOME/.chauffeur/daemon.json" 2>/dev/null || echo "no daemon"
  echo
  readlink "$HOME/.local/bin/chauffeur" || echo "no CLI link"
  osascript -l JavaScript -e 'ObjC.import("AppKit");
    const url = $.NSURL.URLWithString("chauffeur://open");
    const app = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(url);
    app.isNil() ? "no app opens its links" : app.path.js'
}

# Whether a program of the app runs, found by its path, which only Chauffeur Staging's has.
runs() { pgrep -qf "^$APP/Contents/$1"; }

ends() {
  local _
  for _ in $(seq 150); do
    runs "$1" || return 0
    sleep 0.2
  done
  return 1
}

# Quits the app as ⌘Q does, then stops the daemon, which closing the app leaves running.
stop() {
  if runs MacOS/; then
    osascript -l JavaScript -e "ObjC.import('AppKit');
      \$.NSRunningApplication.runningApplicationsWithBundleIdentifier('$IDENTIFIER').js.forEach((app) => app.terminate)" >/dev/null
    ends MacOS/ || fail "$NAME does not quit: quit it (⌘Q), then run this again."
  fi
  if runs Helpers/chauffeurd; then
    pkill -f "^$APP/Contents/Helpers/chauffeurd\$"
    ends Helpers/ || fail "$NAME's daemon does not stop: see $STATE/logs/chauffeurd.log."
  fi
}

# The app's icon under a yellow band, at every size of an .icns.
draw_icon() {
  local out=$1 size
  osascript -l JavaScript - "$PWD/app/src-tauri/icons/source.png" "$out/icon.png" <<'JS'
ObjC.import("AppKit");
function run([source, out]) {
  const size = 1024;
  const bitmap = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, size, size, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap));
  $.NSImage.alloc.initWithContentsOfFile(source).drawInRect($.NSMakeRect(0, 0, size, size));
  $.NSColor.colorWithSRGBRedGreenBlueAlpha(1, 0.8, 0, 1).set;
  // Atop: only over the icon's tile, whose rounded corners stay.
  $.NSRectFillUsingOperation($.NSMakeRect(0, 0, size, 340), $.NSCompositingOperationSourceAtop);
  const label = $("STAGING");
  const style = $({ NSFont: $.NSFont.systemFontOfSizeWeight(150, 0.56), NSColor: $.NSColor.blackColor });
  const box = label.sizeWithAttributes(style);
  label.drawAtPointWithAttributes($.NSMakePoint((size - box.width) / 2, 220 - box.height / 2), style);
  bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).writeToFileAtomically(out, true);
}
JS
  mkdir -p "$out/icon.iconset"
  for size in 16 32 128 256 512; do
    sips -z $size $size "$out/icon.png" --out "$out/icon.iconset/icon_${size}x$size.png"
    sips -z $((size * 2)) $((size * 2)) "$out/icon.png" --out "$out/icon.iconset/icon_${size}x$size@2x.png"
  done >/dev/null
  iconutil -c icns "$out/icon.iconset" -o "$out/icon.icns"
}

# Leaves the signed app in target/staging/bundle/macos.
build() {
  local out="$PWD/target/staging-app" bundle="target/staging/bundle/macos/$NAME.app" program
  DAEMON_PACKAGE=chauffeurd
  DAEMON_BINARY=chauffeurd
  if [[ -f distribution/build-env.sh ]]; then
    # shellcheck source=/dev/null
    source distribution/build-env.sh
  fi
  # Neither updates nor error reports, whatever a distribution compiles in.
  export CHAUFFEUR_RELEASE_REPO='' CHAUFFEUR_SENTRY_DSN=''
  export CHAUFFEUR_BUILD=$BUILD CHAUFFEUR_STAGING_ENV=$OWN_ENV
  # Whatever folder this shell builds in: see the refusal of a linked target, below.
  export CARGO_TARGET_DIR="$PWD/target" CARGO_BUILD_BUILD_DIR="$PWD/target"
  # The disk image's code (no debug assertions), compiled to be rebuilt often: incremental, without
  # LTO. Here rather than in Cargo.toml, which a distribution replaces with its own.
  export CARGO_PROFILE_STAGING_INHERITS=release CARGO_PROFILE_STAGING_OPT_LEVEL=1 \
    CARGO_PROFILE_STAGING_LTO=off CARGO_PROFILE_STAGING_CODEGEN_UNITS=256 \
    CARGO_PROFILE_STAGING_INCREMENTAL=true CARGO_PROFILE_STAGING_STRIP=false
  # As Tauri sets it for the app: without it here, each build would compile rustls and reqwest twice.
  export MACOSX_DEPLOYMENT_TARGET=10.13

  mkdir -p "$out"
  draw_icon "$out"
  # The disk image's settings under another name, identifier, title and icon, and no links: both the
  # plugin's and those of app/src-tauri/Info.plist.
  plutil -create xml1 "$out/Info.plist"
  plutil -insert CFBundleURLTypes -array "$out/Info.plist"
  NAME=$NAME IDENTIFIER=$IDENTIFIER TITLE=$TITLE OUT=$out bun -e '
    const { NAME, IDENTIFIER, TITLE, OUT } = process.env;
    const { app } = await Bun.file("app/src-tauri/tauri.conf.json").json();
    await Bun.write(`${OUT}/tauri.conf.json`, JSON.stringify({
      productName: NAME,
      identifier: IDENTIFIER,
      app: { windows: app.windows.map((window) => ({ ...window, title: TITLE })) },
      plugins: { "deep-link": null },
      bundle: { icon: [`${OUT}/icon.icns`, `${OUT}/icon.png`], macOS: { infoPlist: `${OUT}/Info.plist` } },
    }));'

  cargo build --profile staging -p "$DAEMON_PACKAGE" -p chauffeur-cli -p chauffeur-dictation
  (cd sidecar && bun install --frozen-lockfile && bun run build)
  (cd relay && bun install --frozen-lockfile && bun run build:host)
  (cd packages/remote && bun install --frozen-lockfile)
  (cd app && bun install --frozen-lockfile &&
    bunx tauri build --config "$out/tauri.conf.json" --bundles app --no-sign -- --profile staging)

  mkdir -p "$bundle/Contents/Helpers"
  cp target/staging/chauffeur sidecar/dist/chauffeur-sidecar relay/dist/chauffeur-mobile-host "$bundle/Contents/Helpers/"
  cp "target/staging/$DAEMON_BINARY" "$bundle/Contents/Helpers/chauffeurd"
  scripts/package-dictation.sh "$bundle/Contents/Helpers" staging
  # Ad hoc, the programs before the app whose signature seals them.
  for program in "$bundle/Contents/Helpers"/* "$bundle"; do codesign --force --sign - "$program"; done
  codesign --verify --deep --strict "$bundle"
  if plutil -extract CFBundleURLTypes.0 raw -o - "$bundle/Contents/Info.plist" &>/dev/null; then
    fail "not installed: the app built claims the installed Chauffeur's links. Its Info.plist should have no CFBundleURLTypes."
  fi
}

write_commands() {
  mkdir -p "$(dirname "$CLI")" "$STATE/bin"
  # Where the app looks for a daemon that is not beside it. Not $CHAUFFEURD, which its agents would
  # inherit: a `chauffeur` they build would start this daemon instead of the one they built. On its
  # own folders too when it is run by hand.
  {
    echo "#!/bin/sh"
    sed "s/.*/export '&'/" <<<"$OWN_ENV"
    echo "exec '$APP/Contents/Helpers/chauffeurd' \"\$@\""
  } > "$STATE/bin/chauffeurd"
  # Its CLI, for its agents and terminals (CHAUFFEUR_CLI) and for yours.
  {
    echo "#!/bin/sh"
    echo "# $NAME's CLI, written by scripts/staging-app.sh: on its own folders, wherever it is run."
    echo "home='$STATE'"
    cat <<'SH'
# In a workspace of the installed Chauffeur, the environment names that one's folders and workspace.
if [ "${CHAUFFEUR_HOME:-}" != "$home" ]; then
  for name in $(env | sed -n 's/^\(CHAUFFEUR[A-Z0-9_]*\)=.*/\1/p'); do unset "$name"; done
fi
SH
    sed "s/.*/export '&'/" <<<"$OWN_ENV"
    echo "exec '$APP/Contents/Helpers/chauffeur' \"\$@\""
  } > "$CLI"
  chmod +x "$CLI" "$STATE/bin/chauffeurd"
}

# Of the installed Chauffeur's settings, it takes the organization and the repos a workspace starts
# with, nothing else.
first_settings() {
  echo "# $NAME's settings, written once by scripts/staging-app.sh: change them as you like."
  INSTALLED="$HOME/.chauffeur/settings.toml" bun -e '
    const file = Bun.file(process.env.INSTALLED);
    const installed = (await file.exists()) ? Bun.TOML.parse(await file.text()) : {};
    for (const key of ["github_org", "default_repos"])
      if (key in installed) console.log(`${key} = ${JSON.stringify(installed[key])}`);'
  cat <<'TOML'
# Not "staging": in a repo that has a branch of that name, git refuses staging/<workspace>.
branch_prefix = "chauffeur-staging"
# It clones what it needs in its own folder, and adds no worktree to your clones.
clone_roots = []
# The installed Chauffeur's start at 41000 and go up.
port_range_start = 35000
daemon_port = 47834
# It would move real tickets.
linear_enabled = false
# What it would note in its clones' memory: a model call a night, and folders in ~/.claude that
# removing it could not tell from yours.
clone_claude_memory_writes = false
# Both Chauffeurs run the same Codex: the installed one updates it.
codex_auto_update = false

[daily_review]
enabled = false

# Its model is a 600 MB download.
[search]
semantic = false
TOML
}

install() {
  # What can fail comes first, while the app already there still works: without its settings, the new
  # one would start on the installed Chauffeur's defaults.
  mkdir -p "$HOME/Applications" "$STATE"
  if [[ ! -f $STATE/settings.toml ]]; then
    first_settings > "$STATE/settings.toml.new"
    mv "$STATE/settings.toml.new" "$STATE/settings.toml"
  fi
  write_commands
  stop
  rm -rf "$APP"
  mv "target/staging/bundle/macos/$NAME.app" "$APP"
}

# In the background, since you do something else by the end of a build, and without this shell's
# environment: `open` passes it on, and an agent's would reach its agents.
open_app() {
  local _
  env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin open -g "$APP"
  for _ in $(seq 150); do
    if runs Helpers/chauffeurd && [[ -S $STATE/chauffeurd.sock ]]; then return; fi
    sleep 0.2
  done
  fail "$NAME opened, but its daemon does not answer: see $STATE/logs/chauffeurd.log."
}

remove() {
  local present=() path workspace answer=''
  for path in "${DATA[@]}"; do [[ ! -e $path ]] || present+=("$path"); done
  if [[ ${#present[@]} -gt 0 ]]; then
    echo "$NAME's data, with the work its workspaces have not pushed:"
    du -sh "${present[@]}"
    read -r -p "Delete it too? [y/N] " answer || true
  fi
  if [[ $answer == [yY]* && -x $CLI && -d $APP ]]; then
    # Archiving ends what a workspace runs, which stopping the daemon does not.
    for workspace in "$FOLDER"/workspaces/*/; do
      [[ ! -d $workspace ]] || "$CLI" archive "$(basename "$workspace")" --force ||
        fail "nothing deleted: $(basename "$workspace") could not be archived, and may still run something. Archive it in $NAME, then run this again."
    done
  fi
  stop
  rm -rf "$APP"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$APP" 2>/dev/null || true
  if [[ $answer != [yY]* ]]; then
    echo "Removed $APP. Its data stays, for the next time you install it."
    return
  fi
  # Through `defaults` first: the system would write the preferences back from its cache.
  defaults delete "$IDENTIFIER" 2>/dev/null || true
  rm -rf "${DATA[@]}"
  scripts/forget-transcripts.sh "$FOLDER/workspaces"
  scripts/forget-transcripts.sh "$FOLDER/repos"
  echo "Removed $APP and its data."
}

case "$*" in
  "" | --open | --dry-run | --remove) ;;
  *) echo "usage: scripts/staging-app.sh [--open | --dry-run | --remove]" >&2; exit 2 ;;
esac
[[ $(uname) == Darwin ]] || fail "$NAME is a macOS app; on Linux, give scripts/install.sh a CHAUFFEUR_HOME of its own."
# Cargo knows a crate by its path in the checkout: in a folder several checkouts build in, it can take
# another's code for this one's.
[[ ! -L target ]] || fail "target is a link, maybe to a folder other checkouts build in: remove the link, then run this again."
# A link there, to the installed Chauffeur's folders say, would have all this act on them.
for path in "$APP" "$STATE" "$STATE/bin" "$STATE/cli" "$CLI" "$FOLDER" "$FOLDER/workspaces" "$FOLDER/repos"; do
  [[ ! -L $path ]] || fail "$path is a link: $NAME only has folders of its own. Remove the link, then run this again."
done
[[ ${CHAUFFEUR_HOME:-} != "$STATE" ]] || fail "this stops $NAME, where you are running it: run it from another terminal."

COMMIT=$(git rev-parse --short HEAD)
MODIFIED=$([[ -z $(git status --porcelain) ]] || echo 1)
BUILD="$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)+$COMMIT${MODIFIED:+.dirty}"
BRANCH=$(git branch --show-current)
TITLE="$NAME · ${BRANCH:-no branch} · $COMMIT${MODIFIED:+ with uncommitted changes}"

if [[ ${1:-} == --dry-run ]]; then
  echo "Would build \"$TITLE\" and install it as $APP$([[ ! -d $APP ]] || echo ", over the one there"), with:"
  sed 's/^/  /' <<<"$OWN_ENV"
  if [[ -f $STATE/settings.toml ]]; then
    echo "and its settings as they are, in $STATE/settings.toml."
  else
    echo "and these first settings, in $STATE/settings.toml:"
    first_settings | sed 's/^/  /'
  fi
  echo "The installed Chauffeur, which stays as it is:"
  installed_chauffeur | sed 's/^/  /'
  exit
fi

[[ ${1:-} == --remove ]] || build
before=$(installed_chauffeur)
if [[ ${1:-} == --remove ]]; then
  remove
else
  install
  echo "Installed \"$TITLE\": open $NAME from ~/Applications, or use its CLI, $CLI."
  [[ ${1:-} != --open ]] || open_app
fi
[[ $(installed_chauffeur) == "$before" ]] ||
  fail "the installed Chauffeur changed meanwhile, its daemon, its CLI's link or the app that opens its links: check it. It was: $before"
echo "The installed Chauffeur is as it was."
