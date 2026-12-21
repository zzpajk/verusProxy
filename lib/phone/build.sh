LOG="$VP/build.log"; ST="$VP/build.status"
status() {
  { echo "state=$1"; echo "phase=$2"; echo "msg=$3"; echo "t=$(date +%s)"; echo "started=$START"; echo "branch=$BRANCH"
    if [ -n "${COMMIT:-}" ]; then echo "commit=$COMMIT"; fi
    if [ -n "${4:-}" ]; then printf '%s\n' "$4"; fi; } > "$ST.tmp"
  mv -f "$ST.tmp" "$ST"
}
START=$(date +%s); COMMIT=""
if [ -f "$VP/build.pid" ] && kill -0 "$(cat "$VP/build.pid")" 2>/dev/null; then exit 3; fi
echo $$ > "$VP/build.pid"
: > "$LOG"
STOPPED=0
finish() {
  # mining was paused for the build and is not running again yet: start it
  if [ "$STOPPED" = 1 ] && ! find_miner; then start_miner >> "$LOG" 2>&1; fi
  rm -f "$VP/build.pid"
}
trap finish EXIT
trap 'status failed stopped "Build stopped"; exit 1' INT TERM HUP
istermux=0; case "${PREFIX:-}" in */com.termux/*) istermux=1;; esac
SUDO=""; [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1 && SUDO=sudo
status running source "Getting the source"
# tools the build and the miner's start script need: git, curl, screen (and bash for build-verus.sh)
# (a tool that is there but no longer starts, e.g. git after a partial upgrade left openssl behind:
# "CANNOT LINK EXECUTABLE git: library libcrypto.so.4 not found", counts as missing)
need=""
for t in git curl screen bash; do command -v "$t" >/dev/null 2>&1 || need="$need $t"; done
broken=0
for t in git curl; do command -v "$t" >/dev/null 2>&1 && ! "$t" --version >/dev/null 2>&1 && broken=1 && echo "$t does not start: $("$t" --version 2>&1 | head -n 1)" >> "$LOG"; done
if [ -n "$need" ] || [ "$broken" = 1 ]; then
  status running source "Installing$need${need:+ }$([ "$broken" = 1 ] && echo '(upgrading Termux packages)')"
  echo "installing:$need" >> "$LOG"
  if [ "$istermux" = 1 ]; then
    # never a partial upgrade: upgrade everything first, so new tools match the libraries they need
    export DEBIAN_FRONTEND=noninteractive
    { pkg upgrade -y -o Dpkg::Options::=--force-confold && { [ -z "$need" ] || pkg install -y $need; }; } >> "$LOG" 2>&1
  else
    { $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y $need || { $SUDO apt-get update && $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y $need; }; } >> "$LOG" 2>&1
  fi
  miss=""; for t in $need; do command -v "$t" >/dev/null 2>&1 || miss="$miss $t"; done
  git --version >/dev/null 2>&1 || miss="$miss git(does not start)"
  [ -z "$miss" ] || { status failed source "Could not install$miss (see ~/.verusproxy/build.log)"; exit 1; }
fi
command -v git >/dev/null 2>&1 || { status failed source "git is not installed and could not be installed"; exit 1; }
SRC="$VP/ccminer-src"
{
  if [ -d "$SRC/.git" ]; then
    git -C "$SRC" remote set-url origin "$REPO" && git -C "$SRC" fetch -q --depth 1 origin "$BRANCH" && git -C "$SRC" checkout -q -B "$BRANCH" FETCH_HEAD && git -C "$SRC" reset -q --hard FETCH_HEAD
  else
    rm -rf "$SRC"; git clone -q --depth 1 -b "$BRANCH" "$REPO" "$SRC"
  fi
} >> "$LOG" 2>&1 || { status failed source "Could not get $BRANCH from $REPO (network?)"; exit 1; }
COMMIT=$(git -C "$SRC" rev-parse HEAD)
echo "commit $COMMIT" >> "$LOG"
[ -f "$SRC/build-verus.sh" ] || { status failed source "This branch has no build-verus.sh"; exit 1; }
if [ "$STOPMINING" = 1 ] && find_miner; then
  save_miner_state; stop_miner "$M_PID"; STOPPED=1; echo "mining paused for the build" >> "$LOG"
fi
status running build "Building (installs build tools the first time)"
rm -f "$SRC/ccminer-verus"
VERUS_WORK="$VP/build-work" bash "$SRC/build-verus.sh" >> "$LOG" 2>&1
if [ ! -x "$SRC/ccminer-verus" ]; then
  status failed build "Build failed: $(grep -v '^ *$' "$LOG" | tail -n 2 | tr '\n' ' ' | cut -c1-200)"; exit 1
fi
s=$(shaof "$SRC/ccminer-verus")
{ echo "commit=$COMMIT"; echo "branch=$BRANCH"; echo "repo=$REPO"; echo "built=$(date +%s)"; echo "on=this phone"; } > "$VP/builds/$s.info"
cp "$SRC/ccminer-verus" "$VP/built.bin"
status running install "Installing"
[ "$STOPPED" = 1 ] && KEEP_PID=1
res=$(install_binary "$VP/built.bin" 2>&1); rc=$?
printf '%s\n' "$res" >> "$LOG"
r=$(printf '%s\n' "$res" | sed -n 's/^result=//p' | tail -n 1); m=$(printf '%s\n' "$res" | sed -n 's/^msg=//p' | tail -n 1)
if [ "$rc" = 0 ]; then status done "$r" "${m:-Built and installed}" "sha=$s"; else status failed "${r:-install}" "${m:-Install failed}" "sha=$s"; fi
