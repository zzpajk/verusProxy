// A phone without Termux's wake lock sleeps when its screen goes off; a library behind the fleet hands out old miners.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path'), cp = require('child_process');
const { fleet, tmp, sleep, config } = require('./helpers.js');
const { evaluate, CHECK_SCRIPT2 } = require('../lib/farm.js');
const { libraryBehind, olderThanFleet } = require('../lib/miner_fleet.js');
const { farmProfile } = require('../lib/config.js');
const boot = require('../lib/farm_boot.js');
console.log = () => {};
const use = async (f, fn) => { try { return await fn(f); } finally { f.close(); } };
const stub = (dir, name, body) => fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });

// ---- the boot script itself, on a stand-in for the phone ----
async function runBoot(mode, wakeLockRc) {
    let d = tmp(), bin = path.join(d, 'bin'), vp = path.join(d, 'home', '.verusproxy');
    fs.mkdirSync(bin); fs.mkdirSync(path.join(d, 'home'));
    stub(bin, 'termux-wake-lock', 'echo x >> ' + d + '/asked; exit ' + wakeLockRc);
    for (let n of ['su', 'pgrep', 'pkill', 'screen']) stub(bin, n, 'exit 1');
    let f = path.join(d, 'boot.sh');
    fs.writeFileSync(f, boot.generate(Object.assign({}, config().farm.defaults, { minerEnv: 'none', agent: false, runner: false, statusLed: false }), 'abcd1234', {}).replaceAll('/data/data/com.termux/files', d));
    let run = () => cp.spawn('sh', [f, mode], { env: { PATH: bin + ':' + process.env.PATH, HOME: d + '/home' }, stdio: 'ignore', detached: true });
    let log = () => { try { return fs.readFileSync(vp + '/boot.log', 'utf8'); } catch (e) { return ''; } };
    let asked = () => { try { return fs.readFileSync(d + '/asked', 'utf8').trim().split('\n').length; } catch (e) { return 0; } };
    let p = run();
    for (let i = 0; i < 200 && !/wake lock/.test(log()); i++) await sleep(20);
    let second = run();
    await new Promise(r => second.on('exit', r));
    let out = { log: log(), asked: asked() };
    try { process.kill(-p.pid); } catch (e) {}
    await sleep(50);
    fs.rmSync(d, { recursive: true, force: true });
    return out;
}
test('the boot script takes the wake lock at boot and when Apply starts it, once per running copy', async () => {
    for (let mode of ['run', 'loop-run']) {
        let r = await runBoot(mode, 0);
        assert.match(r.log, /wake lock taken/, mode);
        assert.equal(r.asked, 1, mode + ': a second start (cron, every 5 min) does nothing');
    }
    let r = await runBoot('loop-run', 1);
    assert.match(r.log, /wake lock FAILED/); assert.doesNotMatch(r.log, /taken/);
});

// ---- reading the phone ----
const HELD = "Wake Locks: size=1\n  PARTIAL_WAKE_LOCK              'termux:service-wakelock' ACQ=-14d13h44m0s469ms LONG (uid=10154 pid=6083)";
function readPhone(power) {
    let d = tmp();
    stub(d, 'dumpsys', power === null ? 'exit 1' : '[ "$1" = power ] && cat <<\'X\'\n  mWakefulness=Dozing\n' + power + '\nX');
    for (let n of ['cmd', 'pm', 'locksettings']) stub(d, n, 'exit 0');
    let out = cp.spawnSync('sh', ['-c', CHECK_SCRIPT2], { env: { PATH: d + ':' + process.env.PATH } }).stdout.toString();
    fs.rmSync(d, { recursive: true, force: true });
    return Object.fromEntries(out.trim().split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}
const lockItem = (kv) => evaluate(Object.assign({ uid: '0', 'pkg_com.termux': '1', 'pkg_com.termux.boot': '1' }, kv), farmProfile(config()).profile, 's', {}, {}).items.find(i => i.key === 'wakeLock');
test('the check reads the lock Android lists now', () => {
    let kv = readPhone(HELD);
    assert.equal(kv.wake, 'Dozing'); assert.equal(lockItem(kv).ok, true);
    assert.equal(lockItem(readPhone("Wake Locks: size=1\n  DOZE_WAKE_LOCK  'DreamManagerService' ACQ=-5h (uid=1000)")).ok, false);
    assert.equal(lockItem(readPhone("Wake Locks: size=0")).ok, false);
    assert.equal(lockItem(readPhone(HELD.replace(' ACQ', ' DISABLED ACQ'))).ok, false, 'switched off by Doze');
    assert.equal(lockItem(readPhone(null)).ok, null);
    // Android 11's log of past wake locks, below the list, names released locks too
    let past = "\n\nWake Lock Log\n  12-29 21:20:01.123 - 10109 - ACQ termux:service-wakelock (partial)\n  12-29 21:25:01.456 - 10109 - REL termux:service-wakelock\n  PARTIAL_WAKE_LOCK              'termux:service-wakelock' ACQ=-1s";
    assert.equal(lockItem(readPhone("Wake Locks: size=0" + past)).ok, false, 'only in the log');
    assert.equal(lockItem(readPhone("Wake Locks: size=1\n  DOZE_WAKE_LOCK  'DreamManagerService' ACQ=-5h (uid=1000)" + past)).ok, false);
    assert.equal(lockItem(readPhone(HELD + past)).ok, true);
    assert.equal(lockItem(readPhone(HELD.replace('PARTIAL', 'FULL'))).ok, false, 'the type counts too');
    assert.equal(lockItem(readPhone(HELD + HELD.split('\n')[1].replace(/^/, '\n'))).ok, true, 'held twice is fine');
    assert.ok(Buffer.from(CHECK_SCRIPT2).toString('base64').length <= 2500, 'short enough to be piped to the phone');
});

test('the shell of the Apply step: held already, taken by Termux, taken as root, not taken', () => use(fleet({ 's8-a': { unpacked: true } }), async f => {
    let cmd = (await f.farm.apply('s8-a', true, 'test')).steps.find(s => s.key === 'wakeLock').cmd;
    let run = (termux, root, held) => {
        let d = tmp(), usr = path.join(d, 'usr', 'bin');
        fs.mkdirSync(usr, { recursive: true });
        if (held) fs.writeFileSync(d + '/held', '');
        stub(d, 'dumpsys', '[ -f ' + d + '/held ] && cat <<\'X\'\n' + HELD + '\nX\nexit 0');
        stub(d, 'sleep', 'exit 0');
        stub(d, 'su', 'echo termux >> ' + d + '/log; shift 2; sh -c "$1"');
        stub(usr, 'termux-wake-lock', termux ? 'touch ' + d + '/held' : 'exit 1');
        stub(d, 'am', 'echo root >> ' + d + '/log;' + (root ? 'touch ' + d + '/held' : 'exit 1'));
        let r = cp.spawnSync('sh', ['-c', cmd.replaceAll('/data/data/com.termux/files', d)], { env: { PATH: d + ':' + process.env.PATH } });
        let log = ''; try { log = fs.readFileSync(d + '/log', 'utf8').trim().replace(/\n/g, ','); } catch (e) {}
        fs.rmSync(d, { recursive: true, force: true });
        return [r.status, log];
    };
    assert.deepEqual(run(true, true, true), [0, ''], 'held already: nothing asked');
    assert.deepEqual(run(true, true, false), [0, 'termux']);
    assert.deepEqual(run(false, true, false), [0, 'termux,root']);
    assert.deepEqual(run(false, false, false), [1, 'termux,root']);
}));

// ---- Apply and the batch ----
test('Apply takes the lock on a new phone, after opening Termux', () => use(fleet({ 's8-a': {} }), async f => {
    let keys = (await f.farm.apply('s8-a', true, 'test')).steps.map(s => s.key);
    assert.ok(keys.indexOf('wakeLock') > keys.indexOf('foreground') && keys.includes('foreground'), keys.join());
    f.phone('s8-a').openssh = f.phone('s8-a').unpacked = true;
    let steps = (await f.farm.apply('s8-a', true, 'test')).steps.map(s => s.key);
    assert.ok(steps.indexOf('batteryOptimisation') < steps.indexOf('bootScript'), 'or Termux asks on the screen');
    let job = await f.run();
    assert.equal(job.phones[0].state, 'ready', job.phones[0].result);
    assert.ok(f.phone('s8-a').done.has('wakeLock'));
}));

test('no lock, or no answer about it: not ready', () => use(fleet({ 's8-no': { broken: /service-wakelock/ }, 's8-unread': { wakeUnread: true } }), async f => {
    await f.run();
    assert.equal(f.result('s8-no').state, 'failed'); assert.match(f.result('s8-no').result, /wake lock/);
    assert.equal(f.result('s8-unread').state, 'manual'); assert.match(f.result('s8-unread').result, /could not read.*wake lock/);
}));

test('a phone that was in sync stays in sync; one that lost the lock gets only that step, no miner restart', () => use(fleet({ 's8-a': {} }), async f => {
    await f.run();
    assert.equal((await f.farm.apply('s8-a', true, 'test')).status, 'in sync');
    f.phone('s8-a').done.delete('wakeLock');
    let r = await f.farm.apply('s8-a', false, 'test');
    assert.deepEqual(r.steps.map(s => s.key), ['wakeLock']);
    assert.equal(r.after.status, 'in sync');
}));

// ---- miner library against the fleet ----
const S = c => c.repeat(64), T = 1.79e12;
const lib = (c, added, o) => Object.assign({ sha256: S(c), arch: 'aarch64', added: T + added, commit: c.repeat(40), branch: 'main', label: 'main ' + c }, o);
const ph = (name, c, built, o) => Object.assign({ name, inv: { model: 'SM-G950F', abi: 'arm64-v8a' }, minerBin: { sha: S(c), build: { commit: c.repeat(40), branch: 'main', built: T + built } } }, o);
test('the library is behind only when most phones of a model run something newer', () => {
    let phones = [ph('p1', 'b', 200), ph('p2', 'b', 201), ph('p3', 'a', 100)];
    let r = libraryBehind([lib('a', 100)], phones);
    assert.equal(r.length, 1);
    assert.deepEqual([r[0].phones, r[0].of, r[0].device, r[0].build, r[0].newest], [2, 3, 'p1', 'main bbbbbbb', 'main aaaaaaa']);
    assert.deepEqual(libraryBehind([lib('a', 100), lib('b', 999)], phones), [], 'copied: the warning goes');
    assert.deepEqual(libraryBehind([lib('c', 300)], phones), [], 'the library is ahead');
    assert.deepEqual(libraryBehind([lib('a', 100)], [ph('p1', 'b', 200), ph('p3', 'a', 100)].concat(ph('p4', 'a', 100))), [], 'one phone trying a build out');
    assert.deepEqual(libraryBehind([lib('a', 100)], [ph('x', 'b', 200, { inv: { model: 'SM-G973F' } })]), [], 'one phone of another model');
    assert.equal(libraryBehind([], phones)[0].newest, null);
    // an old build copied late is still old
    assert.equal(libraryBehind([lib('a', 900)], phones).length, 1);
    // the phone to copy from is one that answers; the others still count
    phones[0].minerBin.error = 'timed out';
    assert.deepEqual([libraryBehind([lib('a', 100)], phones)[0].device, libraryBehind([lib('a', 100)], phones)[0].phones], ['p2', 2]);
});

test('Apply\'s plan names the build, and says when phones run a newer one', () => use(fleet({ 's8-a': {}, 's8-b': {}, 's8-c': {} }), async f => {
    let what = async () => (await f.farm.apply('s8-a', true, 'test')).steps.find(s => s.key === 'minerProgram' && s.via === 'miner-install').what;
    f.farm.miner.library = [lib('a', 100)];
    assert.match(await what(), /Install the miner main a from the box library to \S+$/);
    for (let n of ['s8-b', 's8-c']) f.stats.workers.get(n).minerBin = ph(n, 'b', 200).minerBin;
    assert.match(await what(), /main a .*not the fleet's newest: 2 SM-G950F phones run main bbbbbbb.*Copy from device.*s8-b/);
    f.farm.miner.library.push(lib('b', 300));
    assert.match(await what(), /Install the miner main b from the box library to \S+$/);
}));

// ---- battery ----
test('a battery that stopped charging is mentioned, a full one, a missing one or an old reading is not', () => use(fleet({ 's8-a': {} }), async f => {
    let w = f.stats.workers.get('s8-a'), live = (b, o) => { w.live = Object.assign({ ts: Date.now(), charger: { mA: 1800 }, battery: Object.assign({ none: false, level: 78, status: 'Not charging', health: 'Safety timer expire' }, b) }, o); return f.farm.warnings('s8-a'); };
    assert.match(live()[0], /stopped charging at 78 %.*Safety timer expire/);
    for (let x of [live({ level: 100 }), live({ status: 'Charging' }), live({ none: true }), live({}, { charger: { mA: 0 } }), live({}, { ts: Date.now() - 3600000 })]) assert.deepEqual(x, []);
    live();
    let job = await f.run();
    assert.equal(job.phones[0].state, 'ready');
    assert.match(job.phones[0].result, /stopped charging/);
}));
