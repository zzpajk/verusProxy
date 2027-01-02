// Farm setup check (runs in the cluster master): compares each phone with its farm profile
// (config "farm": defaults -> tags -> device, see lib/config.js) and reports in sync / drifted /
// not set up. Strictly read-only on the phones: one ADB shell script that only reads files,
// properties and dumpsys output. Fixing drift is a separate step.

const { parseKv } = require('./adb.js');
const { farmProfile } = require('./config.js');
const { olderThanFleet } = require('./miner_fleet.js');
const { isLan } = require('./registry.js');
const { proxyUrl, proxyHost, lanAddresses } = require('./proxy_url.js');
const { compareConf, MAX: CONF_MAX } = require('./miner_conf.js');
const { FarmLog } = require('./farm_log.js');
const { Holds } = require('./farm_hold.js');
const boot = require('./farm_boot.js');
const keys = require('./farm_keys.js');
const autoboot = require('./farm_autoboot.js');
const q = boot.q, cableOn = boot.cableOn;

const MINUTE = 60000;
// libraries the library's miner builds link against (libcrypto.so.3 etc.); openssl3 keeps them for builds
// made before Termux moved to OpenSSL 4. Installed as the Termux user; leaves anything else alone.
const APT_O = 'export DEBIAN_FRONTEND=noninteractive; O="-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold"; ';
const MINER_LIBS = 'apt-get -y -q $O install libjansson libcurl zlib libc++ 2>&1 | tail -n 2; ' +
    'apt-cache show openssl3 >/dev/null 2>&1 && apt-get -y -q $O install openssl3 2>&1 | tail -n 1; ' +
    '[ -e "$PREFIX/lib/libjansson.so" ] && echo "miner libraries ok"';

// cron for the watchdog backup, as the Termux user: installed when it is missing (termux-services starts it
// after a reboot), then started. Each part fails the step when cron does not end up there and running.
const CRON_INSTALL = 'export PREFIX=${PREFIX:-/data/data/com.termux/files/usr}; if ! command -v crontab >/dev/null || ! command -v crond >/dev/null; then ' +
    APT_O + 'apt-get update -q >/dev/null 2>&1; apt-get -y -q $O install cronie termux-services 2>&1 | tail -n 2; ' +
    'command -v crontab >/dev/null && command -v crond >/dev/null || { echo "cron (cronie) could not be installed" >&2; exit 1; }; fi; ';
// (the pattern matches neither this command line nor "runsv crond" / "svlogd .../crond")
const CRON_START = ' && { up() { pgrep -f "^([^ ]*/)?[c]rond( |$)" >/dev/null; }; up || { ' +
    'if [ -d $PREFIX/var/service/crond ] && [ -f $PREFIX/etc/profile.d/start-services.sh ]; then export SVDIR=$PREFIX/var/service; rm -f $SVDIR/crond/down; ' +
    '. $PREFIX/etc/profile.d/start-services.sh >/dev/null 2>&1 </dev/null; i=0; while ! up && [ $i -lt 12 ]; do sleep 1; sv up crond >/dev/null 2>&1; i=$((i+1)); done; fi; ' +
    'up || { crond >/dev/null 2>&1 </dev/null; sleep 1; }; up; } && echo "crond running" || { echo "crond does not start" >&2; exit 1; }; }';

// everything in one round trip, KEY=value lines; run through su when ADB has root, else as shell.
// Kept short so adb.shell pipes it (a long one would be copied to /data/local/tmp first).
const CHECK_SCRIPT = String.raw`
H=/data/data/com.termux/files/home; B=$H/.termux/boot
echo "uid=$(id -u)"
L=$(pm list packages 2>/dev/null)
for p in com.termux com.termux.boot; do echo "$L" | grep -qx "package:$p" && echo "pkg_$p=1" || echo "pkg_$p=0"; done
echo "termux_ver=$(dumpsys package com.termux 2>/dev/null | grep -m 1 versionName= | cut -d= -f2)"
if [ -d "$B" ]; then echo "boot_dir=1"; echo "boot_files=$(ls "$B" 2>/dev/null | tr '\n' ' ')"
elif [ -d "$H" ]; then echo "boot_dir=0"; else echo "boot_dir=?"; fi
if [ -f "$B/$NAME" ]; then echo "boot_script=1"; echo "boot_stamp=$(grep -m 1 -o 'verusproxy-profile: [0-9a-f]*' "$B/$NAME" | cut -d' ' -f2)"; fi
echo "idle=$(dumpsys deviceidle whitelist 2>/dev/null | grep -c ',com.termux,')"
echo "cpuset=$(cat /dev/cpuset/foreground/cpus 2>/dev/null)"
echo "adbprop=$(getprop service.adb.tcp.port)"
D=$(dumpsys battery 2>/dev/null)
echo "bat_stopped=$(echo "$D" | grep -c 'UPDATES STOPPED')"
echo "$D" | awk -F': ' '/^ *AC powered:/ {print "bat_ac=" $2} /^ *USB powered:/ {print "bat_usb=" $2} /^ *level:/ {print "bat_level=" $2} /^ *status:/ {print "bat_status=" $2}'
echo "miners=$(ps -A -o NAME 2>/dev/null | grep -c '^ccminer')"
echo "miner_users=$(ps -A -o USER,NAME 2>/dev/null | awk '$2 ~ /^ccminer/ {print $1}' | tr '\n' ' ')"
TU=$(stat -c %u /data/data/com.termux 2>/dev/null); echo "termux_uid=$TU"
C=/data/data/com.termux/files/usr/var/spool/cron/u0_a$((TU - 10000))
[ -r "$C" ] && echo "cron_wd=$(grep -c '^[^#].*verusproxy-setup loop' "$C")" && echo "cron_kl=$(grep -c '^[^#].*kluster/' "$C")"
echo "crond=$(ps -A -o NAME 2>/dev/null | grep -c '^crond')"
echo "ula=$(pidof tech.ula >/dev/null 2>&1 && echo 1 || echo 0)"
command -v magisk >/dev/null 2>&1 && echo "pol=$(magisk --sqlite 'SELECT uid,policy,until FROM policies' 2>/dev/null | tr '\n' ' ')"
echo "farm_done=1"
`;

// how many wake locks Termux holds, from "dumpsys power". Only the list "Wake Locks: size=N" (up to the first
// line that is not indented) is what is held now: Android 11 also prints a log of locks taken and released
const LOCKS_HELD = String.raw`awk '/^Wake Locks: size=/{f=1;next} !/^ /{f=0} f&&/PARTIAL_WAKE_LOCK +\047termux:service-wakelock\047/&&!/ DISABLED/{n++} END{print n+0}'`;

// second round trip (each script must stay short enough to be piped in): screen, focus, old keep-alive cron
const CHECK_SCRIPT2 = String.raw`
TU=$(stat -c %u /data/data/com.termux 2>/dev/null)
C=/data/data/com.termux/files/usr/var/spool/cron/u0_a$((TU - 10000))
[ -r "$C" ] && echo "cron_ka=$(grep -c '^[^#].*keep-alive.sh' "$C")"
echo "screen=$(dumpsys nfc 2>/dev/null | sed -n 's/.*mScreenState=//p' | head -n 1)"
W=$(dumpsys power 2>/dev/null)
echo "wake=$(echo "$W" | sed -n 's/.*mWakefulness=//p' | head -n 1)"
case "$W" in *'Wake Locks: size='*) echo "wakelock=$(echo "$W" | ${LOCKS_HELD})";; esac
O=$(dumpsys window 2>/dev/null|grep -m1 mCurrentFocus|grep -o 'com\.termux/[A-Za-z.]*')
echo "focus=$O"; [ "$O" ] || echo "asleep=$(dumpsys activity activities|grep -cE 'Sleeping=true|dShowing=true')"
F=/data/data/com.termux/files/home/.verusproxy
[ -f $F/led.conf ] && echo "led_hash=$(grep -v -E '^(TARGET_KHS|FINDME_UNTIL)=' $F/led.conf | md5sum | cut -c1-8)" && echo "led_target=$(sed -n 's/^TARGET_KHS=//p' $F/led.conf)"
echo "led_state=$(cat $F/led.state 2>/dev/null)"
P=$(cat $F/led.lock/pid 2>/dev/null); [ -n "$P" ] && kill -0 $P 2>/dev/null && echo led_run=1
echo "hw=$({ [ -e /sys/class/sec/led/led_blink ] && echo led-sec; [ -e /sys/class/leds/led_r ] && echo led-rgb; ls /sys/class/leds | grep -m 1 -i -E 'torch|flash'; [ -e /sys/class/camera/flash/rear_torch_flash ] && echo torch-cam; [ -e /sys/class/timed_output/vibrator/enable ] && echo vib; cmd -l 2>/dev/null | grep -q -x '  vibrator' && echo vib-cmd; pm list packages com.termux.api | grep -q api && echo termux-api; } | tr '\n' ' ')"
for p in com.termux com.termux.boot com.termux.api; do echo "sig_$p=$(dumpsys package $p 2>/dev/null | grep -m 1 -o 'signatures:\[[0-9a-f, ]*\]' | sed 's/signatures:\[//; s/[] ,]//g')"; done
echo "lock_off=$(locksettings get-disabled 2>/dev/null | tail -n 1)"
echo "farm2_done=1"
`;

// signing certificates as Android shows them (Signature.hashCode in dumpsys package): who built the app.
// All Termux apps must come from the same source, and switching source means reinstalling Termux, which
// deletes everything in Termux (its home, packages and the miner).
const TERMUX_SIGNERS = { '7c3fcce': 'fdroid', 'db86cf3c': 'github' };

// third round trip: the benchmark job runner and the synced keys
const CHECK_SCRIPT3 = String.raw`
H=/data/data/com.termux/files/home; [ -f $H/.verus-runner.conf ] && echo "runner_conf=$(sed -n 's/^PHONE=//p' $H/.verus-runner.conf)"; [ -f $H/phone-runner.sh ] && echo "runner_ver=$(sed -n 's/^RUNNER_VERSION=//p' $H/phone-runner.sh)"
RP=$(cat $H/.verus-runner.pid 2>/dev/null); [ -n "$RP" ] && kill -0 $RP 2>/dev/null && echo runner_run=1; [ -f $H/.ssh/verus_jobs_key.pub ] && echo "runner_key=$(cut -d' ' -f2 $H/.ssh/verus_jobs_key.pub | cut -c1-16)" && echo "runner_pub=$(head -n 1 $H/.ssh/verus_jobs_key.pub | tr -cd 'A-Za-z0-9+/=@._ -' | cut -c1-200)"; [ -d $H/verus-phone-jobs/.git ] && echo runner_repo=1
[ -f $H/.verusproxy/miner.paused ] && { echo miner_paused=1; ps -A -o ARGS 2>/dev/null | grep -q -E '[v]erus-runs/(scripts|work-)' && echo job_run=1; }
[ -f $H/.verusproxy/cable ] && echo "cable=$(cat $H/.verusproxy/cable) $(settings get global wifi_on)"
[ -f $H/.verusproxy/hold ] && echo "hold=$(sed -n 's/^UNTIL=//p' $H/.verusproxy/hold)"; echo "led_v=$(cat $H/.verusproxy/led.lock/v 2>/dev/null)"; [ -f "$BS" ] && echo "boot_v=$(sed -n "s/^BOOT_V='\([0-9]*\)'$/\1/p" "$BS")"
[ -n "$MB" ] && { [ -x "$MB" ] && echo miner_bin=1 || echo miner_bin=0; }; [ -n "$MC" ] && { [ -s "$MC" ] && echo miner_conf=1 || echo miner_conf=0; }
[ -n "$MC" ] && [ -r "$MC" ] && { echo "miner_cfg_len=$(wc -c < "$MC")"; printf 'miner_cfg=%s\n' "$(head -c ${CONF_MAX} "$MC" | tr '\r\n' '  ')"; }
U=/data/data/com.termux/files/usr/bin; if [ -x $U/sh ]; then X=; E=; M=; for t in "git --version" "ssh -V" "curl --version"; do set -- $t; [ -x $U/$1 ] || { M="$M $1"; continue; }; o=$($U/$1 $2 2>&1 >/dev/null) || { X="$X $1"; [ -n "$E" ] || E=$(echo "$o" | head -n 1 | cut -c1-120); }; done; echo "pkg_bad=$X"; echo "pkg_missing=$M"; echo "pkg_err=$E"; fi
if [ "$(id -u)" = 0 ]; then TU=$(stat -c %u /data/data/com.termux 2>/dev/null); F=; for f in $H/.termux $H/.termux/* $H/.termux/boot/* $H/.ssh $H/.ssh/*; do [ -e "$f" ] && [ "$(stat -c %u "$f")" != "$TU" ] && F="$F $f"; done; echo "foreign=$F"; fi
echo "farm3_done=1"
`;

// ---- status LED / find me ------------------------------------------------------
function hexColor(v, d) { v = String(v || '').replace(/^#|^0x/i, ''); return /^[0-9a-fA-F]{6}$/.test(v) ? v.toUpperCase() : d; }
// what the phone's LED loop reads (~/.verusproxy/led.conf); FINDME_UNTIL and TARGET_KHS change without
// counting as drift
function ledConf(profile, targetKhs, findUntil) {
    let lines = [
        'LED=' + (profile.statusLed === false ? 0 : 1),
        'OK_PCT=' + (Number(profile.ledOkPct) || 90),
        'SLOW_PCT=' + (Number(profile.ledSlowPct) || 70),
        'COLOR_OK=' + hexColor(profile.ledColorOk, '0000FF'),
        'COLOR_BAD=' + hexColor(profile.ledColorBad, 'FF3000'),
        'COLOR_FIND=' + (String(profile.ledColorFind).toLowerCase() === 'cycle' ? 'CYCLE' : hexColor(profile.ledColorFind, 'FF00FF')),
        'FIND_TORCH=' + (profile.findTorch === false ? 0 : 1),
        'FIND_VIBRATE=' + (profile.findVibrate === false ? 0 : 1),
        'FIND_SOUND=' + (profile.findSound === true ? 1 : 0)
    ];
    let hash = require('crypto').createHash('md5').update(lines.join('\n') + '\n').digest('hex').slice(0, 8);
    let text = lines.slice(0, 1).concat(['TARGET_KHS=' + Math.round(targetKhs || 0)], lines.slice(1), ['FINDME_UNTIL=' + Math.floor((findUntil || 0) / 1000)]).join('\n') + '\n';
    return { text, hash };
}

// the miner program and its settings file on the phone, from miner.path and the profile's "-c FILE",
// with ~ as Termux's home (the check runs as root or shell, not as the Termux user)
const TERMUX_HOME = '/data/data/com.termux/files/home';
function minerFiles(minerPath, minerArgs) {
    let abs = (p) => { p = String(p || ''); return p.startsWith('~/') ? TERMUX_HOME + p.slice(1) : p; };
    let m = String(minerArgs || '').match(/(?:^|\s)(?:-c|--config)[ =](\S+)/);
    let ok = (p) => /^[A-Za-z0-9._\/~-]+$/.test(p);
    let bin = String(minerPath || '~/ccminer/ccminer-verus'), conf = m ? m[1] : null;
    return { bin: ok(bin) ? bin : null, conf: conf && ok(conf) ? conf : null, binAbs: ok(bin) ? abs(bin) : null, confAbs: conf && ok(conf) ? abs(conf) : null };
}

// boot scripts the profile replaces that are (still) among these files. start-kluster.sh has a check of its own
function retired(profile, files) {
    let name = cleanScriptName(profile.bootScript);
    return (Array.isArray(profile.retireBootScripts) ? profile.retireBootScripts : []).map(f => String(f).replace(/[^A-Za-z0-9._-]/g, ''))
        .filter(f => f && f !== name && (files || []).includes(f) && !(f === 'start-kluster.sh' && profile.klusterOff && profile.minerEnv === 'termux'));
}

function cleanScriptName(s) { return String(s || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 60) || 'verusproxy-setup'; }

// root policies from `magisk --sqlite`: "policy=2|uid=10154|until=0 ..." -> { uid: {policy, until} }
function parsePolicies(s) {
    let out = {};
    for (let row of String(s || '').trim().split(/\s+/)) {
        let o = {};
        for (let kv of row.split('|')) { let i = kv.indexOf('='); if (i > 0) o[kv.slice(0, i)] = kv.slice(i + 1); }
        if (o.uid) out[o.uid] = { policy: Number(o.policy), until: Number(o.until) };
    }
    return out;
}

// compare the phone's answers with the profile. item.ok: true | false | null (could not tell)
function evaluate(kv, profile, stamp, w, opts) {
    // (opts.runnerName: the phone's name in verus-phone-jobs, its short worker name)
    opts = opts || {};
    let ledRefresh = false, conf = null;
    let items = [];
    let add = (key, label, ok, want, have) => items.push({ key, label, ok, want: want === undefined ? null : String(want), have: have === undefined || have === null ? null : String(have) });
    let root = kv.uid === '0';
    let needRoot = root ? null : 'needs root over ADB';

    let termux = kv['pkg_com.termux'] === '1', boot = kv['pkg_com.termux.boot'] === '1';
    add('termux', 'Termux installed', termux, 'installed', termux ? kv.termux_ver || 'installed' : 'missing');
    if (profile.termuxVersion) add('termuxVersion', 'Termux version', termux ? kv.termux_ver === profile.termuxVersion : false, profile.termuxVersion, kv.termux_ver || (termux ? '?' : 'missing'));
    add('termuxBoot', 'Termux:Boot installed', boot, 'installed', boot ? 'installed' : 'missing');

    let name = cleanScriptName(profile.bootScript);
    if (kv.boot_dir === '1' || kv.boot_dir === '0') {
        let present = kv.boot_script === '1';
        add('bootScript', 'Boot script ~/.termux/boot/' + name, present, 'present', present ? 'present' : (kv.boot_dir === '1' ? 'missing (boot dir has: ' + ((kv.boot_files || '').trim() || 'nothing') + ')' : 'missing (no ~/.termux/boot)'));
        if (present) add('bootStamp', 'Boot script profile stamp', kv.boot_stamp === stamp, stamp, kv.boot_stamp || 'no stamp');
        let old = present ? retired(profile, String(kv.boot_files || '').split(/\s+/)) : [];
        if (old.length) add('bootRetire', 'Replaced boot scripts moved away', false, 'none left', 'still there: ' + old.join(' '));
    } else {
        add('bootScript', 'Boot script ~/.termux/boot/' + name, null, 'present', needRoot || 'unreadable');
    }

    if (profile.batteryOptimisationOff) add('batteryOptimisation', 'Battery optimisation off for Termux', Number(kv.idle) > 0, 'com.termux whitelisted', Number(kv.idle) > 0 ? 'whitelisted' : 'not whitelisted');

    if (profile.magiskAutoGrant) {
        let want = 'Termux + Shell allowed forever';
        // without root the policy list can't be read, but su having failed already says Shell isn't allowed
        if (!root) add('magiskGrant', 'Magisk root granted to Termux and Shell', w && w.inv && w.inv.root && w.inv.root.su ? false : null, want, 'Shell not granted (Termux: needs root over ADB to read)');
        else if (kv.pol === undefined) add('magiskGrant', 'Magisk root granted to Termux and Shell', false, want, 'no magisk tool');
        else {
            let pol = parsePolicies(kv.pol);
            let okUid = (u) => pol[u] && pol[u].policy === 2 && pol[u].until === 0;
            let tu = kv.termux_uid || '';
            let missing = [tu && !okUid(tu) ? 'Termux (uid ' + tu + ')' : null, !okUid('2000') ? 'Shell' : null].filter(Boolean);
            add('magiskGrant', 'Magisk root granted to Termux and Shell', !!tu && missing.length === 0, want, missing.length ? 'not granted: ' + missing.join(', ') : 'granted');
        }
    }

    if (profile.cpuset) add('cpuset', 'Foreground cpuset', kv.cpuset ? kv.cpuset === String(profile.cpuset) : null, profile.cpuset, kv.cpuset || 'unreadable');

    if (profile.adbWifiPort) {
        let open = !!(w && w.conn && w.conn.adbPort);
        add('adbWifiPort', 'ADB over WiFi port', kv.adbprop === String(profile.adbWifiPort), profile.adbWifiPort, (kv.adbprop || 'not set') + (open ? ', open' : ''));
    }

    if (profile.batterySpoof !== undefined && profile.batterySpoof !== '') {
        let spoofed = Number(kv.bat_stopped) > 0;
        let have = spoofed ? 'spoofed (level ' + (kv.bat_level || '?') + ', status ' + (kv.bat_status || '?') + ')' : 'real battery (AC ' + (kv.bat_ac || '?') + ', USB ' + (kv.bat_usb || '?') + ', level ' + (kv.bat_level || '?') + ')';
        add('batterySpoof', 'Battery spoof', spoofed === !!profile.batterySpoof, profile.batterySpoof ? 'spoofed' : 'real', have);
    }

    let n = kv.miners === undefined || kv.miners === '' ? null : Number(kv.miners);
    // a miner stopped by the watchdog for a benchmark job (verus-phone-jobs) is fine
    let paused = kv.miner_paused === '1';
    add('ccminer', 'ccminer running once', n === null ? null : n === 1 || (paused && n <= 1), '1 process', n === null ? 'unknown' : n === 0 ? (paused ? 'paused for a benchmark job' : 'not running') : n === 1 ? 'running once' : 'running ' + n + ' times' + (paused ? ' (benchmark job)' : ''));

    if (profile.minerEnv && profile.minerEnv !== 'none' && n) {
        // Termux's user is u0_a<uid-10000>; anything else running ccminer is another app (UserLAnd)
        let tu = Number(kv.termux_uid) >= 10000 ? 'u0_a' + (Number(kv.termux_uid) - 10000) : null;
        let users = String(kv.miner_users || '').trim().split(/\s+/).filter(Boolean);
        let where = tu ? Array.from(new Set(users.map(u => (u === tu ? 'termux' : 'userland')))) : [];
        add('minerEnv', 'Miner runs in', where.length ? where.length === 1 && where[0] === profile.minerEnv : null, profile.minerEnv, where.length ? where.join(' + ') : 'unknown');
    }

    // a fresh phone has neither: the boot script would start a miner that isn't there
    if (profile.minerEnv === 'termux' && kv.farm3_done === '1') {
        let mf = opts.minerFiles || {};
        if (mf.bin) add('minerProgram', 'Miner program ' + mf.bin, kv.miner_bin === '1' ? true : kv.miner_bin === '0' ? (root ? false : null) : null, 'installed', kv.miner_bin === '1' ? 'installed' : root ? 'missing' : needRoot);
        if (mf.conf) {
            // not only there, but right: a phone that mines somewhere else, or under another phone's name, has a
            // settings file too
            let mc = opts.minerConf || {}, want = mc.pools ? 'pool ' + mc.pools.join(', then ') + ', own worker name' + (mc.threads ? ', ' + mc.threads + ' threads' : '') : 'present (pool + worker name)';
            if (kv.miner_conf === '1') { conf = compareConf(kv.miner_cfg, kv.miner_cfg_len, opts.minerConf, opts.names); add('minerConf', 'Miner settings ' + mf.conf, conf.ok, want, conf.have); }
            else add('minerConf', 'Miner settings ' + mf.conf, kv.miner_conf === '0' ? (root ? false : null) : null, want, root ? 'missing' : needRoot);
        }
    }

    if (profile.minerBuild) {
        let mb = w && w.minerBin;
        let want = String(profile.minerBuild);
        if (!mb || !mb.ts || mb.error) add('minerBuild', 'Miner build', null, want, mb && mb.error ? 'unknown: ' + mb.error : 'not checked yet (miner check over SSH)');
        else {
            let c = (mb.build && mb.build.commit) || '', sha = mb.sha || '';
            let ok = (c && c.startsWith(want)) || (sha && sha.startsWith(want)) || mb.variant === want;
            add('minerBuild', 'Miner build', !!ok, want, [mb.variant, c ? c.slice(0, 10) : null, sha ? 'sha ' + sha.slice(0, 10) : null].filter(Boolean).join(', ') || 'unknown');
        }
    }

    // backups for the boot script's watchdog and the old Kluster setup (Termux miners only)
    let termuxMiner = profile.minerEnv === 'termux';
    if (profile.cronWatchdog && termuxMiner) {
        let crond = Number(kv.crond) > 0;
        if (kv.cron_wd === undefined) add('cronWatchdog', 'Watchdog backup in crontab', root ? false : null, 'every 5 min, crond running', root ? 'no crontab yet' + (crond ? '' : ', crond not running') : needRoot);
        else add('cronWatchdog', 'Watchdog backup in crontab', Number(kv.cron_wd) > 0 && crond, 'every 5 min, crond running', (Number(kv.cron_wd) > 0 ? 'in crontab' : 'missing') + (crond ? '' : ', crond not running'));
    }
    // no lock screen, not even swipe: Android turns the screen off again 10 s after a wake-up while one shows
    // (on by default; "lockScreenOff": false in the farm profile leaves it alone)
    if (profile.lockScreenOff !== false && kv.farm2_done === '1') {
        let off = /^(true|false)$/.test(kv.lock_off || '') ? kv.lock_off === 'true' : null;
        add('lockScreen', 'Lock screen off', off, 'no lock screen', off === null ? 'unreadable' : off ? 'off' : 'on');
    }
    if (profile.keepForeground && termuxMiner && kv.farm2_done === '1') {
        // Termux in front with the screen on and unlocked: Android then gives it the big cores at full speed
        let front = /^com\.termux\//.test(kv.focus || '');
        let on = kv.screen ? kv.screen === 'ON_UNLOCKED' : kv.wake === 'Awake';
        add('foreground', 'Termux in front, screen on and unlocked', front && on, 'Termux in front, ON_UNLOCKED',
            !front && on && Number(kv.asleep) > 0 ? 'no window: Android counts the phone as asleep or locked' : (kv.screen || (kv.wake ? 'screen ' + kv.wake : 'screen ?')) + ', in front: ' + (front ? 'Termux' : 'another window'));
    }
    // Termux's wake lock, as Android lists it now: without it the phone sleeps once its screen is off, and
    // the miner with it. (A lock Doze has switched off, "DISABLED", does not count)
    if (termux && termuxMiner && kv.farm2_done === '1') {
        let held = kv.wakelock === undefined || kv.wakelock === '' ? null : Number(kv.wakelock) > 0;
        add('wakeLock', 'Termux wake lock held', held, 'held', held === null ? 'unreadable' : held ? 'held' : 'not held: the phone sleeps when its screen is off');
    }
    if (profile.klusterOff && termuxMiner) {
        let files = String(kv.boot_files || '').split(/\s+/);
        let lines = kv.cron_kl === undefined ? null : Number(kv.cron_kl) + (profile.keepForeground ? Number(kv.cron_ka || 0) : 0);
        let bootKl = files.includes('start-kluster.sh');
        let have = [lines ? lines + ' Kluster/keep-alive cron line' + (lines > 1 ? 's' : '') + ' active' : null, bootKl ? 'start-kluster.sh in boot' : null].filter(Boolean).join(', ');
        add('kluster', 'Old Kluster / keep-alive setup off', lines === null && !bootKl ? null : !lines && !bootKl, 'no Kluster cron lines or boot script', have || (lines === null ? needRoot || 'crontab unreadable' : 'off'));
    }
    // which way the phone goes now. Plugged in or not is never a fault of its setup, so this only tells
    if (cableOn(profile) && kv.farm3_done === '1') {
        let [c, on] = String(kv.cable || '').split(' '), wifi = /^[12]$/.test(on) ? ', WiFi on' : /^[03]$/.test(on) ? ', WiFi off' : '';
        let have = { up: 'on the cable', down: 'on the cable, but the proxy is away', gone: 'no cable' }[c];
        add('cable', 'USB cable first, WiFi as backup', have ? true : null, 'the watchdog looks after it', have ? have + wifi : needRoot || 'not yet: needs the new boot script');
    }
    if (profile.statusLed !== false && termuxMiner && kv.farm2_done === '1' && opts.led) {
        let want = opts.led.hash, tgt = Number(kv.led_target) || 0, wantT = opts.led.target || 0;
        let tOk = !wantT || (tgt > 0 && Math.abs(tgt - wantT) / wantT < 0.1);
        let st = String(kv.led_state || '').split(' ')[0] || null;
        // an outdated speed target alone is not drift: the check refreshes it by itself (Farm.checkOne)
        let ok = root ? kv.led_hash === want && kv.led_run === '1' : null;
        if (ok && !tOk) ledRefresh = true;
        // (scripts before 14 don't say which one it is)
        let old = kv.led_run === '1' && Number(kv.boot_v) >= 14 && kv.led_v !== kv.boot_v;
        if (ok && old) ok = false;
        add('statusLed', 'Status LED', ok, 'running, settings up to date', ok === false && old && kv.led_hash === want ? 'the loop of an older script still runs' : !kv.led_hash ? 'not set up' : kv.led_hash !== want ? 'old settings' : kv.led_run !== '1' ? (root ? 'loop not running' : needRoot) : 'showing ' + (st || '?') + (!tOk ? ' (speed target ' + tgt + ' → ' + Math.round(wantT) + ' kH/s, updating)' : ''));
    }
    if (profile.termuxSource && kv.farm2_done === '1') {
        let src = {};
        for (let [p, label] of [['com.termux', 'Termux'], ['com.termux.boot', 'Termux:Boot'], ['com.termux.api', 'Termux:API']]) {
            let s = kv['sig_' + p];
            if (s) src[label] = TERMUX_SIGNERS[s] || 'other (' + s + ')';
        }
        let vals = Object.values(src);
        let all = vals.length && vals.every(v => v === profile.termuxSource);
        add('termuxSource', 'Termux apps from ' + profile.termuxSource, vals.length ? !!all : null, 'all ' + profile.termuxSource,
            vals.length ? (new Set(vals).size === 1 ? 'all ' + vals[0] : 'mixed: ' + Object.entries(src).map(([k, v]) => k + ' ' + v).join(', ')) : 'not installed');
    }
    if (profile.runner !== false && termuxMiner && kv.farm3_done === '1' && opts.runnerName) {
        let ok = kv.runner_conf === opts.runnerName && !!kv.runner_ver && kv.runner_repo === '1' && kv.runner_run === '1';
        add('runner', 'Benchmark job runner', root ? ok : null, 'running as ' + opts.runnerName,
            !kv.runner_ver ? 'not installed' : kv.runner_conf !== opts.runnerName ? 'set up as ' + (kv.runner_conf || 'nothing') : kv.runner_repo !== '1' ? 'waiting for its deploy key on GitHub' : kv.runner_run !== '1' ? 'not running' : 'running (v' + kv.runner_ver + ')');
    }
    let abWant = autoboot.wantVariant(profile, w && w.inv && w.inv.model);
    if (abWant && kv.farm3_done === '1') {
        let ver = profile.magiskAutobootVersion || 'v2.0.0';
        let a = autoboot.evaluate(kv, abWant, ver);
        add('autoboot', 'Magisk autoboot (' + abWant + ' build)', root ? a.ok : null, ver + ' ' + abWant, root ? a.have : needRoot);
    }
    if (opts.keys && kv.farm3_done === '1') {
        let k = keys.evaluateKeys(kv, opts.keys);
        add('keys', 'ADB and SSH keys in sync', root ? k.ok : null, opts.keys.adb.length + ' ADB + ' + opts.keys.ssh.length + ' SSH keys from the box list', root ? k.have : needRoot);
    }
    // Termux's own tools still start: a partial "pkg install" can upgrade git, ssh or curl past the
    // openssl the phone has ("CANNOT LINK EXECUTABLE git: library libcrypto.so.4 not found"). The job
    // runner then can't pull or push and later builds fail. Fixed by a full package upgrade.
    if (termuxMiner && kv.farm3_done === '1') {
        let checked = kv.pkg_bad !== undefined;
        let broken = String(kv.pkg_bad || '').trim().split(/\s+/).filter(Boolean);
        // a missing tool counts too: the job runner needs git, the box needs ssh (openssh)
        let missing = String(kv.pkg_missing || '').trim().split(/\s+/).filter(Boolean);
        let have = [broken.length ? broken.join(', ') + ' broken' + (kv.pkg_err ? ': ' + kv.pkg_err : '') : '', missing.length ? missing.join(', ') + ' not installed' : ''].filter(Boolean).join('; ');
        add('termuxPackages', 'Termux packages work (git, ssh, curl)', checked ? !broken.length && !missing.length : null, 'git, ssh and curl start',
            !checked ? needRoot || 'unreadable' : have || 'all start');
    }
    // files in Termux's home that root created (old setups, "su" sessions): the Termux user can't change
    // them, so writing the boot script, retiring old ones or syncing keys fails with Permission denied
    if (termux && kv.foreign !== undefined) {
        let f = String(kv.foreign || '').trim().split(/\s+/).filter(Boolean).map(p => p.replace(/^\/data\/data\/com\.termux\/files\/home\//, ''));
        add('homeOwner', 'Termux files owned by Termux (~/.termux, ~/.ssh)', f.length === 0, 'all owned by Termux', f.length ? 'owned by another user: ' + f.join(' ') : 'all owned by Termux');
    }
    // SSH as the Termux user: every fix below except ADB ones needs it. Probed from the box.
    if (termux && termuxMiner && opts.sshProbe) add('sshd', 'SSH login to Termux (port ' + opts.sshProbe.port + ')', opts.sshProbe.ok, 'answers', opts.sshProbe.have);
    if (profile.userlandOff && termuxMiner) add('userland', 'UserLAnd app stopped', kv.ula === '0', 'not running', kv.ula === '1' ? 'running' : 'stopped');

    let bad = items.filter(i => i.ok === false);
    let notSetUp = !termux || !boot || items.some(i => i.key === 'bootScript' && i.ok === false);
    let status = notSetUp ? 'not set up' : bad.length ? 'drifted' : 'in sync';
    return { status, root, items, drift: bad.map(i => i.key), unknown: items.filter(i => i.ok === null).map(i => i.key),
        runnerKey: kv.runner_key || null, ledRefresh,
        // a benchmark job has the CPU; the hold file on the phone (seconds, 0 = no end; null = none, undefined =
        // could not look); the version of its boot script; the worker name its miner settings may keep
        job: paused && kv.job_run === '1', complete: kv.farm2_done === '1' && kv.farm3_done === '1', holdFile: root && kv.farm3_done === '1' ? (kv.hold === undefined ? null : Number(kv.hold) || 0) : undefined, bootV: Number(kv.boot_v) || null, confWorker: (conf && conf.worker) || null, confWallet: (conf && conf.wallet) || null,
        // the full public deploy key, shown while GitHub does not accept it yet (add it there by hand)
        deployKey: kv.runner_pub && kv.runner_ver && kv.runner_repo !== '1' ? { key: kv.runner_pub, repo: profile.runnerRepo || 'git@github.com:zzpajk/verus-phone-jobs.git' } : null,
        hw: String(kv.hw || '').trim().split(/\s+/).filter(Boolean), led: kv.led_state ? { state: kv.led_state.split(' ')[0], khs: Number(kv.led_state.split(' ')[1]) || 0, ts: Number(kv.led_state.split(' ')[2]) * 1000 || null } : null,
        termuxUid: Number(kv.termux_uid) || null, bootFiles: String(kv.boot_files || '').trim().split(/\s+/).filter(Boolean), miners: n };
}

// does sshd answer? It sends "SSH-2.0-..." first; one left running under a replaced OpenSSH accepts the
// connection and then resets it ("kex_exchange_identification: Connection reset by peer")
function probeSsh(ip, port, timeoutMs) {
    return new Promise(resolve => {
        let buf = '', done = false;
        let sock = require('net').connect({ host: ip, port });
        let end = (ok, have) => { if (done) return; done = true; sock.destroy(); resolve({ ok, have, port }); };
        sock.setTimeout(timeoutMs || 6000, () => end(false, buf ? 'no SSH banner' : 'no answer (timed out)'));
        sock.on('data', d => { buf += d; if (/^SSH-/.test(buf)) end(true, buf.split(/\r?\n/)[0].slice(0, 40)); else if (buf.length > 255) end(false, 'not SSH'); });
        sock.on('error', e => end(false, e.code === 'ECONNREFUSED' ? 'nothing listening (sshd not running)' : e.code === 'ECONNRESET' ? 'connection reset (sshd needs a restart)' : (e.code || e.message)));
        sock.on('close', () => end(false, 'closed before the banner (sshd needs a restart)'));
    });
}

// one device: run the script over ADB (as root when the phone gives the ADB shell root)
// opts: what evaluate() compares with: led, runnerName, keys, minerFiles, minerConf, names, sshProbe
async function checkDevice(adb, w, prof, opts) {
    opts = opts || {};
    let serial = adb.serial(w.ip), mf = opts.minerFiles, name = cleanScriptName(prof.profile.bootScript);
    let script = 'NAME=' + name + '\n' + CHECK_SCRIPT;
    // try root whenever the phone has su: a grant given since the last device-info read counts at once
    let wantRoot = !(w.inv && w.inv.root && w.inv.root.su === false);
    let r = await adb.shell(serial, script, { root: wantRoot, timeoutMs: 45000 });
    let kv = parseKv(r.out);
    if (kv.farm_done !== '1' && wantRoot) { wantRoot = false; r = await adb.shell(serial, script, { root: false, timeoutMs: 45000 }); kv = parseKv(r.out); }
    if (kv.farm_done === '1') {
        let r2 = await adb.shell(serial, CHECK_SCRIPT2, { root: wantRoot, timeoutMs: 30000 });
        Object.assign(kv, parseKv(r2.out));
        let pre = 'BS=' + TERMUX_HOME + '/.termux/boot/' + name + (mf && (mf.binAbs || mf.confAbs) ? '; MB=' + q(mf.binAbs || '') + '; MC=' + q(mf.confAbs || '') : '') + '\n';
        let r3 = await adb.shell(serial, pre + CHECK_SCRIPT3 + keys.KEYS_CHECK + autoboot.CHECK, { root: wantRoot, timeoutMs: 20000 });
        Object.assign(kv, parseKv(r3.out));
    }
    let base = { ts: Date.now(), stamp: prof.stamp, settings: prof.settings, profileFrom: prof.from };
    if (kv.farm_done !== '1') return Object.assign(base, { status: 'error', error: r.error || (r.timedOut ? 'timed out' : (r.err || r.out || 'no answer').trim().slice(0, 200)), items: [] });
    return Object.assign(base, evaluate(kv, prof.profile, prof.stamp, w, opts), { error: null });
}

// ---- fixing drift ------------------------------------------------------------
// Only items the last check found drifted get a step. Each step runs over:
//   adb      ADB shell (no root needed)
//   root     ADB shell through su when the ADB shell has root, else Termux's su over SSH
//   ssh      SSH as the Termux user (files in Termux's home keep the right owner and SELinux label)
// Things that need a person or another feature are listed as manual, never attempted.
function planFixes(farm, profile, stamp, opts) {
    opts = opts || {};
    let steps = [], manual = [];
    let rootVia = farm.root ? 'adb-root' : 'ssh-su';
    let bad = new Set((farm.items || []).filter(i => i.ok === false).map(i => i.key));
    let name = boot.generate ? String(profile.bootScript || 'verusproxy-setup').replace(/[^A-Za-z0-9._-]/g, '') || 'verusproxy-setup' : '';
    let step = (key, via, what, cmd) => steps.push({ key, via, what, cmd });

    if (bad.has('termux')) manual.push({ key: 'termux', what: 'Install Termux (' + (profile.termuxApk || 'github') + ')' });
    if (bad.has('termuxVersion')) manual.push({ key: 'termuxVersion', what: 'Install Termux ' + profile.termuxVersion + ' (' + (profile.termuxApk || 'github') + ')' });
    if (bad.has('termuxBoot')) manual.push({ key: 'termuxBoot', what: 'Install Termux:Boot (' + (profile.bootApk || 'github') + ') and open it once' });
    let termuxOk = !bad.has('termux');

    // first, over ADB root: give root-created files back to Termux, then make SSH work, since nearly
    // every later step runs over SSH
    let T = '/data/data/com.termux/files', tuid = Number(farm.termuxUid);
    if (termuxOk && bad.has('homeOwner')) {
        let f = ((farm.items.find(i => i.key === 'homeOwner') || {}).have || '').replace(/^owned by another user: /, '').split(/\s+/).filter(p => /^\.(termux|ssh)(\/[^\/]+)*$/.test(p) && !/(^|\/)\.\.(\/|$)/.test(p));
        if (farm.root && tuid && f.length) step('homeOwner', 'adb-root', 'Give ' + f.join(', ') + ' back to the Termux user (uid ' + tuid + ')',
            // (ssh refuses a key file of its own user that others can read)
            'cd ' + T + '/home && ' + boot.handOver(f.map(q).join(' ')) + (f.some(p => p.startsWith('.ssh')) ? ' && chmod go-rwx ' + f.filter(p => p.startsWith('.ssh')).map(q).join(' ') : '') + ' && echo owned');
        else manual.push({ key: 'homeOwner', what: 'Files in Termux\'s home are owned by another user (needs root over ADB to fix): ' + f.join(' ') });
    }
    // a new phone has no openssh yet: install the packages before anything that needs sshd. That step starts it too
    let fresh = termuxOk && bad.has('sshd') && bad.has('termuxPackages') && farm.root && !!tuid;
    let packagesStep = () => {
        // as the Termux user; through ADB root when possible, since a broken openssh can also stop SSH logins.
        // Android only lets processes in group inet (3003) use the network, and "su UID" alone drops it, so
        // apt could not resolve the mirror: run with -g UID -G 3003 (Magisk su;
        // the options go before the user: Magisk 31 passes anything after it to the shell).
        // The upgrade replaces OpenSSH under the running sshd, which then resets every new login: restart it.
        let up = APT_O + 'dpkg --configure -a --force-confdef --force-confold; apt-get update -q && apt-get -y -q $O full-upgrade 2>&1 | tail -n 3; ' +
            'apt-get -y -q $O install git openssh curl screen 2>&1 | tail -n 1; ' + MINER_LIBS + '; git --version && ssh -V && curl --version | head -n 1 && echo upgraded';
        let env = 'PATH=' + T + '/usr/bin:$PATH HOME=' + T + '/home PREFIX=' + T + '/usr TMPDIR=' + T + '/usr/tmp';
        let uid = Number(farm.termuxUid);
        if (farm.root && uid) step('termuxPackages', 'adb-root', fresh ? 'Install openssh, git, curl, screen and the miner libraries in Termux, upgrade its packages, then start sshd' : 'Upgrade all Termux packages and the miner libraries, then restart sshd (pkg upgrade; mining keeps running)',
            'su -g ' + uid + ' -G 3003 ' + uid + ' -c ' + q(env + ' sh -c ' + q(up + '; pkill -x sshd; sleep 1; sshd && sleep 1 && pgrep -x sshd >/dev/null && echo "sshd restarted"')));
        else step('termuxPackages', 'ssh', 'Upgrade all Termux packages and the miner libraries, then restart sshd (pkg upgrade; mining keeps running)',
            up + '; (sleep 3; pkill -x sshd; sleep 1; sshd) </dev/null >/dev/null 2>&1 &');
        steps[steps.length - 1].timeoutMs = 900000;
        if (fresh) steps[steps.length - 1].startsSshd = true;
    };
    if (fresh) packagesStep();
    else if (termuxOk && bad.has('sshd')) {
        if (farm.root && tuid) {
            // as the Termux user with the network group (Magisk su), so it runs exactly like Termux's own sshd
            step('sshd', 'adb-root', 'Start sshd as the Termux user (stops a stale one first)',
                'su -g ' + tuid + ' -G 3003 ' + tuid + ' -c ' + q('export PATH=' + T + '/usr/bin:$PATH HOME=' + T + '/home PREFIX=' + T + '/usr TMPDIR=' + T + '/usr/tmp; ' +
                    '[ -x ' + T + '/usr/bin/sshd ] || { echo "openssh is not installed in Termux (pkg install openssh)"; exit 1; }; pkill -x sshd; sleep 1; sshd && sleep 1 && pgrep -x sshd >/dev/null && echo started'));
        } else manual.push({ key: 'sshd', what: 'Start sshd in Termux (run `sshd`); fixing it from the box needs root over ADB' });
    }

    // before the boot script takes the wake lock: Termux asks for this on the screen when it is missing then
    if (bad.has('batteryOptimisation')) step('batteryOptimisation', 'adb', 'Turn battery optimisation off for Termux', 'dumpsys deviceidle whitelist +com.termux');
    // a boot script for the wrong miner environment would start a second miner (or none): fix the profile first
    if (termuxOk && bad.has('minerEnv') && (bad.has('bootScript') || bad.has('bootStamp'))) {
        manual.push({ key: 'bootScript', what: 'Not writing the boot script: the miner runs in ' + ((farm.items.find(i => i.key === 'minerEnv') || {}).have || '?') + ' but the profile says ' + profile.minerEnv + '. Set "minerEnv" for this tag or device first.' });
    } else if (termuxOk && (bad.has('bootScript') || bad.has('bootStamp'))) {
        let text = boot.generate(profile, stamp, { minerPath: opts.minerPath, proxyUrl: opts.proxyUrl });
        let b64 = Buffer.from(text).toString('base64');
        step('bootScript', 'ssh', 'Write ~/.termux/boot/' + name + ' (profile ' + stamp + ', ' + text.length + ' bytes)',
            'mkdir -p ~/.termux/boot && echo ' + b64 + ' | base64 -d > ~/.termux/boot/.' + name + '.tmp && chmod 700 ~/.termux/boot/.' + name + '.tmp && mv -f ~/.termux/boot/.' + name + '.tmp ~/.termux/boot/' + name + ' && echo written');
        // the LED loop runs as root: only root can stop it. Before the watchdog, which would start one of its own
        if (bad.has('bootStamp') && !(bad.has('statusLed') && opts.ledConf)) step('bootScript', rootVia, profile.statusLed === false ? 'End the LED loop' : 'Replace the running LED loop', boot.ledLoop(name, profile.statusLed !== false));
        // a copy already running from an older script: replace its watchdog (no boot steps, ADB stays up)
        if (bad.has('bootStamp')) step('bootScript', 'ssh', 'Restart the running watchdog with the new script',
            'P=' + q('termux/boot/' + name + ' (run|loop-run)') + '; pkill -f "$P"; i=0; while pgrep -f "$P" >/dev/null && [ $i -lt 70 ]; do sleep 1; i=$((i+1)); done; pkill -9 -f "$P"; rm -rf ~/.verusproxy/boot.lock; ' +
            'sh ~/.termux/boot/' + name + ' loop && echo restarted');
        if (bad.has('bootStamp')) steps[steps.length - 1].timeoutMs = 100000;   // an old copy may take up to a minute to stop
        let retire = retired(Object.assign({}, profile, { klusterOff: false }), farm.bootFiles);
        if (retire.length) retireStep(retire);
    } else if (termuxOk && bad.has('bootRetire')) retireStep(retired(profile, farm.bootFiles));
    function retireStep(retire) {
        step('bootScript', 'ssh', 'Move replaced boot scripts to ~/.verusproxy/retired-boot: ' + retire.join(', '),
            'mkdir -p ~/.verusproxy/retired-boot && for f in ' + retire.map(q).join(' ') + '; do [ -f ~/.termux/boot/"$f" ] && mv -f ~/.termux/boot/"$f" ~/.verusproxy/retired-boot/"$f" && echo "retired $f"; done; true');
    }
    // crontab: back it up, comment out Kluster lines, add the watchdog backup (after the boot script exists)
    let klusterCron = bad.has('kluster') && (farm.items.find(i => i.key === 'kluster') || {}).have && /cron line/.test(farm.items.find(i => i.key === 'kluster').have);
    if (termuxOk && (bad.has('cronWatchdog') || klusterCron)) {
        let T = '/data/data/com.termux/files';
        let line = '*/5 * * * * PREFIX=' + T + '/usr PATH=' + T + '/usr/bin:/system/bin HOME=' + T + '/home ' + T + '/usr/bin/sh ' + T + '/home/.termux/boot/' + name + ' loop >/dev/null 2>&1';
        let parts = [klusterCron ? 'comment out Kluster lines' : null, bad.has('cronWatchdog') ? 'add the watchdog backup (every 5 min)' : null].filter(Boolean).join(', ');
        step(bad.has('cronWatchdog') ? 'cronWatchdog' : 'kluster', 'ssh', 'Crontab: ' + parts + ' (backup in ~/.verusproxy)',
            (bad.has('cronWatchdog') ? CRON_INSTALL : '') + 'mkdir -p ~/.verusproxy && B=~/.verusproxy/crontab.before-farm-$(date +%Y%m%d-%H%M%S) && { crontab -l > "$B" 2>/dev/null || : > "$B"; } && { ' +
            (klusterCron ? "sed -e 's|^\\([^#].*kluster/.*\\)$|# disabled by verusProxy (Kluster replaced by the farm profile): \\1|'" +
                (profile.keepForeground ? " -e 's|^\\([^#].*keep-alive\\.sh.*\\)$|# disabled by verusProxy (the watchdog keeps Termux in front): \\1|'" : '') + " \"$B\"" : 'cat "$B"') +
            (bad.has('cronWatchdog') ? '; grep -q "verusproxy-setup loop" "$B" || echo ' + q(line) : '') + '; } | crontab - && echo "crontab updated, backup $B"' +
            (bad.has('cronWatchdog') ? ' && crontab -l | grep -q "^[^#].*verusproxy-setup loop"' + CRON_START : ''));
        if (bad.has('cronWatchdog')) steps[steps.length - 1].timeoutMs = 240000;   // a slow mirror when cron has to be installed
    }
    if (bad.has('kluster') && !bad.has('bootScript') && !bad.has('bootStamp') && (farm.bootFiles || []).includes('start-kluster.sh'))
        step('kluster', 'ssh', 'Move start-kluster.sh to ~/.verusproxy/retired-boot', 'mkdir -p ~/.verusproxy/retired-boot && mv -f ~/.termux/boot/start-kluster.sh ~/.verusproxy/retired-boot/start-kluster.sh && echo retired');
    // before the wake-up step, which then finds no lock screen. A PIN, pattern or password can't be removed
    // without knowing it: the setting then stays off and the step fails.
    if (bad.has('lockScreen')) step('lockScreen', 'adb', 'Turn the lock screen off',
        'locksettings set-disabled true >/dev/null 2>&1; wm dismiss-keyguard >/dev/null 2>&1; [ "$(locksettings get-disabled 2>/dev/null | tail -n 1)" = true ] && echo "lock screen off" || ' +
        '{ echo "the lock screen is still on: if the phone has a PIN, pattern or password, remove it in Android\'s settings" >&2; exit 1; }');
    if (bad.has('foreground')) {
        step('foreground', 'adb', 'Wake and unlock the screen, bring Termux to the front',
            'settings put system screen_off_timeout ' + Math.max(1, Number(profile.screenTimeoutMin) || 60) * 60000 + '; (DEEP=1; ' + boot.FRONT + '\n); sleep 1; ' +
            'F=$(dumpsys window 2>/dev/null | grep -m 1 mCurrentFocus); case "$F" in *com.termux/*) echo "in front";; *) echo "Termux still has no window in front: ${F:-unknown}" >&2; exit 1;; esac');
    }
    if (bad.has('statusLed') && opts.ledConf) {
        step('statusLed', 'ssh', 'Write the status LED settings (target ' + Math.round(opts.ledTarget || 0) + ' kH/s) and start the LED loop',
            'mkdir -p ~/.verusproxy && echo ' + Buffer.from(opts.ledConf).toString('base64') + ' | base64 -d > ~/.verusproxy/led.conf && echo written');
        step('statusLed', rootVia, 'Start the LED loop (root)', boot.ledLoop(name));
    }
    if (bad.has('runner') && opts.runnerScript && opts.runnerName) {
        let nm = opts.runnerName.replace(/[^a-z0-9-]/g, '');
        step('runner', 'ssh', 'Benchmark runner: install phone-runner.sh, set it up as ' + nm + ', make its deploy key, start it when GitHub accepts the key',
            'echo ' + Buffer.from(opts.runnerScript).toString('base64') + ' | base64 -d > ~/phone-runner.sh.new && bash -n ~/phone-runner.sh.new && mv -f ~/phone-runner.sh.new ~/phone-runner.sh && chmod +x ~/phone-runner.sh' +
            " && printf 'PHONE=%s\\nDEVICE=%s\\n' " + nm + ' ' + nm + ' > ~/.verus-runner.conf' +
            ' && mkdir -p ~/.ssh && chmod 700 ~/.ssh && { [ -f ~/.ssh/verus_jobs_key ] || ssh-keygen -q -t ed25519 -N "" -C verus-jobs-' + nm + ' -f ~/.ssh/verus_jobs_key; }' +
            ' && export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/verus_jobs_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20"' +
            ' && if timeout 40 git ls-remote ' + (opts.runnerRepo || 'git@github.com:zzpajk/verus-phone-jobs.git') + ' >/dev/null 2>&1; then { [ -d ~/verus-phone-jobs/.git ] || { rm -rf ~/verus-phone-jobs; git clone -q ' + (opts.runnerRepo || 'git@github.com:zzpajk/verus-phone-jobs.git') + ' ~/verus-phone-jobs; }; }; bash ~/phone-runner.sh stop >/dev/null 2>&1; bash ~/phone-runner.sh start; else echo "deploy key not on GitHub yet: $(cat ~/.ssh/verus_jobs_key.pub)"; fi; true');
        steps[steps.length - 1].timeoutMs = 120000;
    }
    if (bad.has('autoboot')) {
        let want = autoboot.wantVariant(profile, opts.model), ver = profile.magiskAutobootVersion || 'v2.0.0';
        let rel = want && autoboot.RELEASES[ver] && autoboot.RELEASES[ver][want];
        if (rel && farm.root) {
            step('autoboot', 'adb-module', 'Install magisk-autoboot ' + ver + ' ' + want + ' build (' + rel.file + ', SHA-256 checked on the box). It replaces the module with the same id and takes effect at the NEXT REBOOT; nothing reboots now.',
                'adb push ' + rel.file + ' /data/local/tmp/vp-autoboot.zip; su -c "magisk --install-module /data/local/tmp/vp-autoboot.zip"; rm /data/local/tmp/vp-autoboot.zip');
            steps[steps.length - 1].module = { version: ver, variant: want };
            steps[steps.length - 1].timeoutMs = 120000;
        } else manual.push({ key: 'autoboot', what: rel ? 'Install magisk-autoboot ' + ver + ' ' + want + ' (needs root over ADB)' : 'No known ' + (want || '?') + ' build for magisk-autoboot ' + ver });
    }
    if (bad.has('keys') && opts.keys) {
        step('keys', farm.root ? 'adb-root' : 'ssh-su', 'ADB keys: ' + opts.keys.adb.length + ' from the box list (others accepted on the phone stay)', keys.adbKeysScript(opts.keys));
        step('keys', 'ssh', 'SSH keys: ' + opts.keys.ssh.length + ' from the box list in ~/.ssh/authorized_keys (lines outside the block stay)', keys.sshKeysCommand(opts.keys));
    }
    if (bad.has('termuxPackages') && !fresh) packagesStep();
    if (bad.has('userland')) step('userland', 'adb', 'Stop the UserLAnd app (no longer mining there)', 'am force-stop tech.ula');
    // after Termux was opened and may run in the background. Termux's own command first, as its user; then the
    // same request as root, which also works before Termux has unpacked its tools
    if (termuxOk && bad.has('wakeLock')) {
        let what = 'Take Termux\'s wake lock, so the phone does not sleep when its screen is off';
        if (farm.root && tuid) step('wakeLock', 'adb-root', what,
            'held() { [ "$(dumpsys power | ' + LOCKS_HELD + ')" -gt 0 ]; }; ' +
            'held || { [ -x ' + T + '/usr/bin/termux-wake-lock ] && su ' + tuid + ' -c ' + q('PATH=' + T + '/usr/bin:$PATH HOME=' + T + '/home PREFIX=' + T + '/usr TMPDIR=' + T + '/usr/tmp termux-wake-lock') + '; sleep 2; }; ' +
            'held || { am startservice --user 0 -a com.termux.service_wake_lock com.termux/com.termux.app.TermuxService; sleep 2; }; ' +
            'held && echo "wake lock held" || { echo "Termux did not take its wake lock: open Termux and tap \"Acquire wakelock\" in its notification" >&2; exit 1; }');
        else step('wakeLock', 'ssh', what, 'termux-wake-lock && sleep 1 && echo asked');
    }
    if (bad.has('magiskGrant')) {
        let tu = farm.termuxUid ? String(farm.termuxUid) : (rootVia === 'ssh-su' ? '$(id -u)' : null);
        let sql = (uid) => 'PATH="$PATH:/debug_ramdisk:/sbin"; magisk --sqlite "REPLACE INTO policies (uid,policy,until,logging,notification) VALUES(' + uid + ',2,0,1,1)"';
        if (rootVia === 'ssh-su') step('magiskGrant', 'ssh', 'Allow root forever for Shell (ADB) and Termux in Magisk (through Termux\'s su)', 'su -c ' + q(sql(2000)) + ' && su -c ' + q(sql('UID')).replace('UID', "'\"$(id -u)\"'") + ' && echo granted');
        else if (tu) step('magiskGrant', rootVia, 'Allow root forever for Termux (uid ' + tu + ') and Shell in Magisk', sql(tu) + '; ' + sql(2000));
        else manual.push({ key: 'magiskGrant', what: 'Grant root to Termux and Shell in the Magisk app' });
    }
    if (bad.has('cpuset') && /^[0-9,-]+$/.test(String(profile.cpuset))) step('cpuset', rootVia, 'Set the foreground cpuset to ' + profile.cpuset, 'echo ' + profile.cpuset + ' > /dev/cpuset/foreground/cpus');
    if (bad.has('batterySpoof')) step('batterySpoof', 'adb', profile.batterySpoof ? 'Spoof the battery (unplugged, not charging, 100%)' : 'Back to the real battery',
        profile.batterySpoof ? 'dumpsys battery unplug; dumpsys battery set status 4; dumpsys battery set level 100' : 'dumpsys battery reset');
    // a fresh phone: install the miner from the box's library and write its settings, then the ccminer
    // step below (or the boot script's watchdog) starts it
    if (bad.has('minerProgram')) {
        let b = opts.minerBuild;
        if (b) {
            // a fresh Termux has none of the miner's shared libraries (libjansson.so, ...); the upgrade above
            // already installs them
            if (!bad.has('termuxPackages')) {
                step('minerProgram', 'ssh', 'Install the libraries the miner needs (libjansson, libcurl, openssl3, zlib, libc++)',
                    APT_O + 'apt-get update -q >/dev/null 2>&1; ' + MINER_LIBS);
                steps[steps.length - 1].timeoutMs = 300000;
            }
            step('minerProgram', 'miner-install', 'Install the miner ' + (b.label || b.sha256.slice(0, 12)) + ' from the box library to ' + (opts.minerPath || '~/ccminer/ccminer-verus') + (opts.minerOlder ? ' (' + opts.minerOlder + ')' : ''), 'Miner updates: install ' + b.sha256.slice(0, 12));
            steps[steps.length - 1].sha256 = b.sha256;
            steps[steps.length - 1].timeoutMs = 240000;
        } else manual.push({ key: 'minerProgram', what: profile.minerBuild ? 'No build ' + profile.minerBuild + ' in the miner library: build it once (Miner updates -> Build newest) or clear minerBuild' : 'No miner build in the library yet: build one (Miner updates -> Build newest)' });
    }
    if (bad.has('minerConf')) {
        let mc = opts.minerConf, there = (farm.items.find(i => i.key === 'minerConf') || {}).have !== 'missing';
        if (mc && mc.text) {
            let C = mc.path;
            step('minerConf', 'ssh', (there ? 'Correct ' : 'Write ') + C + ' (pool ' + mc.pool + ', worker ' + mc.worker + ', ' + mc.threads + ' threads)' + (there ? '; the old file is kept beside it as verus.conf.before-<date>'.replace('verus.conf', C.split('/').pop()) : ''),
                'mkdir -p "$(dirname ' + C + ')" && echo ' + Buffer.from(mc.text).toString('base64') + ' | base64 -d > ' + C + '.vptmp && [ -s ' + C + '.vptmp ] && ' +
                (there ? '{ [ ! -s ' + C + ' ] || cp -p ' + C + ' ' + C + '.before-$(date +%Y%m%d-%H%M%S); }' : '[ ! -s ' + C + ' ]') + ' && mv -f ' + C + '.vptmp ' + C + ' && echo written');
            // ccminer reads the file only when it starts. The watchdog notices within a minute and starts it again;
            // only when it does not, this does (two of them starting it at once would leave two miners)
            if (there && farm.miners > 0 && !bad.has('minerEnv')) {
                let bin = String(opts.minerPath || '~/ccminer/ccminer-verus');
                step('minerConf', 'ssh', 'Restart the miner with the corrected settings (up to 2 minutes without mining)',
                    'B=' + bin + '; up() { pgrep -f "^$B( |\\$)" >/dev/null; }; up || { echo "no miner started from $B: restart it by hand" >&2; exit 1; }; ' +
                    'pkill -f "^$B( |\\$)"; i=0; while up && [ $i -lt 20 ]; do sleep 1; i=$((i+1)); done; up && { pkill -9 -f "^$B( |\\$)"; sleep 1; }; ' +
                    'i=0; while ! up && [ $i -lt 90 ]; do sleep 1; i=$((i+1)); done; ' +
                    'up && echo "restarted by the watchdog" || { screen -wipe >/dev/null 2>&1; screen -dmS ccminer sh -c ' + q('exec ' + bin + ' ' + (profile.minerArgs || '')) + '; sleep 3; up && echo "started"; } || { echo "the miner does not start with the new settings" >&2; exit 1; }');
                steps[steps.length - 1].timeoutMs = 160000;
            }
        }
        else manual.push({ key: 'minerConf', what: 'Write the miner settings: ' + ((mc && mc.missing) || 'pool or worker name unknown') });
    }
    if (bad.has('ccminer')) {
        if (farm.miners === 0 && profile.minerEnv === 'termux') {
            let bin = String(opts.minerPath || '~/ccminer/ccminer-verus');
            step('ccminer', 'ssh', 'Start ccminer in screen "ccminer"', '[ -x ' + bin + ' ] || { echo "no miner at ' + bin + '"; exit 1; }; ' +
                'command -v screen >/dev/null 2>&1 || { ' + APT_O + 'apt-get update -q >/dev/null 2>&1; apt-get -y -q $O install screen >/dev/null 2>&1; } || true; screen -wipe >/dev/null 2>&1; screen -dmS ccminer sh -c ' + q('exec ' + bin + ' ' + (profile.minerArgs || '')) + ' && echo started');
            steps[steps.length - 1].timeoutMs = 180000;   // may install screen first
        } else manual.push({ key: 'ccminer', what: farm.miners > 1 ? 'ccminer runs ' + farm.miners + ' times: stop the extra one' : 'Start the miner (' + profile.minerEnv + ')' });
    }
    if (bad.has('termuxSource')) manual.push({ key: 'termuxSource', what: 'Termux apps are ' + ((farm.items.find(i => i.key === 'termuxSource') || {}).have || '?') + ', want ' + profile.termuxSource + '. Not done automatically: switching means uninstalling and reinstalling Termux, which deletes everything in Termux. Use "Set up phone" once its real run is switched on.' });
    if (bad.has('minerEnv')) manual.push({ key: 'minerEnv', what: 'Miner runs in the wrong environment: move it, or set minerEnv for this tag/device' });
    if (bad.has('minerBuild')) manual.push({ key: 'minerBuild', what: 'Install miner build ' + profile.minerBuild + ' (Miner updates -> Build)' });
    // last: restarting adbd drops the ADB connection, so it goes through SSH, detached
    if (bad.has('adbWifiPort') && Number(profile.adbWifiPort) > 0) step('adbWifiPort', 'ssh-su', 'Listen for ADB over WiFi on ' + Number(profile.adbWifiPort) + ' (restarts adbd)',
        'setprop service.adb.tcp.port ' + Number(profile.adbWifiPort) + '; (sleep 3; stop adbd; start adbd) >/dev/null 2>&1 &');
    return { steps, manual };
}

const viaSsh = s => s.via === 'ssh' || s.via === 'ssh-su' || s.via === 'miner-install';

class Farm {
    constructor(config, stats, registry, tags, ssh, miner) {
        this.config = config;
        this.miner = miner || null;
        this.ssh = ssh || null;
        this.stats = stats;
        this.registry = registry;
        this.tags = tags;
        this.everyMin = Math.max(Number((config.farm || {}).checkEveryMin) || 60, 5);
        this.busy = new Set();
        this.applying = new Map();     // phones being set up: name and address -> who (lockPhone)
        this.log = new FarmLog(require('path').resolve(__dirname, '..', (config.dashboard || {}).dataDir || 'data'));
        this.holds = new Holds(this);  // phones in Testing
        this.fixer = null;             // repairs by itself (lib/farm_fixer.js), set by the dashboard server
        setTimeout(() => this.cycle(), 90 * 1000).unref();      // after the registry has connected ADB
        setInterval(() => this.cycle(), MINUTE).unref();
    }

    // farm settings are re-read when config.local.json changes, so a profile edit needs no restart
    farmConfig() {
        try {
            let m = require('fs').statSync(require('./config.js').LOCAL).mtimeMs;
            if (m !== this.localMtime) { this.config.farm = require('./config.js').load().farm; this.localMtime = m; }
        } catch (e) { console.log('farm: could not re-read the farm settings: ' + e.message); }
        return this.config;
    }

    profileFor(name) { return farmProfile(this.farmConfig(), this.tags ? this.tags.of(name) : [], name); }

    // expected hashrate in kH/s: farm expectedMHs, else the device's own 24 h median (refreshed hourly)
    ledTarget(name, profile) {
        if (Number(profile.expectedMHs) > 0) return Number(profile.expectedMHs) * 1000;
        let t = Date.now();
        if (!this.medians || t - this.medians.ts > 60 * MINUTE) {
            let m = {};
            try {
                let h = this.stats.history(24 * 3600, 'rep');
                for (let [n, vals] of Object.entries(h.workers || {})) {
                    let a = vals.filter(v => v > 0).sort((x, y) => x - y);
                    if (a.length >= 30) m[n] = a[Math.floor(a.length / 2)] / 1000;
                }
            } catch (e) {}
            this.medians = { ts: t, m };
        }
        return this.medians.m[name] || 0;
    }
    ledFor(name, prof) {
        let w = this.stats.workers.get(name) || {};
        let target = this.ledTarget(name, prof.profile);
        let c = ledConf(prof.profile, target, w.findUntil && w.findUntil > Date.now() ? w.findUntil : 0);
        return { hash: c.hash, text: c.text, target };
    }

    // magisk-autoboot: verified zip from the box, pushed over ADB, installed by Magisk (active after a reboot)
    async installModule(w, s) {
        let adb = this.registry.adb, serial = adb.serial(w.ip);
        let file;
        try { file = await autoboot.ensureZip(require('path').resolve(__dirname, '..', (this.config.dashboard || {}).dataDir || 'data'), s.module.version, s.module.variant); }
        catch (e) { return { code: 1, err: e.message, out: '' }; }
        let p = await adb.exec(['-s', serial, 'push', file, '/data/local/tmp/vp-autoboot.zip'], 60000);
        if (p.error || p.code !== 0) return { code: 1, err: p.error || (p.out + p.err).trim().slice(0, 200), out: '' };
        let r = await adb.shell(serial, 'o=$(magisk --install-module /data/local/tmp/vp-autoboot.zip 2>&1); rc=$?; echo "$o" | tail -n 5; rm -f /data/local/tmp/vp-autoboot.zip; exit $rc', { root: true, timeoutMs: 120000 });
        if (!r.error && !r.timedOut && r.code === 0) console.log(`farm: magisk-autoboot ${s.module.version} ${s.module.variant} installed on ${w.name} (active after its next reboot)`);
        return r;
    }

    // the ADB / SSH keys a phone should accept (box keys always included)
    keysFor(prof) {
        let w = keys.wantedKeys(prof.profile, require('path').resolve(__dirname, '..', (this.config.dashboard || {}).dataDir || 'data'), this.usbKey ? [this.usbKey] : []);
        if (w.bad.length && (!this.badKeysLogged || this.badKeysLogged !== w.bad.join())) { this.badKeysLogged = w.bad.join(); console.log('farm: ignored key lines that are not keys: ' + w.bad.join(' | ')); }
        return w;
    }

    minerFilesFor(prof) { return minerFiles((this.config.miner || {}).path, prof.profile.minerArgs); }

    // the build a fresh phone gets: the profile's minerBuild, else the build most phones run, else the
    // newest one in the library (only builds for the phone's CPU)
    minerBuildFor(w, prof) {
        let lib = (this.miner && this.miner.library) || [];
        let arch = /^arm64|aarch64/.test(String((w.inv && w.inv.abi) || 'arm64')) ? 'aarch64' : 'arm';
        let fits = lib.filter(b => b.sha256 && (!b.arch || b.arch === arch));
        let want = String(prof.profile.minerBuild || '');
        if (want) return fits.find(b => (b.commit || '').startsWith(want) || b.sha256.startsWith(want) || b.variant === want) || null;
        let count = {};
        for (let o of this.stats.workers.values()) { let sh = o.minerBin && !o.minerBin.error && o.minerBin.sha; if (sh) count[sh] = (count[sh] || 0) + 1; }
        let used = fits.filter(b => count[b.sha256]).sort((a, b) => count[b.sha256] - count[a.sha256] || (b.added || 0) - (a.added || 0));
        return used[0] || fits.slice().sort((a, b) => (b.added || 0) - (a.added || 0))[0] || null;
    }

    // things worth a look that no profile item covers. The battery comes from the minute-by-minute light
    // reading, so this asks the phone nothing. Below 95 %: a full battery is not charging either
    warnings(name) {
        let w = this.stats.workers.get(name) || {}, l = w.live, b = l && l.battery;
        if (!b || b.none || Date.now() - l.ts > 10 * MINUTE) return [];
        let plugged = l.charger && l.charger.mA > 0;
        if (!plugged || b.level === null || b.level >= 95 || !/^(not charging|discharging)$/i.test(b.status || '')) return [];
        return ['the battery has stopped charging at ' + b.level + ' % although the charger is connected' + (b.health && !/^(good|unknown)$/i.test(b.health) ? ' (phone says: ' + b.health + ')' : '')];
    }

    // the wallet the phones mine to: farm profile "wallet", else the proxy's forced wallet, else the one
    // most phones log in with now
    walletFor(prof) {
        let ok = (a) => /^R[1-9A-HJ-NP-Za-km-z]{33}$/.test(String(a || ''));
        if (ok(prof.profile.wallet)) return prof.profile.wallet;
        if (ok(this.config.wallet)) return this.config.wallet;      // the proxy then logs every phone in with this one
        let count = {};
        for (let o of this.stats.workers.values()) if (ok(o.address)) count[o.address] = (count[o.address] || 0) + 1;
        return Object.keys(count).sort((a, b) => count[b] - count[a])[0] || null;
    }

    // ~/ccminer/verus.conf for a phone: as on .141, pool = this proxy, user = wallet.worker. The setup check
    // compares the phone's file with this. A phone keeps the worker name it has while that is its own, and its
    // wallet unless the settings name one
    minerConfFor(name, w, prof) {
        let mf = this.minerFilesFor(prof);
        if (!mf.conf) return { missing: 'the profile\'s minerArgs has no "-c FILE"' };
        let host = proxyHost(this.config);
        let others = Array.from(this.stats.workers.values()).map(o => ({ name: o.name, serial: o.inv && o.inv.serial }));
        let worker = (w.farm && w.farm.confWorker) || require('./farm_setup.js').workerName(prof.profile.workerName, w.inv, others);
        let wallet = this.walletFor(prof), set = !!prof.profile.wallet && wallet === prof.profile.wallet;
        if (!set && w.farm && w.farm.confWallet) wallet = w.farm.confWallet;
        let missing = [!host ? 'the proxy\'s own address (set farm.proxyUrl)' : null, !worker ? 'the worker name (serial not read yet: wait for the device info over ADB)' : null, !wallet ? 'the wallet (set "wallet" in the farm profile)' : null].filter(Boolean);
        if (missing.length) return { missing: 'unknown ' + missing.join(', ') };
        let port = this.config.stratumPort || 8000, own = Math.floor(Number(prof.profile.minerThreads)) || 0, threads = own > 0 ? own : Number(w.inv && w.inv.cores) || 8;
        let cable = cableOn(prof.profile);
        let text = require('./farm_setup.js').minerConf({ poolHost: host, poolPort: port, wallet, worker, threads, cablePort: cable ? port : 0 });
        return {
            text, path: mf.conf, pool: (cable ? 'over the cable, then ' : '') + host + ':' + port, worker, wallet, own: lanAddresses(),
            pools: JSON.parse(text).pools.map(p => p.url.replace(/^.*:\/\//, '')),
            // threads on the command line win over the file; the number of cores may not be read yet
            threads: /(^|\s)(-t|--threads)[ =]?\d/.test(prof.profile.minerArgs || '') || !(own > 0 || (w.inv && w.inv.cores)) ? null : threads,
            // only a wallet from the settings can say that the phone's is wrong, and not when the proxy replaces it
            walletSure: !this.config.wallet && set
        };
    }

    // which worker names belong to other phones than this one (the same phone can be listed twice)
    otherNames(name, w) {
        let { identOf, samePhone } = require('./device_names.js');
        return { taken: (n) => {
            let other = (o) => !!o && o !== w && samePhone(identOf(o), identOf(w)) === false;
            return n !== name && (other(this.stats.workers.get(n)) || Array.from(this.stats.workers.values()).some(o => (o.logins || []).includes(n) && other(o)));
        } };
    }

    // a miner install step: the same install script as "Miner updates", without restarting anything
    async installMiner(name, w, s) {
        if (!this.miner) return { code: 1, err: 'miner updates are off' };
        let S = require('./miner_scripts.js');
        let file = this.miner.fileOf(s.sha256);
        if (!require('fs').existsSync(file)) return { code: 1, err: 'that build is not on the proxy any more' };
        let r = await this.ssh.sshRaw(name, w.ip, (this.config.ssh || {}).port || 8022, S.command('install', S.INSTALL, this.miner.vars({ EXPECT: s.sha256, RESTART: '0' })), { stdinFile: file, timeoutMs: s.timeoutMs || 240000 });
        let kv = S.parseKv(r.out);
        let ok = ['installed', 'same', 'restarted'].includes(kv.result);
        this.miner.checkOne(name).catch(() => {});
        return { code: ok ? 0 : 1, out: (kv.result || '') + ' ' + (kv.msg || '') + (kv.target ? ' -> ' + kv.target : ''), err: ok ? null : kv.msg || r.error || r.err || 'install failed', timedOut: r.timedOut };
    }

    // the phone's name in verus-phone-jobs: its short worker name (or its device name)
    runnerName(name) {
        let w = this.stats.workers.get(name);
        if (!w) return null;
        let others = Array.from(this.stats.workers.values()).map(o => ({ name: o.name, serial: o.inv && o.inv.serial }));
        let wn = require('./farm_setup.js').workerName(this.profileFor(name).profile.workerName, w.inv, others);
        return String(wn || name).toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40);
    }

    // a renamed device keeps its farm settings: rename its key in config.local.json farm.devices
    renameDevice(from, to) {
        this.log.add(to, { e: 'renamed', from });
        let file = require('./config.js').LOCAL;
        try {
            let text = require('fs').readFileSync(file, 'utf8');
            let key = JSON.stringify(from) + ':';
            if (text.split(key).length === 2 && !text.includes(JSON.stringify(to) + ':')) { require('fs').writeFileSync(file, text.replace(key, JSON.stringify(to) + ':')); console.log(`farm: settings of ${from} now under ${to}`); }
        } catch (e) { console.log('farm: could not rename ' + from + ' in config.local.json: ' + e.message); }
    }

    // "Set up phone": the full plan for a fresh phone, with what this phone already has (plan only for now)
    setupPlan(name) {
        let w = this.stats.workers.get(name);
        if (!w) return { ok: false, error: 'unknown device' };
        let prof = this.profileFor(name);
        let host = proxyHost(this.config);
        let apkDir = require('path').resolve(__dirname, '..', (this.config.dashboard || {}).dataDir || 'data', 'apks');
        let others = Array.from(this.stats.workers.values()).map(o => ({ name: o.name, serial: o.inv && o.inv.serial }));
        let wn = require('./farm_setup.js').workerName(prof.profile.workerName, w.inv, others);
        let plan = require('./farm_setup.js').setupPlan({ w, profile: prof.profile, config: this.farmConfig(), library: [this.minerBuildFor(w, prof)].filter(Boolean), apkDir, poolHost: host, workerName: wn });
        plan.workerName = wn;
        return Object.assign({ ok: true, dryRun: true, name, stamp: prof.stamp }, plan);
    }

    // find me on or off for some devices: writes led.conf right away over SSH
    async findMe(names, on, minutes, by) {
        if (!this.ssh || this.ssh.disabledReason('ssh')) return { ok: false, error: 'Find me needs SSH: ' + (this.ssh ? this.ssh.disabledReason('ssh') : 'off') };
        let mins = Math.min(Math.max(Number(minutes) || Number((this.farmConfig().farm.defaults || {}).findMeMin) || 10, 1), 120);
        let results = [];
        let i = 0;
        await Promise.all(Array.from({ length: Math.min(8, names.length) }, async () => {
            while (i < names.length) {
                let name = names[i++], w = this.stats.workers.get(name);
                if (!w || !w.ip || !isLan(w.ip)) { results.push({ name, ok: false, error: 'no local address' }); continue; }
                let prof = this.profileFor(name);
                w.findUntil = on ? Date.now() + (Number(minutes) || Number(prof.profile.findMeMin) || mins) * MINUTE : 0;
                let c = this.ledFor(name, prof);
                let r = await this.ssh.sshRaw(name, w.ip, (this.config.ssh || {}).port || 8022, 'mkdir -p ~/.verusproxy && echo ' + Buffer.from(c.text).toString('base64') + ' | base64 -d > ~/.verusproxy/led.conf && echo ok', { timeoutMs: 20000 });
                let ok = /ok/.test(r.out || '');
                let loop = w.farm && (w.farm.items || []).find(x => x.key === 'statusLed');
                results.push({ name, ok, until: w.findUntil || null, error: ok ? (loop && loop.ok === false ? 'settings written, but the LED loop is not running yet (Apply profile)' : null) : (r.error || r.err || 'no answer').toString().trim().slice(0, 200) });
            }
        }));
        console.log(`farm: find me ${on ? 'ON' : 'off'} for ${names.length} device(s) by ${by || '?'}`);
        return { ok: results.some(r => r.ok), results };
    }

    // { ok, farm, events }; events: what the phone's history got from this check
    async checkOne(name) {
        let w = this.stats.workers.get(name);
        if (!w || !w.ip || !isLan(w.ip)) return { ok: false, error: 'no local address known for this device' };
        // the hourly check may be reading this phone right now: wait for it (up to 90 s)
        for (let i = 0; this.busy.has(name) && i < 90; i++) await new Promise(r => setTimeout(r, 1000));
        if (this.busy.has(name)) return { ok: false, error: 'busy' };
        this.busy.add(name);
        try {
            let prof = this.profileFor(name);
            let led = this.ledFor(name, prof);
            let sshProbe = await probeSsh(w.ip, (this.config.ssh || {}).port || 8022, 6000);
            w.farm = await checkDevice(this.registry.adb, w, prof, { led, runnerName: this.runnerName(name), keys: this.keysFor(prof), minerFiles: this.minerFilesFor(prof),
                minerConf: this.minerConfFor(name, w, prof), names: this.otherNames(name, w), sshProbe });
            let events = this.log.checked(name, w.farm);
            this.holds.seen(name, w.farm.holdFile);
            // the LED's speed target follows the phone's own median: rewrite led.conf when it moved >10%
            if (w.farm.ledRefresh && !this.holds.of(name) && this.ssh && !this.ssh.disabledReason('ssh')) {
                let r = await this.ssh.sshRaw(name, w.ip, (this.config.ssh || {}).port || 8022, 'mkdir -p ~/.verusproxy && echo ' + Buffer.from(led.text).toString('base64') + ' | base64 -d > ~/.verusproxy/led.conf && echo ok', { timeoutMs: 20000 });
                if (/ok/.test(r.out || '')) console.log(`farm: LED speed target of ${name} now ${Math.round(led.target)} kH/s`);
            }
            return { ok: w.farm.status !== 'error', farm: w.farm, events };
        } finally { this.busy.delete(name); }
    }

    proxyUrl() { return proxyUrl(this.config); }

    // one setup at a time per phone, by name and by address (two names can point at one phone). `owner` keeps
    // the phone between several runs of the same batch. Returns false when someone else has it
    lockPhone(name, ip, owner) {
        let keys = [name, ip].filter(Boolean);
        if (keys.some(k => this.applying.has(k) && this.applying.get(k) !== owner)) return false;
        for (let k of keys) this.applying.set(k, owner);
        return true;
    }
    unlockPhone(owner) { for (let [k, o] of this.applying) if (o === owner) this.applying.delete(k); }

    // what Apply would do, from the last check: { ok, error?, status, stamp, steps, manual }
    planNow(name) {
        let w = this.stats.workers.get(name);
        let prof = this.profileFor(name);
        let led = this.ledFor(name, prof);
        let runnerScript = null;
        try { runnerScript = require('fs').readFileSync(require('path').resolve(__dirname, '..', (this.config.dashboard || {}).dataDir || 'data', 'runner', 'phone-runner.sh'), 'utf8'); } catch (e) {}
        let build = this.minerBuildFor(w, prof);
        let plan = planFixes(w.farm, prof.profile, prof.stamp, { minerPath: (this.config.miner || {}).path, proxyUrl: this.proxyUrl(), ledConf: led.text, ledTarget: led.target,
            runnerName: this.runnerName(name), runnerScript, runnerRepo: prof.profile.runnerRepo, keys: this.keysFor(prof), model: w.inv && w.inv.model,
            minerBuild: build, minerOlder: olderThanFleet(build, w, this.miner && this.miner.library, this.stats.workers.values()), minerConf: this.minerConfFor(name, w, prof) });
        let out = { ok: true, status: w.farm.status, stamp: prof.stamp, steps: plan.steps, manual: plan.manual, warnings: this.warnings(name) };
        // steps over SSH can't run while SSH is off on the box, or down on the phone with no step to start it:
        // say so in the plan too, instead of a plan that looks fine and then fails at every step
        let sshItem = (w.farm.items || []).find(i => i.key === 'sshd' && i.ok === false);
        let sshOff = !this.ssh ? 'remote commands (ssh) are off' : this.ssh.disabledReason('ssh');
        let why = sshOff ? 'Needs SSH: ' + sshOff : sshItem && !plan.steps.some(s => s.key === 'sshd' || s.startsSshd) ? 'Needs SSH: ' + sshItem.have : null;
        if (why && plan.steps.some(viaSsh)) {
            for (let s of plan.steps) if (viaSsh(s)) s.blocked = why;
            Object.assign(out, { ok: false, error: why + '. The steps marked blocked cannot run until SSH works.' });
        }
        return out;
    }

    // fix the drifted items of one device (dryRun: only say what would run). Re-checks first and after.
    // A phone in Testing is left alone: { ok: false, held: true }
    // opts (from a batch or the automatic repair): owner = its lock on the phone, stop() = true: no further steps,
    // onStep(step, nr, count); only = a Set of step keys, the others are left out; auto = nobody asked for it
    async apply(name, dryRun, by, opts) {
        opts = opts || {};
        let w = this.stats.workers.get(name);
        if (!w || !w.ip || !isLan(w.ip)) return { ok: false, error: 'no local address known for this device' };
        if (dryRun) return this.applyLocked(name, w, true, by, opts);
        let held = this.holds.why(name, true);
        if (held) return { ok: false, held: true, error: 'Left alone: ' + held };
        let owner = opts.owner || {};
        if (!this.lockPhone(name, w.ip, owner)) return { ok: false, locked: true, error: 'this phone is being set up already' };
        // set up by a person: from now on the automatic repair may look after it, with a clean slate
        if (!opts.auto) {
            w.trusted = w.trusted || Date.now(); delete w.fixWait;
            for (let k of Object.keys(w.fix || {})) if (!opts.only || opts.only.has(k)) delete w.fix[k];
        }
        try { return await this.applyLocked(name, w, false, by, opts); }
        finally { if (!opts.owner) this.unlockPhone(owner); }
    }

    async applyLocked(name, w, dryRun, by, opts) {
        let c = await this.checkOne(name);
        if (!c.ok) return { ok: false, error: 'Setup check failed: ' + ((w.farm && w.farm.error) || c.error) };
        let out = Object.assign(this.planNow(name), { dryRun: !!dryRun, before: (w.farm.drift || []).slice(), miners: w.farm.miners });
        // only some steps: without the ones that can't work now (those would only fail)
        if (opts.only) {
            let down = w.farm.items.some(i => i.key === 'sshd' && i.ok === false) && !out.steps.some(s => opts.only.has(s.key) && (s.key === 'sshd' || s.startsSshd));
            out.steps = out.steps.filter(s => opts.only.has(s.key) && !s.blocked && !(down && viaSsh(s)));
            if (out.error && out.steps.length) { out.ok = true; delete out.error; }
        }
        // (asked again: this check may have found a benchmark job)
        let held = () => this.holds.why(name);
        if (held()) out.held = held();
        if (dryRun || !out.steps.length || !out.ok) return out;
        if (out.held) return { ok: false, held: true, error: 'Left alone: ' + out.held };
        this.busy.add(name);
        try {
            let sshFailed = null, nr = 0;
            for (let s of out.steps) {
                let r;
                nr++;
                if (opts.stop && opts.stop() || held()) { out.stopped = true; break; }
                if (sshFailed && viaSsh(s)) { s.result = { code: null, out: '', err: 'skipped: ' + sshFailed, timedOut: false }; s.ok = false; s.skipped = true; continue; }
                if (opts.onStep) opts.onStep(s, nr, out.steps.length);
                if (s.via === 'adb-module') r = await this.installModule(w, s);
                else if (s.via === 'miner-install') r = await this.installMiner(name, w, s);
                else if (s.via === 'adb' || s.via === 'adb-root') r = await this.registry.adb.shell(this.registry.adb.serial(w.ip), s.cmd, { root: s.via === 'adb-root', timeoutMs: s.timeoutMs || 30000 });
                else r = await this.ssh.sshRaw(name, w.ip, (this.config.ssh || {}).port || 8022, s.via === 'ssh-su' ? 'su -c ' + q(s.cmd) : s.cmd, { timeoutMs: s.timeoutMs || 40000 });
                s.result = { code: r.code, out: String(r.out || '').trim().slice(0, 500), err: String(r.err || r.error || '').trim().slice(0, 500) || null, timedOut: !!r.timedOut };
                s.ok = r.code === 0 && !r.timedOut;
                console.log(`farm: apply ${name} by ${by || '?'}: ${s.what}: ${s.ok ? 'ok' : 'FAILED ' + (s.result.timedOut ? 'timed out' : String(s.result.err || s.result.out || 'exit ' + s.result.code).replace(/\s+/g, ' ').slice(-200))}`);
                if ((s.key === 'sshd' || s.startsSshd) && !s.ok) sshFailed = 'sshd did not start (' + (s.result.out || s.result.err || 'no output').slice(0, 120) + ')';
            }
            let skipped = out.steps.filter(s => s.skipped).length;
            if (skipped) console.log(`farm: apply ${name}: ${skipped} steps over SSH skipped: ${sshFailed}`);
        } finally { this.busy.delete(name); }
        this.log.applied(name, by, out, opts.auto);
        if (out.steps.some(s => s.key === 'adbWifiPort' && s.result)) await new Promise(r => setTimeout(r, 8000));
        await this.checkOne(name);
        this.stats.save();
        // app versions, root, storage: otherwise read once a day only
        this.registry.refresh([name]).catch(e => console.log('farm: could not re-read ' + name + ': ' + e.message));
        return Object.assign(out, { ok: out.steps.every(s => s.ok), after: w.farm, warnings: this.warnings(name) });
    }

    // every minute: devices with a working ADB connection whose last check is older than checkEveryMin
    async cycle() {
        this.holds.cycle().catch(e => console.log('farm: testing: ' + e.message));
        if (this.fixer) this.fixer.cycle();
        if (this.cycling || this.registry.adbDisabledReason()) return;
        this.cycling = true;
        try {
            let t = Date.now(), due = [];
            for (let [name, w] of this.stats.workers) {
                if (!w.conn || !w.conn.adb || w.conn.adb.state !== 'device' || this.busy.has(name)) continue;
                let prof = this.profileFor(name);
                let edited = w.farm && (w.farm.stamp !== prof.stamp || (w.farm.settings && w.farm.settings !== prof.settings));
                // (a benchmark job ends any time: phones with one are looked at more often)
                if (!w.farm || edited || (w.farm.job && t - w.farm.ts > 10 * MINUTE) || t - w.farm.ts > (this.everyMin - 1) * MINUTE) due.push(name);
            }
            let i = 0, n = this.registry.adb.cfg.parallel, news = { drift: [], ok: [] };
            await Promise.all(Array.from({ length: Math.min(n, due.length) }, async () => {
                while (i < due.length) {
                    let name = due[i++], r = await this.checkOne(name).catch(() => ({}));
                    for (let ev of r.events || []) if (news[ev.e]) news[ev.e].push(name + ' (' + ev.items.map(x => x.key).join(', ') + ')');
                }
            }));
            if (due.length) {
                let c = {};
                for (let name of due) { let f = this.stats.workers.get(name).farm; if (f) c[f.status] = (c[f.status] || 0) + 1; }
                console.log('farm: checked ' + due.length + ' devices: ' + Object.entries(c).map(([k, v]) => v + ' ' + k).join(', '));
                let list = a => a.slice(0, 20).join(', ') + (a.length > 20 ? ' and ' + (a.length - 20) + ' more' : '');
                if (news.drift.length) console.log('farm: newly drifted: ' + list(news.drift));
                if (news.ok.length) console.log('farm: right again: ' + list(news.ok));
                this.stats.save();
            }
        } catch (e) {
            console.log('farm: check failed', e.message);
        }
        this.cycling = false;
    }
}

module.exports = { Farm, checkDevice, evaluate, planFixes, minerFiles, parsePolicies, ledConf, CHECK_SCRIPT, CHECK_SCRIPT2, CHECK_SCRIPT3 };
