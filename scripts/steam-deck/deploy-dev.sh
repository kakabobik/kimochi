#!/bin/sh
# Deploy a Linux x64 build from this branch to the separate Kimochi Dev Steam entry.
set -eu

if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
  echo "Usage: DECK=deck@host sh $0 /path/to/Kimochi_amd64.AppImage" >&2
  exit 2
fi

image=$(cd -- "$(dirname -- "$1")" && pwd)/$(basename -- "$1")
scripts=$(cd -- "$(dirname -- "$0")" && pwd)
deck=${DECK:-steamdeck}
digest=$(shasum -a 256 "$image" | cut -d ' ' -f 1)

remote() {
  ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no "$deck" "$@"
}

stage=$(remote 'set -eu; umask 077; mkdir -p "$HOME/.local/share/kimochi-dev"; mktemp -d "$HOME/.local/share/kimochi-dev/.incoming.XXXXXXXX"')
case "$stage" in
  /home/deck/.local/share/kimochi-dev/.incoming.*) ;;
  *) echo "Unexpected staging path: $stage" >&2; exit 1 ;;
esac
case "${stage##*/}" in
  *[!A-Za-z0-9.]*) echo "Invalid staging directory." >&2; exit 1 ;;
esac

cleanup() {
  remote "rm -f -- '$stage/Kimochi.AppImage' '$stage/launch-from-steam.sh' '$stage/launch-gaming-mode.sh'; rmdir -- '$stage'" </dev/null >/dev/null 2>&1 || :
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

scp -q -B -o StrictHostKeyChecking=yes -o UpdateHostKeys=no "$image" "$deck:$stage/Kimochi.AppImage"
scp -q -B -o StrictHostKeyChecking=yes -o UpdateHostKeys=no \
  "$scripts/launch-from-steam.sh" "$scripts/launch-gaming-mode.sh" "$deck:$stage/"

remote "sh -s -- '$stage' '$digest'" <<'REMOTE'
set -eu
stage=$1
digest=$2
base=$HOME/.local/share/kimochi-dev
entry=$HOME/.local/share/applications/dev.kimochi.app.test.desktop
release=$base/releases/$digest
umask 077

cd "$stage"
printf '%s  %s\n' "$digest" Kimochi.AppImage | sha256sum -c -
chmod 755 Kimochi.AppImage

# CLI paths should already point at the independent build identity before it is promoted.
export XDG_DATA_HOME=$base/profile/data XDG_CONFIG_HOME=$base/profile/config
export XDG_CACHE_HOME=$base/profile/cache XDG_STATE_HOME=$base/profile/state
export KIMOCHI_DECK_DEV=1
version=$(./Kimochi.AppImage --version)
paths=$(./Kimochi.AppImage settings path)
case "$paths" in
  *"$XDG_DATA_HOME/dev.kimochi.app.test/"*) ;;
  *) echo "The AppImage does not identify itself as the isolated dev build." >&2; exit 1 ;;
esac

mkdir -p "$base/releases" "$(dirname -- "$entry")"
# Keep the previous build on disk and serialize concurrent deployments.
(
  flock -x 9
  if [ ! -d "$release" ]; then
    mv -T -- "$stage" "$release"
  fi
  if [ ! -f "$base/launch.sh" ]; then
    cat > "$base/.launch.sh.new" <<'LAUNCH'
#!/bin/sh
set -eu
base=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
release=$(readlink -f -- "$base/current")
export XDG_DATA_HOME=$base/profile/data XDG_CONFIG_HOME=$base/profile/config
export XDG_CACHE_HOME=$base/profile/cache XDG_STATE_HOME=$base/profile/state
export KIMOCHI_DECK_DEV=1 PATH="$HOME/.local/bin:$PATH"
if [ "$#" -eq 0 ] && [ -S "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/gamescope-0" ]; then
  exec /bin/sh "$release/launch-from-steam.sh" "$release/Kimochi.AppImage"
fi
exec "$release/Kimochi.AppImage" "$@"
LAUNCH
    chmod 755 "$base/.launch.sh.new"
    mv -T -- "$base/.launch.sh.new" "$base/launch.sh"
  fi

  if [ ! -f "$entry" ]; then
    cat > "$base/.desktop.new" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Kimochi Dev
Exec=/bin/sh "$base/launch.sh"
Icon=kimochi
Terminal=false
Categories=Education;Languages;
DESKTOP
    chmod 644 "$base/.desktop.new"
    mv -T -- "$base/.desktop.new" "$entry"
  fi

  ln -sfn -- "releases/$digest" "$base/.current.new"
  mv -Tf -- "$base/.current.new" "$base/current"
  printf 'Deployed %s (%s)\n' "$version" "$digest"

  shortcut_exists() {
    find "$HOME/.local/share/Steam/userdata" -path '*/config/shortcuts.vdf' \
      -exec grep -aFl "$base/launch.sh" {} + 2>/dev/null | grep -q .
  }
  if ! shortcut_exists; then
    if ! pgrep -x steam >/dev/null; then
      echo "Steam is closed. Re-run this command with Steam open to register Kimochi Dev." >&2
      exit 1
    fi
    systemd-run --user --wait --collect --quiet -p RuntimeMaxSec=25 /usr/bin/steamos-add-to-steam "$entry"
    for attempt in 1 2 3 4 5 6 7 8 9 10; do
      shortcut_exists && break
      sleep 1
    done
    shortcut_exists || { echo "Steam has not saved the Kimochi Dev shortcut yet." >&2; exit 1; }
  fi
  echo "Steam shortcut: Kimochi Dev"
) 9>"$base/deploy.lock"
REMOTE
