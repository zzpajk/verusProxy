// ADB access to the phones, using the proxy machine's `adb` tool (Debian/Raspberry Pi OS:
// sudo apt install adb). Phones listen on TCP 5555 (e.g. set at boot by Termux:Boot with
// `su -c setprop service.adb.tcp.port 5555; su -c stop adbd; su -c start adbd`).
//
// Scripts are sent base64-encoded and piped into sh (or su for root), so quoting can't break them.

const net = require('net');
const { spawn } = require('child_process');
const { isCable } = require('./usb.js');

// root for a script on stdin: the ADB shell itself when it already is root (adbd as root), else su,
// also where Magisk's su is not on the shell's PATH (/debug_ramdisk/su, /sbin/su). Those folders go
// on the PATH too, so scripts find the `magisk` tool, which sits next to su.
const ROOT_RUNNER = '{ export PATH="$PATH:/debug_ramdisk:/sbin"; if [ "$(id -u)" = 0 ]; then sh; else S=$(command -v su); for p in /debug_ramdisk/su /sbin/su /system/xbin/su; do [ -z "$S" ] && [ -x $p ] && S=$p; done; ${S:-su}; fi; }';

const HOUR = 3600 * 1000;
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\r/g;

// everything the registry wants to know, in one round trip; prints KEY=value lines
const INVENTORY_SCRIPT = String.raw`
p() { v=$(getprop "$2" 2>/dev/null); echo "$1=$v"; }
p make ro.product.manufacturer
p brand ro.product.brand
p model ro.product.model
p marketname ro.product.marketname
p marketname2 ro.product.vendor.marketname
p marketname3 ro.config.marketing_name
p device ro.product.device
p android ro.build.version.release
p sdk ro.build.version.sdk
p patch ro.build.version.security_patch
p build ro.build.display.id
p abi ro.product.cpu.abi
p socmfr ro.soc.manufacturer
p socmodel ro.soc.model
p platform ro.board.platform
p hardware ro.hardware
p serial ro.serialno
p serial2 ro.boot.serialno
p adbport service.adb.tcp.port
echo "androidid=$(settings get secure android_id 2>/dev/null)"
echo "kernel=$(uname -r 2>/dev/null)"
echo "cores=$(grep -c ^processor /proc/cpuinfo 2>/dev/null)"
echo "memkb=$(awk '/MemTotal/ {print $2}' /proc/meminfo 2>/dev/null)"
echo "uptime=$(cut -d' ' -f1 /proc/uptime 2>/dev/null)"
echo "datafreekb=$(df -k /data 2>/dev/null | awk 'NR==2 {print $4}')"
echo "datatotalkb=$(df -k /data 2>/dev/null | awk 'NR==2 {print $2}')"
echo "wlanip=$(ip -f inet addr show wlan0 2>/dev/null | awk '/inet / {print $2}' | cut -d/ -f1 | head -n 1)"
echo "wlanmac=$(cat /sys/class/net/wlan0/address 2>/dev/null)"
dumpsys battery 2>/dev/null | awk -F': ' '/^ *level:/ {print "batlevel=" $2} /^ *temperature:/ {print "battemp=" $2} /^ *status:/ {print "batstatus=" $2} /^ *AC powered:/ {print "batac=" $2} /^ *USB powered:/ {print "batusb=" $2}'
for pkg in com.termux com.termux.boot com.termux.api tech.ula; do
  v=$(dumpsys package "$pkg" 2>/dev/null | grep -m 1 versionName= | cut -d= -f2)
  echo "pkg_$pkg=$v"
done
echo "ccminer_proc=$(ps -A -o ARGS 2>/dev/null | grep -m 1 '[c]cminer' | cut -c1-300)"
# Magisk's su is often not on the ADB shell's PATH (only /debug_ramdisk/su or /sbin/su)
su_bin=$(command -v su 2>/dev/null)
for p in /debug_ramdisk/su /sbin/su /system/xbin/su /system/bin/su; do [ -z "$su_bin" ] && [ -x "$p" ] && su_bin=$p; done
echo "su_path=$su_bin"
echo "shell_uid=$(id -u)"
if [ -n "$su_bin" ]; then
  echo "su_version=$(timeout 5 $su_bin -v 2>/dev/null | head -n 1)"
  echo "su_id=$(timeout 8 $su_bin -c id 2>/dev/null | head -n 1)"
fi
echo "inv_done=1"
`;

// thermal zones that belong to the CPU, by name (Exynos, Snapdragon, MediaTek, Tensor)
const CPU_ZONES = 'mngs*|APOLLO*|*[Cc][Pp][Uu]*|*[Bb][Ii][Gg]*|*[Ll][Ii][Tt][Tt][Ll][Ee]*|*[Mm][Ii][Dd]*|mtktscpu*|*[Ss][Oo][Cc]*|AP|*[Aa][Pp]_*|*[Tt][Ss][Ee][Nn][Ss]*';

// The light reading, every minute: uptime, load, the low-voltage counter, charger and battery, CPU sensors,
// heat limit and clocks. It only reads kernel files, with the shell's own $(<file), so it starts no program
// on the phone and needs no root: 0.03 s of CPU time on a Galaxy S8, where TEMP_SCRIPT takes 0.2 s and
// POWER_SCRIPT 2 s. That is also why it is sent as it is, without shell()'s base64 (which starts programs).
// Of power_supply only the uevent files: reading some of the others makes the charger chip do things.
const LIVE_SCRIPT = String.raw`exec 2>/dev/null
f(){ v=$(<$1);}
N='
' o=$IFS T=/sys/class/thermal
f /proc/uptime;echo "uptime=$v"
f /proc/loadavg;echo "load=$v"
f /proc/interrupts
IFS=$N;set -f;for l in $v;do case $l in *[Ss][Mm][Pp][Ll]*)echo "smpl=$l";;esac;done;IFS=$o;set +f
for x in ac usb battery;do f /sys/class/power_supply/$x/uevent;echo "psy=$x$N$v";done
for z in $T/thermal_zone*;do f $z/type;case $v in ${CPU_ZONES})t=$v;f $z/temp;echo "zone=$v $t";;esac;done
for z in $T/cooling_device*;do f $z/type;case $v in *cpufreq*)t=$v;f $z/cur_state;c=$v;f $z/max_state;echo "cool=$c $v $t";;esac;done
for p in /sys/devices/system/cpu/cpufreq/policy*;do f $p/stats/time_in_state;o=;for w in $v;do o="$o $w";done;echo "clk=$p$o";done
echo live_done=1
`;

// hottest CPU sensor, for phones where the light reading finds none: thermal service first (Android 10+),
// else the CPU thermal zones
const TEMP_SCRIPT = String.raw`
TAB=$(printf '\t')
h=$(dumpsys thermalservice 2>/dev/null | sed -n "/Current temperatures from HAL/,/^[^ $TAB]/p" | grep 'mType=0' | sed -n 's/.*mValue=\([0-9.]*\).*/\1/p' | sort -n | tail -n 1)
echo "hal=$h"
best=""; bt=""; n=0
for z in /sys/class/thermal/thermal_zone*; do
  ty=$(cat "$z/type" 2>/dev/null) || continue
  case "$ty" in ${CPU_ZONES}) ;; *) continue;; esac
  v=$(cat "$z/temp" 2>/dev/null) || continue
  case "$v" in ''|*[!0-9-]*) continue;; esac
  n=$((n+1))
  [ "$v" -gt 1000 ] && v=$((v/1000))
  [ "$v" -gt 5 ] && [ "$v" -lt 130 ] || continue
  if [ -z "$best" ] || [ "$v" -gt "$best" ]; then best=$v; bt=$ty; fi
done
echo "zone=$best"; echo "zonetype=$bt"; echo "readable=$n"
`;

// kernel-log power warnings. Samsung's PMIC logs "SMPL_WARN HAPPENED" when the supply voltage sags
// (weak charger, cable or dummy battery); the hardware then cuts the CPU clock without cpufreq
// showing it. Prints the kernel time now, the oldest line still in the log, and the time of each
// matching line. Needs root on most phones (dmesg is restricted for the shell user).
const POWER_PATTERN = 'SMPL_WARN|smpl_warn';
const POWER_SCRIPT = String.raw`
echo "now=$(cut -d' ' -f1 /proc/uptime 2>/dev/null)"
f=/data/local/tmp/.farm-dmesg.$$
dmesg > "$f" 2>/dev/null
ts() { sed -n 's/^[^[]*\[ *\([0-9][0-9]*\.[0-9]*\)\].*/\1/p'; }
echo "lines=$(wc -l < "$f" 2>/dev/null)"
echo "first=$(head -n 5 "$f" | ts | head -n 1)"
grep -E "$PWR_PATTERN" "$f" | ts | sed 's/^/w=/'
echo "example=$(grep -E "$PWR_PATTERN" "$f" | tail -n 1 | cut -c1-200)"
rm -f "$f"
echo "power_done=1"
`;

// LIVE_SCRIPT's output as numbers; null or empty = the phone doesn't have it, or the shell may not read it
function parseLive(text) {
    let r = { done: false, uptime: null, load: null, smpl: null, supply: {}, zones: [], cooling: [], clocks: [] };
    let num = (v) => v !== undefined && v !== '' && isFinite(Number(v)) ? Number(v) : null;
    let psy = null;
    for (let line of String(text || '').replace(ANSI, '').split('\n')) {
        let i = line.indexOf('=');
        if (i <= 0) continue;
        let k = line.slice(0, i), v = line.slice(i + 1).trim(), f = v.split(/\s+/);
        if (k === 'psy') psy = r.supply[v] = {};
        else if (k.startsWith('POWER_SUPPLY_')) { if (psy) psy[k.slice(13)] = v; }
        else if (k === 'uptime' || k === 'load') r[k] = num(f[0]);
        else if (k === 'smpl') {
            // "293:  1585579  0  0 ...  exynos_gpio_irq_chip  3 Level  SMPL WARN": one count per core
            r.smpl = r.smpl || 0;
            for (let c of f.slice(1)) { if (!/^\d+$/.test(c)) break; r.smpl += Number(c); }
        } else if (k === 'zone') {
            // "84000 mngs-thermal"; a zone called just "soc" is the battery level on Snapdragon phones
            let t = num(f[0]), type = f.slice(1).join(' ');
            if (t > 1000) t /= 1000;
            if (t > 5 && t < 130 && type !== 'soc') r.zones.push({ type, temp: Math.round(t * 10) / 10 });
        } else if (k === 'cool') {
            // "4 12 thermal-cpufreq-0": step now, highest step
            if (num(f[0]) !== null && num(f[1]) > 0) r.cooling.push({ type: f.slice(2).join(' '), step: num(f[0]), max: num(f[1]) });
        } else if (k === 'clk') {
            // ".../policy4 2314000 6012 2158000 40 ...": kHz and the time spent there since boot (10 ms units)
            let table = [];
            for (let j = 1; j + 1 < f.length; j += 2) if (num(f[j]) > 0 && num(f[j + 1]) !== null) table.push([Math.round(num(f[j]) / 1000), num(f[j + 1])]);
            if (table.length) r.clocks.push({ id: f[0].split('/').pop(), table });
        } else if (k === 'live_done') r.done = v === '1';
    }
    return r;
}

// one light reading as the device's record (w.live)
function foldLive(prev, r, at) {
    let num = (v) => v !== undefined && v !== '' && isFinite(Number(v)) ? Number(v) : null;
    let milli = (v) => (v = num(v), v === null ? null : Math.round(Math.abs(v) >= 10000 ? v / 1000 : v));    // µA/µV, on some phones mA/mV
    let bootAt = Math.round(at - r.uptime * 1000);
    let sameRun = !!prev && r.uptime >= prev.uptime && bootAt <= prev.ts;      // no restart since the last reading
    // clocks per group of cores, slowest group first. The table counts from the phone's start, so the
    // average clock is that of the time since the last reading.
    let groups = r.clocks.map(c => ({ id: c.id, steps: c.table.map(x => x[0]).sort((a, b) => b - a), ticks: c.table.reduce((a, x) => a + x[1], 0), work: c.table.reduce((a, x) => a + x[0] * x[1], 0) }))
        .sort((a, b) => a.steps[0] - b.steps[0]);
    let clocks = groups.map((g, i) => {
        let p = sameRun && (prev.clocks || []).find(x => x.id === g.id), dt = p ? g.ticks - p.ticks : 0;
        let cores = groups.length === 1 ? 'all' : i === 0 ? 'small' : i === groups.length - 1 ? 'big' : 'middle';
        return { id: g.id, cores, top: g.steps[0], avg: dt > 0 ? Math.round((g.work - p.work) / dt) : null, ticks: g.ticks, work: g.work };
    });
    // heat limit: step n of a cooling device holds its cores at the n-th clock below the top one. Which cores
    // it belongs to is not written anywhere, but it has exactly one step less than they have clocks.
    let heat = r.cooling.map(c => {
        let own = groups.filter(g => g.steps.length === c.max + 1);
        let g = own.length === 1 ? own[0] : null;
        return { cores: g ? clocks[groups.indexOf(g)].cores : null, step: c.step, max: c.max, mhz: g ? g.steps[Math.min(c.step, c.max)] : null, top: g ? g.steps[0] : null };
    });
    let zone = r.zones.reduce((a, z) => !a || z.temp > a.temp ? z : a, null);
    // the charger's current limit as the phone settled it, and Samsung's code for the kind of charger
    let sup = [r.supply.ac, r.supply.usb].filter(s => s && s.ONLINE !== undefined), on = sup.find(s => Number(s.ONLINE) > 0);
    let b = r.supply.battery || {}, code = num(b.ONLINE), temp = num(b.TEMP);
    // current at the battery contacts, in mA; below 0 = it flows into the phone. The average (the instant value
    // jumps by a few hundred mA). Samsung gives mA, others µA: one large value of the two shows which
    let amps = [num(b.CURRENT_AVG), num(b.CURRENT_NOW)].filter(v => v !== null);
    let mA = amps.length ? Math.round(amps[0] / (amps.some(v => Math.abs(v) >= 10000) ? 1000 : 1)) : null;
    return {
        ts: at, uptime: r.uptime, bootAt, load: r.load,
        temp: zone ? zone.temp : null, zone: zone ? zone.type : null,
        counter: r.smpl !== null,
        charger: sup.length ? { mA: on ? milli(on.CURRENT_MAX) : 0, code: on && code >= 2 ? code : null } : null,
        // -20 °C = no battery sensor connected; level and temperature mean nothing then
        battery: temp === null ? null : { none: temp <= -150, level: num(b.CAPACITY), temp: temp / 10, mV: milli(b.VOLTAGE_NOW), mA, status: b.STATUS || null, health: b.HEALTH || null },
        heat, clocks
    };
}

// Fold one reading of the low-voltage counter (/proc/interrupts) into the device's running record. It counts
// from the phone's start and is 32 bits wide: at 4,000 warnings a second it starts over after 12 days.
function foldCounter(prev, r, at) {
    let p = prev && prev.counter ? Object.assign({}, prev) : { counter: true, samples: [] };
    let bootAt = Math.round(at - r.uptime * 1000), n = null, span = 0;
    let restarted = p.ts && (r.uptime < p.uptime || bootAt > p.ts);
    if (restarted) { n = r.smpl; span = r.uptime; }
    else if (p.ts) {
        n = r.smpl - p.count;
        if (n < -2147483648) n += 4294967296;
        span = r.uptime - p.uptime;
    }
    // since the phone's start (a count below the last one: the core that counted was switched off)
    p.total = restarted || !p.ts ? r.smpl : p.total + Math.max(n, 0);
    p.samples = p.samples.filter(s => at - s.ts < 24 * HOUR);
    p.last = null;
    // a longer gap says nothing about the last hour. Readings are added up per 10 minutes.
    if (n !== null && n >= 0 && span > 0 && span <= 3600) {
        let s = p.samples[p.samples.length - 1], slot = (ts) => Math.floor(ts / 600000);
        let tenth = (x) => Math.round(x * 10) / 10;
        if (s && !restarted && slot(s.ts) === slot(at)) p.samples[p.samples.length - 1] = { ts: at, n: s.n + n, span: tenth(s.span + span) };
        else p.samples.push({ ts: at, n, span: tenth(span) });
        p.last = { n, span: tenth(span) };
        if (n) p.lastAt = at;
    }
    return Object.assign(p, { ts: at, uptime: r.uptime, bootAt, count: r.smpl });
}

// parse POWER_SCRIPT's output: kernel times are seconds since boot
function parsePower(text) {
    let o = { times: [] };
    for (let line of String(text || '').replace(ANSI, '').split('\n')) {
        let i = line.indexOf('=');
        if (i <= 0) continue;
        let k = line.slice(0, i).trim(), v = line.slice(i + 1).trim();
        if (k === 'w') { let x = Number(v); if (isFinite(x)) o.times.push(x); }
        else o[k] = v;
    }
    let num = (v) => v !== undefined && v !== '' && isFinite(Number(v)) ? Number(v) : null;
    return { done: o.power_done === '1', now: num(o.now), first: num(o.first), lines: num(o.lines) || 0, times: o.times, example: o.example || null };
}

// fold one reading into the device's running record. Each reading counts only the warnings logged
// since the previous one; when the kernel log rolled over in between (a busy log holds only minutes),
// the count covers the part still in the log, and the rate is taken over that part only.
function foldPower(prev, r, at) {
    let p = Object.assign({ samples: [] }, prev && !prev.counter ? prev : {});
    let rebooted = p.lastNow === undefined || p.lastNow === null || r.now < p.lastNow;
    let since = rebooted ? null : p.lastNow;
    let start = r.first !== null ? r.first : 0;
    let from = since !== null && since > start ? since : start;
    let fresh = r.times.filter(x => x > from);
    let span = Math.max(r.now - from, 1);
    p.samples = p.samples.filter(s => at - s.ts < 24 * 3600 * 1000);
    p.samples.push({ ts: at, n: fresh.length, span: Math.round(span), cut: since !== null && start > since });
    if (fresh.length) {
        p.lastAt = Math.round(at - (r.now - Math.max(...fresh)) * 1000);
        if (r.example) p.example = r.example;
    }
    p.lastNow = r.now;
    p.ts = at;
    return p;
}

// warnings per hour over the readings of the last `windowMs`, and how many were seen in that time
function powerRate(p, at, windowMs) {
    if (!p || !p.samples) return null;
    let s = p.samples.filter(x => at - x.ts < windowMs);
    let n = s.reduce((a, x) => a + x.n, 0), span = s.reduce((a, x) => a + x.span, 0);
    if (!span) return null;
    return { perHour: n * 3600 / span, seen: n, spanSec: span, partial: s.some(x => x.cut) };
}

// The low-voltage warnings as the dashboard shows them, from either record. level: 0 = fine, 1 = some,
// 2 = the phone is being slowed down.
function powerNow(p, at, model) {
    if (!p.counter) {
        let h = powerRate(p, at, HOUR), d = powerRate(p, at, 24 * HOUR);
        if (!h) return null;
        // the log shows only a part of them, so any warning counts
        let perHour = Math.round(h.perHour * 10) / 10;
        return { perHour, seenHour: h.seen, seenDay: d ? d.seen : h.seen, daySpanSec: d ? d.spanSec : h.spanSec, partial: h.partial,
            level: perHour >= 10 ? 2 : perHour > 0 ? 1 : 0, lastAt: p.lastAt || null, example: p.example || null, ts: p.ts };
    }
    let sum = (ms, from) => p.samples.filter(s => at - s.ts < ms && s.ts >= from).reduce((a, s) => ({ n: a.n + s.n, span: a.span + s.span }), { n: 0, span: 0 });
    // the last hour, but only since the phone's last start: a new cable has to show at once
    let hour = sum(HOUR, p.bootAt), day = sum(24 * HOUR, 0), round = (x) => Math.round(x * 100) / 100;
    let perSec = hour.span ? hour.n / hour.span : p.uptime > 0 ? p.total / p.uptime : 0;
    // Galaxy S8 and Note8: phones at full speed count up to 9 a second, phones with a weak supply 2,300 to
    // 4,000 (34 phones, December 2026). On the S10 the driver pauses 0.1 s after each warning, so it can't
    // count more than 10 a second; its limits, used for all other phones too, are a first guess.
    let [some, many] = /^SM-(G95[05]|N950)/.test(model || '') ? [10, 100] : [0.5, 5];
    return { counter: true, perSec: round(perSec), lastPerSec: p.last ? round(p.last.n / p.last.span) : null, seenDay: day.n, daySpanSec: day.span, total: p.total, upSec: Math.round(p.uptime),
        level: perSec >= many ? 2 : perSec >= some ? 1 : 0, lastAt: p.lastAt || null, ts: p.ts };
}

// What the battery contacts give the phone: mA > 0 = it is fed there (a dummy battery or a board), 0 = nothing.
// battery: a battery with its sensor is connected, so a current is that battery's, not a supply's.
// null = the phone doesn't say. A few mA are measuring noise.
function contactsNow(live) {
    let b = live.battery;
    if (!b || (b.none && b.mA == null)) return null;
    return { battery: !b.none, mA: b.none && b.mA <= -20 ? -b.mA : 0, mV: b.mV };
}

// The heat limit as the dashboard shows it: how far the most limited cores are held below their top clock.
// Same levels as powerNow. On the S8, 7% costs no hashrate, 14% about 10%, 16% about 13%, 22% about 14%.
function heatNow(live) {
    if (!live.heat || !live.heat.length) return null;
    let cut = Math.max(-1, ...live.heat.filter(h => h.top).map(h => Math.round((1 - h.mhz / h.top) * 100)));
    let share = Math.max(...live.heat.map(h => h.step / h.max));
    let level = cut >= 0 ? (cut >= 20 ? 2 : cut >= 10 ? 1 : 0) : share >= 0.3 ? 2 : share >= 0.15 ? 1 : 0;
    return { cut: cut >= 0 ? cut : null, level, parts: live.heat };
}

function parseKv(text) {
    let o = {};
    for (let line of String(text || '').replace(ANSI, '').split('\n')) {
        let i = line.indexOf('=');
        if (i > 0) o[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return o;
}

// turn the raw KEY=value output into the registry's device facts
function factsFrom(kv) {
    let s = (v) => (v && v !== 'null' && v !== 'unknown' ? v : null);
    let n = (v) => (v !== undefined && v !== '' && isFinite(Number(v)) ? Number(v) : null);
    let su = s(kv.su_path);
    // root over ADB: su grants it, or the ADB shell already runs as root (adbd as root)
    let rootGranted = /uid=0\b/.test(kv.su_id || '') || kv.shell_uid === '0';
    let suv = s(kv.su_version) || '';
    let rootKind = /magisk/i.test(suv) ? 'Magisk' : /kernelsu|ksu/i.test(suv) ? 'KernelSU' : /apatch/i.test(suv) ? 'APatch' : (su ? 'su' : null);
    let pkgs = {};
    for (let [k, v] of Object.entries(kv)) if (k.startsWith('pkg_')) pkgs[k.slice(4)] = s(v);
    let soc = s(kv.socmodel) ? [s(kv.socmfr), s(kv.socmodel)].filter(Boolean).join(' ') : (s(kv.platform) || s(kv.hardware));
    let temp = n(kv.battemp);
    let statusCodes = { 1: 'unknown', 2: 'charging', 3: 'discharging', 4: 'not charging', 5: 'full' };
    return {
        make: s(kv.make) ? kv.make.charAt(0).toUpperCase() + kv.make.slice(1) : null,
        brand: s(kv.brand),
        model: s(kv.model),
        marketName: s(kv.marketname) || s(kv.marketname2) || s(kv.marketname3),
        device: s(kv.device),
        android: s(kv.android),
        sdk: n(kv.sdk),
        securityPatch: s(kv.patch),
        build: s(kv.build),
        abi: s(kv.abi),
        soc,
        kernel: s(kv.kernel),
        cores: n(kv.cores),
        ramMB: n(kv.memkb) ? Math.round(n(kv.memkb) / 1024) : null,
        dataFreeMB: n(kv.datafreekb) ? Math.round(n(kv.datafreekb) / 1024) : null,
        dataTotalMB: n(kv.datatotalkb) ? Math.round(n(kv.datatotalkb) / 1024) : null,
        uptimeSec: n(kv.uptime) ? Math.round(n(kv.uptime)) : null,
        androidId: s(kv.androidid),
        serial: s(kv.serial) || s(kv.serial2),
        wlanIp: s(kv.wlanip),
        wlanMac: s(kv.wlanmac),
        adbTcpPort: n(kv.adbport),
        batteryLevel: n(kv.batlevel),
        batteryTemp: temp !== null ? temp / 10 : null,
        batteryStatus: statusCodes[n(kv.batstatus)] || null,
        powered: kv.batac === 'true' || kv.batusb === 'true',
        // root: is there su, which kind, and does the ADB shell actually get root?
        root: { su: !!su, kind: rootKind, version: suv || null, adbGranted: rootGranted },
        termux: pkgs['com.termux'] || null,
        termuxBoot: pkgs['com.termux.boot'] || null,
        termuxApi: pkgs['com.termux.api'] || null,
        userland: pkgs['tech.ula'] || null,
        ccminerProcess: s(kv.ccminer_proc),
        complete: kv.inv_done === '1'
    };
}

class Adb {
    constructor(config) {
        let a = config.adb || {};
        this.cfg = {
            enabled: a.enabled === true,
            bin: typeof a.bin === 'string' && a.bin ? a.bin : 'adb',
            port: Number(a.port) > 0 && Number(a.port) < 65536 ? Number(a.port) : 5555,
            timeoutSec: Math.min(Math.max(Number(a.timeoutSec) || 20, 5), 600),
            // the light reading (LIVE_SCRIPT): temperature, low-voltage counter, charger, heat limit, uptime; 0 = off
            liveEveryMin: a.liveEveryMin === 0 ? 0 : Math.min(Math.max(Number(a.liveEveryMin) || 1, 1), 60),
            // device info changes rarely: once a day, and after a restart of the phone
            inventoryEveryMin: Math.max(Number(a.inventoryEveryMin) || 1440, 1),
            // the SSH ports, while ADB is connected (else every minute)
            sshEveryMin: Math.min(Math.max(Number(a.sshEveryMin) || 10, 1), 1440),
            parallel: Math.min(Math.max(Number(a.parallel) || 6, 1), 32),
            scan: Array.isArray(a.scan) ? a.scan.filter(x => typeof x === 'string') : [],
            // how long a scan waits for each address, and how often it tries silent ones again
            scanTimeoutSec: Math.min(Math.max(Number(a.scanTimeoutSec) || 3, 0.5), 15),
            scanRetries: a.scanRetries === 0 ? 0 : Math.min(Math.max(Math.floor(Number(a.scanRetries)) || 1, 0), 5),
            // known phones that don't answer are looked for on the network this often; 0 = only when someone scans
            autoScanMin: a.autoScanMin === 0 ? 0 : Math.min(Math.max(Number(a.autoScanMin) || 60, 10), 1440),
            // phones where the light reading finds no CPU sensor: temperature every tempEveryMin
            tempEveryMin: Math.min(Math.max(Number(a.tempEveryMin) || 3, 1), 60),
            // phones without the low-voltage counter: the kernel log is checked for power warnings
            // (SMPL_WARN) every powerEveryMin; 0 = off
            powerEveryMin: a.powerEveryMin === 0 ? 0 : Math.min(Math.max(Number(a.powerEveryMin) || 10, 1), 120),
            // more than ~100-200 phones on one adb server gets unreliable: spread them over several
            // servers (ports serverPort, serverPort+1, ...); each phone always uses the same one
            servers: Math.min(Math.max(Number(a.servers) || 1, 1), 16),
            serverPort: Number(a.serverPort) > 0 && Number(a.serverPort) < 65000 ? Number(a.serverPort) : 5037
        };
        this.version = null;
        this.missing = false;
        this.usb = null;           // lib/usb.js: phones on slave computers have the addresses 127.77.x.y
    }

    // the phone that is plugged in at such an address ("127.77.0.4:5555"); null = none, or not such an address
    cable(serial) { return (this.usb && this.usb.at(String(serial || '').replace(/:\d+$/, ''))) || null; }

    // which adb server a phone (or USB serial) belongs to: stable, by its address
    serverOf(serial) {
        if (this.cfg.servers <= 1 || !serial) return 0;
        let s = String(serial).replace(/:\d+$/, ''), h = 0;
        for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
        return h % this.cfg.servers;
    }

    serverArgs(args, server) {
        // a phone on a slave: through that slave's adb server, which knows it by its real serial number
        let p = args[0] === '-s' && this.cable(args[1]);
        if (p) return ['-H', p.server, '-P', '5037', '-s', p.serial].concat(args.slice(2));
        if (this.cfg.servers <= 1 && this.cfg.serverPort === 5037) return args;
        let serial = args[0] === '-s' || args[0] === 'connect' || args[0] === 'disconnect' ? args[1] : null;
        let k = server !== undefined ? server : this.serverOf(serial);
        return ['-P', String(this.cfg.serverPort + k)].concat(args);
    }

    // run the adb tool; never throws. With several servers, commands for a phone go to its own server
    // (server: a number to pick one explicitly, e.g. for `adb devices`)
    exec(args, timeoutMs, server) {
        args = this.serverArgs(args, server);
        return new Promise(resolve => {
            let out = '', err = '', done = false, child;
            let finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(Object.assign({ out: out.replace(ANSI, ''), err: err.replace(ANSI, '') }, r)); };
            try {
                child = spawn(this.cfg.bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
            } catch (e) {
                return finish({ code: null, error: e.message });
            }
            let timer = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch (e) {}
                try { child.stdout.destroy(); child.stderr.destroy(); } catch (e) {}
                finish({ code: null, timedOut: true });
            }, timeoutMs || this.cfg.timeoutSec * 1000);
            child.stdout.on('data', d => { if (out.length < 256 * 1024) out += d; });
            child.stderr.on('data', d => { if (err.length < 64 * 1024) err += d; });
            child.on('error', e => {
                if (e.code === 'ENOENT') this.missing = true;
                finish({ code: null, error: e.code === 'ENOENT' ? 'The `adb` tool is not installed on the proxy machine (Debian/Raspberry Pi OS: sudo apt install adb).' : e.message });
            });
            child.on('close', code => finish({ code }));
        });
    }

    // the phone's screen as a PNG file. Android may print a warning before the picture (several displays),
    // so everything before the PNG signature is dropped
    screenshot(serial, timeoutMs) {
        const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), MAX = 40 * 1024 * 1024;
        return new Promise(resolve => {
            let parts = [], size = 0, err = '', done = false, child, timer;
            let finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
            try {
                child = spawn(this.cfg.bin, this.serverArgs(['-s', serial, 'exec-out', 'screencap', '-p']), { stdio: ['ignore', 'pipe', 'pipe'] });
            } catch (e) { return finish({ ok: false, error: e.message }); }
            let stop = (error) => { try { child.kill('SIGKILL'); } catch (e) {} finish({ ok: false, error }); };
            timer = setTimeout(() => stop('The phone took too long to send its screen.'), timeoutMs || 15000);
            child.stdout.on('data', d => { size += d.length; if (size > MAX) stop('The picture is too large.'); else parts.push(d); });
            child.stderr.on('data', d => { if (err.length < 4096) err += d; });
            child.on('error', e => finish({ ok: false, error: e.message }));
            child.on('close', () => {
                let buf = Buffer.concat(parts), at = buf.indexOf(PNG);
                // 24 = signature + the header chunk up to width and height
                if (at < 0 || buf.length < at + 24) return finish({ ok: false, error: (err || buf.toString('latin1', 0, 300)).replace(ANSI, '').trim().slice(0, 200) || 'The phone sent no picture.' });
                buf = buf.subarray(at);
                finish({ ok: true, png: buf, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) });
            });
        });
    }

    async checkVersion() {
        let r = await this.exec(['version'], 10000);
        let m = /Android Debug Bridge version ([\d.]+)/.exec(r.out);
        this.version = m ? m[1] : null;
        this.missing = !!r.error && /not installed/.test(r.error);
        return this.version;
    }

    serial(ip, port) { return `${ip}:${port || this.cfg.port}`; }

    // connect (or confirm the connection); result.state: device | unauthorized | offline | refused | unreachable | error
    async connect(ip, port) {
        let serial = this.serial(ip, port);
        if (isCable(ip)) return Object.assign({ serial }, this.cableState(ip));
        let r = await this.exec(['connect', serial], 12000);
        if (r.error) return { ok: false, state: 'error', msg: r.error, serial };
        let text = (r.out + r.err).trim();
        if (/refused/i.test(text)) return { ok: false, state: 'refused', msg: 'Nothing listening on the ADB port (is TCP ADB enabled on the phone?)', serial };
        if (/authenticate|unauthorized/i.test(text)) return { ok: false, state: 'unauthorized', msg: 'Phone has not allowed this proxy: accept "Allow USB debugging" on the phone, or use "Install ADB key".', serial };
        if (/cannot connect|failed to connect|timed out|No route|unreachable/i.test(text) || r.timedOut) return { ok: false, state: 'unreachable', msg: 'Phone not reachable on the network.', serial };
        let st = await this.state(serial);
        return Object.assign({ serial }, st);
    }

    // the same for a phone on a slave: the hub knows it already
    cableState(ip) {
        let p = this.cable(ip), no = (state, msg) => ({ ok: false, state, msg });
        if (!p) return no('unreachable', 'The phone is not plugged into a USB slave now.');
        // the adb tool ends an adb server of another version, and with it all phones on that slave
        let v = (/^1\.0\.\d+/.exec(p.adb) || [])[0];
        if (this.version && v && v !== this.version) return no('error', `ADB on ${p.slave} has version ${v}, this machine ${this.version}: they have to be the same.`);
        if (p.state === 'device') return { ok: true, state: 'device', msg: null };
        if (p.state === 'unauthorized') return no('unauthorized', 'The phone does not accept the slaves\' ADB key: install it with Apply while the phone is on WiFi, or accept "Allow USB debugging" on the phone.');
        if (p.state === 'starting') return no('offline', p.error || 'The phone was just plugged in and is being connected.');
        return no(p.state === 'offline' ? 'offline' : 'error', p.error || `ADB on ${p.slave} says: ${p.state}`);
    }

    async state(serial) {
        let r = await this.exec(['-s', serial, 'get-state'], 8000);
        let text = (r.out + ' ' + r.err).trim();
        if (/^device\b/.test(r.out.trim())) return { ok: true, state: 'device', msg: null };
        if (/unauthorized/i.test(text)) return { ok: false, state: 'unauthorized', msg: 'Phone has not allowed this proxy: accept "Allow USB debugging" on the phone, or use "Install ADB key".' };
        if (/offline/i.test(text)) return { ok: false, state: 'offline', msg: 'ADB connection is offline; try Reconnect.' };
        return { ok: false, state: 'error', msg: r.error || text.slice(0, 200) || 'ADB not connected' };
    }

    // `adb devices -l`: TCP ones are ip:port; anything else is USB
    async devices() {
        let list = [], err = null, out = '';
        for (let k = 0; k < this.cfg.servers; k++) {
            let r = await this.exec(['devices', '-l'], 10000, k);
            if (r.error) { err = r.error; continue; }
            out += r.out.split('\n').slice(1).join('\n') + '\n';
        }
        if (err && !out.trim()) return { ok: false, error: err, list: [] };
        for (let line of ('\n' + out).split('\n').slice(1)) {
            let m = /^(\S+)\s+(device|unauthorized|offline|recovery|sideload|bootloader|no permissions)(.*)$/.exec(line.trim());
            if (!m) continue;
            let extra = {};
            for (let kv of m[3].trim().split(/\s+/)) { let i = kv.indexOf(':'); if (i > 0) extra[kv.slice(0, i)] = kv.slice(i + 1); }
            let tcp = /^[\d.]+:\d+$/.test(m[1]);
            list.push({ serial: m[1], state: m[2], usb: !tcp, model: (extra.model || '').replace(/_/g, ' ') || null, product: extra.product || null, device: extra.device || null });
        }
        return { ok: true, list };
    }

    // run a shell script on the phone, as the shell user or as root
    async shell(serial, script, opts) {
        opts = opts || {};
        let b64 = Buffer.from(String(script)).toString('base64');
        if (b64.length <= 2500) {
            let runner = opts.root ? ROOT_RUNNER : 'sh';
            return this.exec(['-s', serial, 'shell', `echo ${b64} | base64 -d | ${runner}`], opts.timeoutMs);
        }
        // long scripts: older Android limits a shell command to ~4 KB, so push it as a file and run that
        let name = 'vp-' + require('crypto').randomBytes(5).toString('hex') + '.sh';
        let local = require('path').join(require('os').tmpdir(), name);
        try { require('fs').writeFileSync(local, String(script), { mode: 0o600 }); } catch (e) { return { code: null, error: e.message, out: '', err: '' }; }
        let remote = '/data/local/tmp/' + name;
        let p = await this.exec(['-s', serial, 'push', local, remote], 20000);
        try { require('fs').unlinkSync(local); } catch (e) {}
        if (p.error || p.code !== 0) return { code: null, error: p.error || ('could not copy the script to the phone: ' + (p.out + p.err).trim().slice(0, 200)), out: '', err: '' };
        let run = opts.root ? `${ROOT_RUNNER} < ${remote}` : `sh ${remote}`;
        return this.exec(['-s', serial, 'shell', `${run}; rc=$?; rm -f ${remote}; exit $rc`], opts.timeoutMs);
    }

    async inventory(serial) {
        let r = await this.shell(serial, INVENTORY_SCRIPT, { timeoutMs: 45000 });
        if (r.error) return { ok: false, error: r.error };
        if (r.timedOut) return { ok: false, error: 'Timed out reading device info.' };
        let kv = parseKv(r.out);
        if (kv.inv_done !== '1') return { ok: false, error: (r.err || r.out || 'no answer').trim().slice(0, 200) };
        return { ok: true, facts: factsFrom(kv) };
    }

    // the light reading (see LIVE_SCRIPT), as the shell user
    async live(serial) {
        let r = await this.exec(['-s', serial, 'shell', LIVE_SCRIPT], 8000);
        if (r.error || r.timedOut) return { ok: false, error: r.error || 'timed out' };
        let p = parseLive(r.out);
        if (!p.done || p.uptime === null) return { ok: false, error: (r.err || r.out || 'no answer').trim().slice(0, 200) };
        return Object.assign({ ok: true }, p);
    }

    // CPU temperature. ccminer can't report it on phones (it only looks at /sys/class/hwmon, which
    // phones don't have) and Android doesn't let Termux read the sensors, but the ADB shell may:
    // Android's thermal service (type 0 = CPU), else the CPU thermal zones.
    async cpuTemp(serial, root) {
        let r = await this.shell(serial, TEMP_SCRIPT, { root: !!root, timeoutMs: 15000 });
        if (r.error || r.timedOut) return { ok: false, error: r.error || 'timed out' };
        let kv = parseKv(r.out);
        let ok = (v) => { v = Number(v); return isFinite(v) && v > 5 && v < 130 ? Math.round(v * 10) / 10 : null; };
        let hal = ok(kv.hal), zone = ok(kv.zone);
        let t = hal !== null ? hal : zone;
        return { ok: t !== null, temp: t, source: hal !== null ? 'thermal service' : zone !== null ? 'thermal zone ' + (kv.zonetype || '') : null, readable: Number(kv.readable) || 0 };
    }

    // power warnings from the kernel log (see POWER_SCRIPT)
    async powerWarnings(serial, root) {
        let script = 'PWR_PATTERN=\'' + POWER_PATTERN + '\'\n' + POWER_SCRIPT;
        let r = await this.shell(serial, script, { root: !!root, timeoutMs: 20000 });
        if (r.error || r.timedOut) return { ok: false, error: r.error || 'timed out' };
        let p = parsePower(r.out);
        if (!p.done || p.now === null) return { ok: false, error: (r.err || r.out || 'no answer').trim().slice(0, 200) };
        if (!p.lines) return { ok: false, error: 'kernel log not readable' };
        return Object.assign({ ok: true }, p);
    }

    // USB phone -> WiFi ADB on the configured port; returns its WiFi address
    async enableTcp(serial) {
        let ip = await this.shell(serial, "ip -f inet addr show wlan0 | awk '/inet / {print $2}' | cut -d/ -f1 | head -n 1", { timeoutMs: 10000 });
        let addr = (ip.out || '').trim();
        if (!/^\d+\.\d+\.\d+\.\d+$/.test(addr)) return { ok: false, error: 'The phone has no WiFi address (is WiFi on and connected?)' };
        let r = await this.exec(['-s', serial, 'tcpip', String(this.cfg.port)], 15000);
        if (r.error) return { ok: false, error: r.error };
        if (!/restarting in TCP mode/i.test(r.out + r.err)) return { ok: false, error: (r.out + r.err).trim().slice(0, 200) || 'adb tcpip failed' };
        await new Promise(res => setTimeout(res, 2500));
        let c = await this.connect(addr);
        return Object.assign({ ip: addr }, c);
    }

    async reboot(serial) {
        let r = await this.exec(['-s', serial, 'reboot'], 15000);
        return r.error ? { ok: false, error: r.error } : (r.code === 0 ? { ok: true } : { ok: false, error: (r.out + r.err).trim().slice(0, 200) || 'reboot failed' });
    }

    async disconnect(serial) {
        if (!this.cable(serial)) return this.exec(['disconnect', serial], 8000);
        await this.exec(['-s', serial, 'reconnect'], 8000);
        await new Promise(res => setTimeout(res, 1000));
        for (let i = 0; i < 16 && !this.cableState(serial.replace(/:\d+$/, '')).ok; i++) await new Promise(res => setTimeout(res, 500));
    }

    // a connection to something on the phone ("tcp:8022", "localabstract:name"), as a socket. It asks the adb server
    // itself, so it also works for phones on a slave, where `adb forward` would open the port on the slave
    open(serial, service) {
        let p = this.cable(serial), args = this.serverArgs(['-s', serial]);
        let port = Number(args[args.indexOf('-P') + 1]) || 5037;
        return new Promise((resolve, reject) => {
            let sock = net.connect({ host: p ? p.server : '127.0.0.1', port, noDelay: true });
            let todo = ['host:transport:' + (p ? p.serial : serial), service];
            let ask = () => { let s = todo.shift(); sock.write(Buffer.byteLength(s).toString(16).padStart(4, '0') + s); };
            let fail = (e) => { clearTimeout(timer); sock.destroy(); reject(e); };
            let timer = setTimeout(() => fail(new Error('no answer from adb')), 10000);
            let gone = () => fail(new Error('the adb server closed the connection'));
            let read = () => {
                let b = sock.read(4);
                if (!b) return;
                if (b.toString() !== 'OKAY') { let m = sock.read(); return fail(new Error(m ? m.toString().slice(4, 200) : 'refused by adb')); }
                if (todo.length) return ask();
                clearTimeout(timer);
                sock.off('readable', read); sock.off('error', fail); sock.off('close', gone);
                resolve(sock);
            };
            sock.on('connect', ask); sock.on('readable', read); sock.on('error', fail); sock.on('close', gone);
        });
    }
}

module.exports = { Adb, factsFrom, parseKv, parseLive, foldLive, foldCounter, parsePower, foldPower, powerRate, powerNow, heatNow, contactsNow, INVENTORY_SCRIPT, LIVE_SCRIPT, TEMP_SCRIPT, POWER_SCRIPT, POWER_PATTERN, ROOT_RUNNER };
