#!/bin/sh
# Makes this Linux computer a slave of verusProxy: phones on its USB ports mine and are managed over the cable.
# For Debian and Ubuntu, on a PC or a Raspberry Pi. The proxy prints the whole command:
#   node deploy/usb-slave.js add NAME
# Running it again repairs or renames the slave. To undo:
#   curl -fsS http://PROXY:8080/slave/install.sh | sudo sh -s -- remove
set -eu

APP=/var/lib/verus-slave/app
CONF=/etc/verus-slave.json
UNIT=/etc/systemd/system/verus-slave.service

fail() { echo "verus-slave: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "run this with sudo"

if [ "${1:-}" = remove ]; then
  systemctl disable --now verus-slave 2>/dev/null || true
  rm -f "$UNIT" "$CONF"
  rm -rf /var/lib/verus-slave
  systemctl daemon-reload
  echo "verus-slave: removed"
  exit 0
fi

[ $# = 4 ] || fail "usage: install.sh http://PROXY:8080/slave PROXY:8001 NAME KEY"
FROM=$1; BOX=${2%:*}; PORT=${2##*:}; NAME=$3; KEY=$4
case $NAME in *[!A-Za-z0-9-]*|'') fail "bad name: $NAME";; esac
case $KEY in *[!0-9a-f]*) fail "bad key";; esac
[ ${#KEY} = 64 ] || fail "bad key"
case $BOX in *[!A-Za-z0-9.-]*|'') fail "bad proxy address: $BOX";; esac
case $PORT in *[!0-9]*|'') fail "bad proxy port: $PORT";; esac
[ -d /run/systemd/system ] || fail "this needs a Linux with systemd"

need=""
command -v curl >/dev/null || need="$need curl"
command -v node >/dev/null || need="$need nodejs"
command -v adb >/dev/null || need="$need adb"
if [ -n "$need" ]; then
  command -v apt-get >/dev/null || fail "install these first:$need"
  echo "verus-slave: installing$need"
  apt-get update -q >/dev/null
  # shellcheck disable=SC2086
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends $need >/dev/null
fi
node -e 'let [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 18 || (a === 18 && b >= 3) ? 0 : 1)' \
  || fail "Node $(node -v) is too old: 18.3 or newer is needed (Debian 12 and Ubuntu 24.04 have it)"

# into a folder of its own first: a download that breaks off leaves what is there alone
mkdir -p "$APP.new"
for f in helper.js wire.js; do curl -fsS "$FROM/$f" -o "$APP.new/$f" || fail "can't download $FROM/$f"; done
node "$APP.new/helper.js" --check || fail "the download is damaged, try again"
rm -rf "$APP"
mv "$APP.new" "$APP"
chmod 700 /var/lib/verus-slave

(umask 077; printf '{ "name": "%s", "key": "%s", "box": "%s", "port": %s }\n' "$NAME" "$KEY" "$BOX" "$PORT" > "$CONF")

# as root: it resets USB ports that hang and sets the kernel's USB options
cat > "$UNIT" <<EOF
[Unit]
Description=verusProxy slave: phones on USB
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$(command -v node) $APP/helper.js $CONF
Restart=always
RestartSec=2
RuntimeDirectory=verus-slave
LimitNOFILE=65536
ProtectSystem=strict
ReadWritePaths=/var/lib/verus-slave
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable verus-slave >/dev/null 2>&1
systemctl restart verus-slave

i=0
while [ $i -lt 20 ]; do
  i=$((i + 1)); sleep 1
  if journalctl -u verus-slave --since "-${i}s" -o cat 2>/dev/null | grep -q 'connected to the proxy'; then
    echo "verus-slave: $NAME is connected to the proxy at $BOX. Phones can be plugged in now."
    exit 0
  fi
done
echo "verus-slave: installed, but not connected yet. What it says:"
journalctl -u verus-slave -n 5 -o cat || true
exit 1
