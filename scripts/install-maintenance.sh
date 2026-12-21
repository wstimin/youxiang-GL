#!/bin/sh
# Run in the deployment directory. The web and worker containers never receive Docker access.
set -eu
umask 077
mode=${1:-linux}
case "$mode" in linux|1panel|baota) ;; *) exit 2 ;; esac
root=$(pwd -P)
case "$root" in *[!a-zA-Z0-9_./-]*) echo "Unsupported installation path" >&2; exit 1 ;; esac
src=$(dirname "$0")
unit=codemail-maintenance
if [ "$root" != /opt/icloud-hq ]; then
  unit="$unit-$(printf '%s' "$root" | sha256sum | cut -c1-16)"
fi
[ "$(id -u)" = 0 ] && [ -d /run/systemd/system ] || { echo 'Requires root and systemd' >&2; exit 1; }
if [ "${2:-}" = uninstall ]; then
  systemctl disable --now "$unit.timer" || true
  rm -f "/etc/systemd/system/$unit.timer" "/etc/systemd/system/$unit.service"
  systemctl daemon-reload
  exit 0
fi
[ "$(stat -c %u "$root")" = 0 ] && [ -z "$(find "$root" -maxdepth 0 -perm /022 -print)" ] || {
  echo "The deployment directory must be owned by root and not writable by group or others" >&2; exit 1;
}
command -v flock >/dev/null
docker compose version >/dev/null
lib=/usr/local/lib/codemail
install -d -m 700 "$lib"
node=/usr/bin/node
valid_node() { "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' 2>/dev/null; }
if ! valid_node "$node"; then
  node="$lib/node"
  if ! valid_node "$node"; then
    # Extract a native executable; no extra daemon or global package manager.
    cid=$(docker create node:22-bookworm-slim)
    trap 'docker rm "$cid" >/dev/null' EXIT
    docker cp "$cid:/usr/local/bin/node" "$lib/node.new"
    chmod 700 "$lib/node.new"
    valid_node "$lib/node.new" || { echo "Install Node.js 20+ at /usr/bin/node and retry" >&2; exit 1; }
    mv "$lib/node.new" "$node"
  fi
fi
install -m 700 "$src/maintenance.cjs" "$lib/$unit.cjs"
channel=stable
if [ -f approved-release.json ] || [ "${CODEMAIL_CHANNEL:-stable}" = manual ]; then channel=manual; fi
sed -e "s|^WorkingDirectory=.*|WorkingDirectory=$root|" \
    -e "s|^ExecStart=.*|ExecStart=/usr/bin/flock -n /run/$unit.lock $node $lib/$unit.cjs|" \
    -e "/^UMask=/a Environment=CODEMAIL_MODE=$mode CODEMAIL_CHANNEL=$channel" \
    "$src/codemail-maintenance.service" > "/etc/systemd/system/$unit.service"
install -m 644 "$src/codemail-maintenance.timer" "/etc/systemd/system/$unit.timer"
systemctl daemon-reload
systemctl enable --now "$unit.timer"
echo "Updater enabled: $unit.timer ($channel)"
