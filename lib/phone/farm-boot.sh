# body of ~/.termux/boot/verusproxy-setup; lib/farm_boot.js puts the settings above it
# fixed path: the status LED part runs as root, where $HOME is not Termux's
TH=/data/data/com.termux/files/home
VP="$TH/.verusproxy"; LOG="$VP/boot.log"; LOCK="$VP/boot.lock"
mkdir -p "$VP"
log() { echo "$(date '+%F %T') $*" >> "$LOG"; }
# What root (the LED loop) makes in Termux's home belongs to root, with a SELinux label that keeps Termux out
# where SELinux is enforcing: the watchdog could not write it any more. This gives it the home folder's owner and label
hand_over() (
  [ "$(id -u)" = 0 ] || exit 0
  PATH=/system/bin:$PATH
  chown "$(stat -c %u:%g "$TH")" "$@"
  l=$(ls -dZ "$TH" | tr ' ' '\n' | grep -m 1 '^u:object_r:') && chcon "$l" "$@"
) 2>/dev/null
# Testing: the proxy leaves this file while the phone is used for benchmarks or experiments. The miner, the CPU
# cores and the app in front are then left alone. "UNTIL=<seconds since 1970>" ends it here too, should the proxy
# be away; without UNTIL, or 0, it lasts until the proxy removes the file. (A clock still wrong after a boot
# without battery is behind, never ahead: it cannot end a test early)
held() {
  [ -f "$VP/hold" ] || return 1
  u=$(sed -n 's/^UNTIL=\([0-9][0-9]*\)$/\1/p' "$VP/hold" 2>/dev/null | head -n 1)
  [ "${u:-0}" -gt 0 ] && [ "$(date +%s)" -ge "$u" ] || return 0
  rm -f "$VP/hold"; return 1
}

# ---- status LED and "find me" (runs as root, started by the watchdog: sh <this script> led-run) ----
# Settings come from ~/.verusproxy/led.conf, written by the proxy: LED, TARGET_KHS, OK_PCT, SLOW_PCT,
# COLOR_OK/COLOR_BAD/COLOR_FIND (RRGGBB), FINDME_UNTIL (epoch), FIND_TORCH/FIND_VIBRATE/FIND_SOUND.
# (LED writing as in the fork's tools/phone-led.sh: Samsung sec interface, else per-colour LEDs)
led() { # RRGGBB on_ms off_ms  (off_ms 0 = steady)
  if [ -e /sys/class/sec/led/led_blink ]; then
    echo 0 > /sys/class/sec/led/led_pattern 2>/dev/null      # clears the charging/battery pattern
    echo "0x$1 $2 $3" > /sys/class/sec/led/led_blink 2>/dev/null; return
  fi
  rgb=$1; on=$2; off=$3
  r=$((0x${rgb%????})); g=$((0x$(echo "$rgb" | cut -c3-4))); b=$((0x${rgb#????}))
  for names in "red green blue" "led_r led_g led_b" "R G B"; do
    set -- $names
    [ -e "/sys/class/leds/$1/brightness" ] || continue
    for x in "$1:$r" "$2:$g" "$3:$b"; do
      d=/sys/class/leds/${x%%:*}; v=${x#*:}
      echo 0 > "$d/blink" 2>/dev/null
      echo "$v" > "$d/brightness" 2>/dev/null
      [ "$off" -gt 0 ] && [ "$v" -gt 0 ] && { echo "$on" > "$d/delay_on"; echo "$off" > "$d/delay_off"; echo 1 > "$d/blink"; } 2>/dev/null
    done
    return
  done
}
torch() { # 1 = on, 0 = off
  for t in /sys/class/leds/torch-sec1 /sys/class/leds/torch-light0 /sys/class/leds/flashlight; do
    [ -e "$t/brightness" ] && { [ "$1" = 1 ] && cat "$t/max_brightness" > "$t/brightness" || echo 0 > "$t/brightness"; return; }
  done
  [ -e /sys/class/camera/flash/rear_torch_flash ] && echo "$1" > /sys/class/camera/flash/rear_torch_flash
}
buzz() {
  if [ -e /sys/class/timed_output/vibrator/enable ]; then echo 600 > /sys/class/timed_output/vibrator/enable
  else cmd vibrator vibrate 600 >/dev/null 2>&1; fi
}
beep() { # loud, through Termux:API as Termux's user: a ringtone and "here I am"
  for st in 3 4 5; do media volume --stream $st --set 15 >/dev/null 2>&1 || cmd media_session volume --stream $st --set 15 >/dev/null 2>&1; done
  f=$(ls /system/media/audio/ringtones/*.ogg /product/media/audio/ringtones/*.ogg /system/product/media/audio/alarms/*.ogg /product/media/audio/alarms/*.ogg 2>/dev/null | head -n 1)
  TU=$(stat -c %u /data/data/com.termux); TP=/data/data/com.termux/files/usr/bin
  [ -n "$f" ] && [ -x $TP/termux-media-player ] && su "$TU" -c "PATH=$TP:\$PATH timeout 8 termux-media-player play $f" >/dev/null 2>&1
  [ -x $TP/termux-tts-speak ] && su "$TU" -c "PATH=$TP:\$PATH timeout 8 termux-tts-speak -s ALARM 'Here I am. Here I am.'" >/dev/null 2>&1 &
}
led_main() {
  L="$VP/led.lock"
  if ! mkdir "$L" 2>/dev/null; then old=$(cat "$L/pid" 2>/dev/null); [ -n "$old" ] && kill -0 "$old" 2>/dev/null && exit 0; rm -rf "$L"; mkdir "$L" || exit 1; fi
  echo $$ > "$L/pid"; echo "$BOOT_V" > "$L/v"; chmod 755 "$L"; chmod 644 "$L/pid" "$L/v"
  # (started over ADB there is no Termux in the PATH, over SSH there may be nothing else)
  PATH=$PATH:/system/bin:/data/data/com.termux/files/usr/bin
  trap '[ "$(cat "$L/pid" 2>/dev/null)" = "$$" ] && rm -rf "$L"' EXIT
  trap 'exit 0' INT TERM
  # "Apply profile" can start this before the watchdog ever ran: then the folder and the log are made here
  : >> "$LOG"; hand_over "$VP" "$LOG"
  last=""; n=0
  while :; do
    LED=0; TARGET_KHS=0; OK_PCT=90; SLOW_PCT=70; COLOR_OK=0000FF; COLOR_BAD=FF3000; COLOR_FIND=FF00FF; FINDME_UNTIL=0; FIND_TORCH=0; FIND_VIBRATE=0; FIND_SOUND=0
    [ -f "$VP/led.conf" ] && . "$VP/led.conf"
    now=$(date +%s); khs=""
    if [ "$FINDME_UNTIL" -gt "$now" ]; then state=find
    elif [ "$LED" != 1 ]; then state=off
    elif [ -f "$VP/miner.paused" ] || [ -f "$VP/hold" ]; then state=bench
    else
      sm=$(echo summary | nc -w 3 127.0.0.1 4068 2>/dev/null | tr ';' '\n')
      khs=$(echo "$sm" | sed -n 's/^KHS=\([0-9]*\).*/\1/p'); up=$(echo "$sm" | sed -n 's/^UPTIME=\([0-9]*\).*/\1/p')
      # this ccminer reports 0 in its summary until the first share: add up the threads that report instead
      if [ -n "$sm" ] && [ "${khs:-0}" = 0 ]; then
        t=$(echo threads | nc -w 3 127.0.0.1 4068 2>/dev/null | tr '|;' '\n\n' | sed -n 's/^KHS=\([0-9]*\).*/\1/p' | awk '{s += $1} END {print s + 0}')
        [ "${t:-0}" -gt 0 ] && khs=$t
      fi
      if [ -n "$sm" ] && [ "${khs:-0}" = 0 ] && [ "${up:-9999}" -lt 900 ]; then state=slow      # still starting
      elif [ -z "$khs" ] || [ "$khs" = 0 ]; then state=bad
      elif [ "$TARGET_KHS" -le 0 ]; then state=ok
      else pct=$((khs * 100 / TARGET_KHS)); if [ $pct -ge "$OK_PCT" ]; then state=ok; elif [ $pct -ge "$SLOW_PCT" ]; then state=slow; else state=bad; fi; fi
    fi
    # re-written every round: Android's battery and notification light can take the LED over
    case $state in
      ok) led "$COLOR_OK" 1000 0 ;;
      slow) led "$COLOR_OK" 1000 1500 ;;
      bad) led "$COLOR_BAD" 1000 0 ;;
      bench) led 00FFFF 1000 1000 ;;      # cyan blink: a benchmark job has the CPU, or Testing
      find) if [ "$COLOR_FIND" = CYCLE ]; then set -- FF0000 00FF00 0000FF FFFFFF FF00FF 00FFFF; shift $((n % 6)); led "$1" 300 300; else led "$COLOR_FIND" 300 300; fi ;;
      off) [ "$last" != off ] && led 000000 0 0 ;;
    esac
    if [ "$state" != "$last" ]; then log "led: $state${khs:+ ($khs of $TARGET_KHS kH/s)}"; [ -O "$LOG" ] && hand_over "$LOG"; fi
    echo "$state ${khs:-0} $now" > "$VP/led.state"
    last=$state
    if [ $state = find ]; then
      [ "$FIND_TORCH" = 1 ] && { torch 1; sleep 1; torch 0; }
      [ "$FIND_VIBRATE" = 1 ] && buzz
      [ "$FIND_SOUND" = 1 ] && [ $((n % 3)) = 0 ] && beep
      n=$((n + 1)); sleep 4 & wait $!
    else
      n=0; sleep 30 & wait $!      # (so that a stop signal works at once)
    fi
  done
}

# Termux:Boot waits for its scripts: carry on detached
# ("loop": only the watchdog, used when "Apply profile" replaces a running copy)
MODE=${1:-}
[ "$MODE" = led-run ] && { led_main; exit 0; }
if [ "$MODE" != run ] && [ "$MODE" != loop-run ]; then
  [ "$MODE" = loop ] && next=loop-run || next=run
  if command -v setsid >/dev/null 2>&1; then setsid nohup sh "$0" $next >/dev/null 2>&1 < /dev/null &
  else nohup sh "$0" $next >/dev/null 2>&1 < /dev/null & fi
  exit 0
fi

# (a log that root made, by an older version of this script, is put aside too)
if [ -f "$LOG" ]; then { [ ! -w "$LOG" ] || [ "$(wc -c < "$LOG")" -gt 262144 ]; } && mv -f "$LOG" "$LOG.1"; fi

# one instance only (a stale lock from a crash or reboot is taken over)
if ! mkdir "$LOCK" 2>/dev/null; then
  old=$(cat "$LOCK/pid" 2>/dev/null)
  # (the crontab backup asks every 5 minutes: stay quiet then)
  if [ -n "$old" ] && kill -0 "$old" 2>/dev/null; then [ "$MODE" = run ] && log "already running (pid $old), not starting twice"; exit 0; fi
  rm -rf "$LOCK"; mkdir "$LOCK" || { log "cannot take $LOCK"; exit 1; }
fi
echo $$ > "$LOCK/pid"
# remove the lock only while it is still ours (a replacement may hold it already)
trap '[ "$(cat "$LOCK/pid" 2>/dev/null)" = "$$" ] && rm -rf "$LOCK"' EXIT
trap 'exit 0' INT TERM
log "start ($MODE): profile $STAMP, miner $MINER_ENV"
asroot() { if su -c "$1" >/dev/null 2>&1; then log "root: $1"; else log "root FAILED: $1"; fi; }
# without Termux's wake lock the phone sleeps as soon as its screen is off, and the miner with it. In both
# modes: "Apply profile" starts a new phone with "loop", long before its next boot. Harmless when held already
if command -v termux-wake-lock >/dev/null 2>&1; then termux-wake-lock && log "wake lock taken" || log "wake lock FAILED"; fi
if [ "$MODE" = run ]; then

# Termux's profile starts termux-services (sshd, crond) where they are set up
[ -f "$PREFIX/etc/profile" ] && . "$PREFIX/etc/profile" >/dev/null 2>&1
sleep 2
if pgrep -x sshd >/dev/null 2>&1; then log "sshd already running"
elif command -v sshd >/dev/null 2>&1; then sshd && log "sshd started" || log "sshd FAILED"
else log "sshd not installed (pkg install openssh)"; fi

asroot "settings put global adb_enabled 1"
[ -n "$ADB_PORT" ] && asroot "setprop service.adb.tcp.port $ADB_PORT; stop adbd; start adbd"
case "$BATTERY_SPOOF" in
  1) asroot "dumpsys battery unplug; dumpsys battery set status 4; dumpsys battery set level 100" ;;
  0) asroot "dumpsys battery reset" ;;
esac
held && log "testing: not touching the CPU cores, the screen or the miner"
[ -n "$CPUSET" ] && ! held && asroot "echo $CPUSET > /dev/cpuset/foreground/cpus"
[ "$KEEP_FRONT" = 1 ] && ! held && asroot "settings put system screen_off_timeout $SCREEN_TIMEOUT_MS"

# UserLAnd miners: what start-kluster.sh did at boot (the kluster cron job keeps it up afterwards)
if [ "$MINER_ENV" = userland ] && ! held && [ -f "$HOME/kluster/update-UserLAnd.sh" ]; then
  log "starting UserLAnd and its miner (kluster/update-UserLAnd.sh)"
  bash "$HOME/kluster/update-UserLAnd.sh" >/dev/null 2>&1 || log "update-UserLAnd.sh exited $?"
fi

if [ "$AGENT" = 1 ] && [ -f "$HOME/verus-agent.sh" ] && [ -n "$PROXY_URL" ]; then
  if pgrep -f verus-agent.sh >/dev/null 2>&1; then log "agent already running"
  else nohup bash "$HOME/verus-agent.sh" "$PROXY_URL" >/dev/null 2>&1 < /dev/null & log "agent started ($PROXY_URL)"; fi
fi

fi   # end of boot-only steps

# Termux's pgrep names processes by their full path: match the command line instead
miner_running() { pgrep -f "^$MINER_BIN( |\$)" >/dev/null 2>&1; }
ME=$(id -un)
start_miner() {
  # Termux can't see other apps' processes: ask root whether a miner already runs elsewhere (UserLAnd)
  other=$(su -c "ps -A -o USER,NAME" 2>/dev/null | awk -v me="$ME" '$1 != me && $2 ~ /^ccminer/' | grep -c .)
  if [ "${other:-0}" -gt 0 ]; then log "a miner already runs outside Termux ($other), not starting a second one"; return 0; fi
  screen -wipe >/dev/null 2>&1
  screen -dmS ccminer sh -c "exec $MINER_BIN $MINER_ARGS" && log "ccminer started in screen ccminer" || log "ccminer start FAILED"
}

# from keep-alive.sh: screen on and unlocked, Termux in front, so Android runs it on all cores at full speed.
# (Apply runs the same text, with DEEP=1. No single quotes in here)
FRONT='state() { dumpsys nfc 2>/dev/null | sed -n "s/.*mScreenState=//p" | head -n 1; }
focus() { dumpsys window 2>/dev/null | grep -m 1 mCurrentFocus; }
# with the screen on, Android can still count the phone as asleep or locked: Termux then has no window at all,
# although the NFC service says ON_UNLOCKED
stuck() { dumpsys activity activities 2>/dev/null | grep -q -E "isSleeping=true|mKeyguardShowing=true"; }
W=0; S=$(state)
case "$S $(focus)" in OFF_*|ON_LOCKED*) ;; *com.termux/*) exit 0;; esac
# WAKEUP (224) never turns the screen off, unlike POWER; dismiss-keyguard opens a swipe lock screen
case "$S" in OFF_*) W=1;; *) dumpsys power 2>/dev/null | grep -q mWakefulness=Awake || W=1;; esac
[ "$W" = 1 ] && { input keyevent 224; sleep 1; echo woke; S=$(state); }
if [ "$S" = ON_LOCKED ] || stuck; then
  wm dismiss-keyguard 2>/dev/null || input keyevent 82; sleep 1; echo unlocked
  [ "$DEEP" = 1 ] && stuck && { input keyevent 223; sleep 2; input keyevent 224; sleep 1; wm dismiss-keyguard 2>/dev/null; sleep 1; echo "screen off and on"; }
fi
case "$(focus)" in *com.termux/*) ;; *) am start -n com.termux/com.termux.HomeActivity >/dev/null 2>&1; echo "brought Termux to the front";; esac'
deep=0; front=""
keep_front() {
  [ "$KEEP_FRONT" = 1 ] || return 0
  # (the screen off and on only once an hour, should it not help)
  t=$(date +%s); D=0; [ $((t - deep)) -ge 3600 ] && D=1
  out=$(su -c "DEEP=$D
$FRONT" 2>/dev/null)
  case "$out" in *"off and on"*) deep=$t ;; esac
  [ -n "$out" ] && [ "$out" != "$front" ] && log "keep in front: $(echo $out)"
  front=$out
}

# the status LED loop runs as root; its own lock keeps it to one copy
led_up() { [ "$STATUS_LED" = 1 ] || return 0; su -c "nohup sh $0 led-run >/dev/null 2>&1 < /dev/null &" >/dev/null 2>&1; }

# benchmark job runner (verus-phone-jobs): started with the watchdog; while one of its jobs runs a
# miner of its own (scripts and work directories under ~/verus-runs) the normal miner is stopped
runner_up() {
  # (not before its jobs repo is cloned: without it the runner only fails and leaves an empty folder)
  [ "$RUNNER" = 1 ] && [ -f "$TH/.verus-runner.conf" ] && [ -f "$TH/phone-runner.sh" ] && [ -d "$TH/verus-phone-jobs/.git" ] || return 0
  bash "$TH/phone-runner.sh" status 2>/dev/null | grep -q '^running' && return 0
  bash "$TH/phone-runner.sh" start >/dev/null 2>&1 && log "benchmark runner started"
}
job_running() { pgrep -f "$TH/verus-runs/(scripts|work-)" >/dev/null 2>&1; }

# ---- USB cable (profile "cable"): for a phone on a slave computer ----
# The slave's helper leads ports on this phone's own 127.0.0.1 through the cable: the proxy (the first pool in the
# miner settings; the second one is the proxy over WiFi), a web proxy for downloads, GitHub's SSH port, and port
# 8079, which answers with one line:
#   box=up    the proxy is there
#   box=down  the cable and the slave are fine, the proxy is away: WiFi would not help
#   box=lost  the slave has no network itself: as good as no cable
# The miner leaves a dead pool by itself, but never goes back: that is done here. WiFi goes off after 10 minutes of
# mining over the cable and on again after 5 minutes without it. One round of the watchdog is about a minute;
# rounds are counted, not the clock, which jumps when a phone without a battery gets the time.
WEB=http://127.0.0.1:3128
cable=''; dl=''; said=''; c_up=0; c_mined=0; c_gone=0; c_wifi=0; c_back=0
ask() { # PORT [TEXT]: what a port on this phone answers
  timeout 5 bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1" || exit 1; [ -z "$2" ] || printf %s "$2" >&3; cat <&3' ask "$1" "$2" 2>/dev/null | tr -d '\000'
}
marked() { # FILE: stdin goes to the top of the file, between two marks, instead of what was there; no stdin: only out
  new=$(cat); old=$(sed '/^# BEGIN verusproxy cable$/,/^# END verusproxy cable$/d' "$1" 2>/dev/null)
  [ -n "$new$old" ] || { rm -f "$1"; return; }
  { [ -z "$new" ] || printf '# BEGIN verusproxy cable\n%s\n# END verusproxy cable\n' "$new"; [ -z "$old" ] || printf '%s\n' "$old"; } > "$1.vp" &&
    chmod 600 "$1.vp" && mv -f "$1.vp" "$1"
}
# apt, curl, git and ssh read these files each time they start: what runs already (the job runner) follows too
downloads() { # cable | wifi
  [ "$1" = "$dl" ] && return
  dl=$1; apt="${PREFIX:-/data/data/com.termux/files/usr}/etc/apt/apt.conf.d"
  if [ "$1" = wifi ]; then
    rm -f "$apt/99verusproxy-cable"
    for f in "$TH/.curlrc" "$TH/.gitconfig" "$TH/.ssh/config"; do [ -f "$f" ] && marked "$f" < /dev/null; done
    return
  fi
  mkdir -p "$apt" "$TH/.ssh"; chmod 700 "$TH/.ssh"
  printf 'Acquire::http::Proxy "%s";\nAcquire::https::Proxy "%s";\n' "$WEB" "$WEB" > "$apt/99verusproxy-cable"
  # (the dashboard has a port of its own on the cable: the web proxy leads to the internet only)
  h=${PROXY_URL#*://}; h=${h%%/*}
  { printf 'proxy = "%s"\nnoproxy = "127.0.0.1,localhost%s"\n' "$WEB" "${h:+,${h%:*}}"
    case "$h" in *:*) printf 'connect-to = "%s:127.0.0.1:%s"\n' "$h" "${h##*:}" ;; esac; } | marked "$TH/.curlrc"
  printf '[http]\n\tproxy = %s\n' "$WEB" | marked "$TH/.gitconfig"
  # ("Host *" at the end: what follows in the file is for all hosts again)
  printf 'Host github.com\n  HostName 127.0.0.1\n  Port 10022\n  HostKeyAlias github.com\nHost *\n' | marked "$TH/.ssh/config"
}
wifi() { # enable | disable, why. Android remembers it over a reboot
  now=$(su -c 'settings get global wifi_on' 2>/dev/null | tr -cd 0-9)      # 0 and 3 are off
  case "$1:$now" in enable:1|enable:2|disable:0|disable:3|disable:) return 0 ;; esac
  su -c "svc wifi $1" >/dev/null 2>&1; sleep 2
  # (asked again: "svc" says nothing when it is not allowed to)
  now=$(su -c 'settings get global wifi_on' 2>/dev/null | tr -cd 0-9)
  case "$1:$now" in enable:1|enable:2|disable:0|disable:3) log "WiFi ${1}d: $2"; said=''; return 0 ;; esac
  [ "$said" = "$1" ] || log "WiFi could not be ${1}d ($2), trying again every minute"
  said=$1; return 1
}
cable_round() { # 1 = in Testing, or a benchmark job runs: then it only brings WiFi back
  a=$(ask 8079)
  case "$a" in box=up*) c=up ;; box=down*) c=down ;; *) c=gone ;; esac
  if [ $c != "$cable" ]; then
    case $c in
      up) s=${a##*slave=}; log "cable: connected through ${s%% *}" ;;
      down) log "cable: connected, but the proxy is away" ;;
      gone) [ -z "$cable" ] || log "cable: gone" ;;
    esac
    cable=$c; echo $c > "$VP/cable"
  fi
  if [ $c = gone ]; then downloads wifi; else downloads cable; fi

  # a cable that comes and goes counts as gone until it has held for 5 rounds
  if [ $c = up ]; then c_up=$((c_up + 1)); [ $c_up -lt 5 ] || c_gone=0
  else c_up=0; [ $c = down ] || c_gone=$((c_gone + 1)); fi

  on=0
  if [ $c = up ]; then
    case "$(ask 4068 pool)" in
      *URL=*//127.0.0.1:*) on=1; c_back=0 ;;
      # twice, then every 10 rounds: a pool that does not take the miner costs it some seconds each time
      *URL=*) if [ "$1" = 0 ] && { [ $c_back -lt 2 ] || [ $((c_back % 10)) = 0 ]; }; then
          case "$(ask 4068 'pool|0')" in *URL=*//127.0.0.1:*) ask 4068 'switchpool|0' >/dev/null; log "cable: the miner is told to go back to it" ;; esac
        fi
        c_back=$((c_back + 1)) ;;
    esac
  fi
  if [ $on = 1 ]; then c_mined=$((c_mined + 1)); else c_mined=0; fi

  if [ "$CABLE_WIFI" = on ]; then set -- enable "it always stays on (cableWifi)"
  elif [ $c_gone -ge 5 ]; then set -- enable "no cable for 5 minutes"
  elif [ $c_mined -ge 10 ] && [ "$1" = 0 ]; then set -- disable "10 minutes on the cable"
  else c_wifi=0; return 0; fi
  # looked at again every 10 rounds, in case somebody or Android changed it
  [ $((c_wifi % 10)) = 0 ] && { wifi "$1" "$2" || c_wifi=-1; }
  c_wifi=$((c_wifi + 1))
}
# switched off in the profile: nothing may stay behind that needs the cable
if [ "${CABLE:-0}" != 1 ] && [ -f "$VP/cable" ]; then
  downloads wifi
  wifi enable "the cable setting is off" && rm -f "$VP/cable"
fi

paused=0; stopped=0; testing=0
# (left by a watchdog that was replaced, or by a reboot, in the middle of a job)
[ -f "$VP/miner.paused" ] && { paused=1; grep -q stopped "$VP/miner.paused" && stopped=1; }

fails=0; started=0; missing=0; n=0
while :; do
  if held; then
    [ $testing = 0 ] && { testing=1; log "testing: the miner, the CPU cores and the app in front are left alone"; }
  elif [ $testing = 1 ]; then testing=0; n=0; started=0; fails=0; log "testing is over: back to normal"
  fi
  if [ "${CABLE:-0}" = 1 ]; then
    if [ $testing = 1 ] || job_running; then cable_round 1; else cable_round 0; fi
  fi
  [ $testing = 0 ] && [ $((n % 3)) = 0 ] && keep_front
  [ $((n % 5)) = 0 ] && led_up
  [ $((n % 5)) = 0 ] && runner_up
  if [ "$MINER_ENV" = termux ] && job_running; then
    if [ $paused = 0 ]; then paused=1; : > "$VP/miner.paused"; log "benchmark job running: miner paused"; fi
    miner_running && pkill -f "^$MINER_BIN( |\$)" && { stopped=1; echo stopped > "$VP/miner.paused"; log "stopped the miner for the benchmark job"; }
    n=$((n + 1)); sleep 60 & wait $!; continue
  elif [ $paused = 1 ]; then paused=0; rm -f "$VP/miner.paused"; started=0; fails=0; log "benchmark job finished: miner resumes"
    # in Testing nothing below starts it again: put back what was stopped here
    [ $testing = 1 ] && [ $stopped = 1 ] && ! miner_running && start_miner
    stopped=0
  fi
  n=$((n + 1))
  if [ $testing = 1 ]; then sleep 60 & wait $!; continue; fi
  if [ "$MINER_ENV" = termux ]; then
    if miner_running; then
      missing=0
      [ $fails -gt 0 ] && [ $(( $(date +%s) - started )) -gt 300 ] && { fails=0; log "ccminer stable for 5 min, backoff reset"; }
    elif [ ! -x "$MINER_BIN" ]; then
      [ $missing = 0 ] && log "no miner at $MINER_BIN, not starting"; missing=1
    else
      # died within 5 minutes of its last start: back off 10 s, 30 s, then 120 s
      if [ $started -gt 0 ] && [ $(( $(date +%s) - started )) -lt 300 ]; then fails=$((fails + 1)); else fails=0; fi
      if [ $fails -gt 0 ]; then
        d=10; [ $fails -ge 2 ] && d=30; [ $fails -ge 3 ] && d=120
        log "ccminer not running (quick exit #$fails), waiting $d s"; sleep $d & wait $!
      else log "ccminer not running"; fi
      miner_running || { start_miner; started=$(date +%s); }
    fi
  fi
  # Android may reset the cpuset; it can be read without root
  if [ -n "$CPUSET" ]; then
    cur=$(cat /dev/cpuset/foreground/cpus 2>/dev/null)
    [ -n "$cur" ] && [ "$cur" != "$CPUSET" ] && { log "cpuset was $cur"; asroot "echo $CPUSET > /dev/cpuset/foreground/cpus"; }
  fi
  sleep 60 & wait $!
done
