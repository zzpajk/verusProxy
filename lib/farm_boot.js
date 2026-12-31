// The managed Termux:Boot script, ~/.termux/boot/verusproxy-setup, generated from a phone's merged
// farm profile. It carries the profile stamp ("# verusproxy-profile: <stamp>"), which the setup
// check compares. Plain POSIX sh (Termux's sh is dash). Everything it keeps is in ~/.verusproxy.
//
// At boot: one instance only, wake lock, Termux services + sshd, then as root: ADB over WiFi,
// battery spoof, cpuset. Then it keeps ccminer running in screen "ccminer" (Termux miners only),
// restarting it with a 10 s / 30 s / 120 s backoff when it keeps dying, re-applies the cpuset when
// Android resets it, and starts the device agent if ~/verus-agent.sh is there.

function q(v) { return "'" + String(v === undefined || v === null ? '' : v).replace(/'/g, "'\\''") + "'"; }

const BODY = require('fs').readFileSync(require('path').join(__dirname, 'phone', 'farm-boot.sh'), 'utf8');

// expand a leading ~ the way the phone's shell would, for the miner path from the settings
function phonePath(p) { p = String(p || '~/ccminer/ccminer-verus'); return p.startsWith('~/') ? '$HOME/' + p.slice(2) : p; }

// the settings the script starts with, one shell assignment per line. Everything the script takes from the
// profile and the proxy is in here, and nothing else: the stamp is made from exactly these lines
function settings(profile, opts) {
    opts = opts || {};
    let cpuset = /^[0-9,-]+$/.test(String(profile.cpuset || '')) ? String(profile.cpuset) : '';
    let port = Number(profile.adbWifiPort) > 0 && Number(profile.adbWifiPort) < 65536 ? String(Number(profile.adbWifiPort)) : '';
    let env = ['termux', 'userland', 'none'].includes(profile.minerEnv) ? profile.minerEnv : 'termux';
    let spoof = profile.batterySpoof === true ? '1' : profile.batterySpoof === false ? '0' : '';
    let bin = phonePath(opts.minerPath);
    let lines = [
        'CPUSET=' + q(cpuset),
        'ADB_PORT=' + q(port),
        'BATTERY_SPOOF=' + q(spoof),
        'MINER_ENV=' + q(env),
        // the path stays unquoted-expandable ($HOME), the arguments are word-split by sh -c on purpose
        'MINER_BIN="' + bin.replace(/["\\`]/g, '') + '"',
        'MINER_ARGS=' + q(profile.minerArgs || ''),
        'AGENT=' + q(profile.agent === false ? '0' : '1'),
        'RUNNER=' + q(profile.runner === false ? '0' : '1'),
        'STATUS_LED=' + q(profile.statusLed === false ? '0' : '1'),
        'KEEP_FRONT=' + q(profile.keepForeground === false || env !== 'termux' ? '0' : '1'),
        'SCREEN_TIMEOUT_MS=' + q(Math.max(1, Number(profile.screenTimeoutMin) || 60) * 60000),
        'PROXY_URL=' + q(opts.proxyUrl || '')
    ];
    // only while it is on: the other phones keep the script and the stamp they have
    if (cableOn(profile)) lines.push("CABLE='1'", 'CABLE_WIFI=' + q(profile.cableWifi === 'on' ? 'on' : 'auto'));
    return lines;
}

// "cable": the phone uses a USB slave computer when it hangs on one, and WiFi otherwise (Termux miners only)
function cableOn(profile) { return !!profile && profile.cable === true && (profile.minerEnv || 'termux') === 'termux'; }

function generate(profile, stamp, opts) {
    return [
        '#!/data/data/com.termux/files/usr/bin/sh',
        '# verusproxy-profile: ' + stamp,
        '# Written by verusProxy from the farm profile. "Apply profile" in the dashboard rewrites it:',
        '# change the farm settings on the proxy instead of editing this file.',
        'STAMP=' + q(stamp),
        'BOOT_V=' + q(BOOT_VERSION),
        ...settings(profile, opts)
    ].join('\n') + '\n' + BODY;
}

// bump when the script body changes: it is part of the stamp, so phones with an older script show as drifted
// (still 11 although "loop" takes the wake lock too since then: every phone would drift for it, and the setup
// check looks at the lock itself)
// 12: knows Testing (~/.verusproxy/hold). 13: its log no longer ends up with root, where it could not write it
// 14: wakes a phone that Android counts as asleep with its screen on; the LED loop stops at once and says its version
const BOOT_VERSION = 14;

function stampOf(profile, opts) {
    return require('crypto').createHash('sha256').update('v' + BOOT_VERSION + '\n' + settings(profile, opts).join('\n')).digest('hex').slice(0, 8);
}

// For commands that run as root: gives files in Termux's home the home folder's owner and SELinux label. Without
// the label Termux could not open them where SELinux is enforcing. Quoted, or made of safe characters
function handOver(files) {
    let H = '/data/data/com.termux/files/home';
    return 'chown "$(stat -c %u:%g ' + H + ')" ' + files + ' && { L=$(ls -dZ ' + H + " | tr ' ' '\\n' | grep -m 1 '^u:object_r:') && chcon \"$L\" " + files + ' 2>/dev/null; true; }';
}

// "screen on and unlocked, Termux in front", as the watchdog does it
const FRONT = /^FRONT='([^']*)'$/m.exec(BODY)[1];

// As root: ends a running LED loop and starts the one of the script that is there now (start: false =
// only ends it). Over ADB where possible: on Magisk 30 root over SSH can have no rights at all (it sees no other
// processes and can't write the LED). The command itself must not contain what it looks for, or it ends itself
function ledLoop(name, start) {
    let H = '/data/data/com.termux/files/home', stop = 'P=' + q('termux/boot/' + name + ' led-ru[n]') + '; pkill -f "$P"; i=0; while pgrep -f "$P" >/dev/null && [ $i -lt 3 ]; do sleep 1; i=$((i+1)); done; pkill -9 -f "$P"; rm -rf ' + H + '/.verusproxy/led.lock';
    if (start === false) return stop + '; echo stopped';
    return stop + '; R=led-run; nohup sh ' + H + '/.termux/boot/' + name + ' $R >/dev/null 2>&1 < /dev/null & sleep 1; pgrep -f "$P" >/dev/null && echo started || { echo "the LED loop does not start" >&2; exit 1; }';
}

module.exports = { generate, stampOf, handOver, cableOn, ledLoop, FRONT, q, BOOT_VERSION };
