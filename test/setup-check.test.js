// What the setup check compares: the boot script's stamp, the content of the miner settings, and the history.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path'), cp = require('child_process');
const { fleet, tmp, config } = require('./helpers.js');
const { farmProfile } = require('../lib/config.js');
const { readConf, compareConf } = require('../lib/miner_conf.js');
const { minerConf } = require('../lib/farm_setup.js');
const { FarmLog } = require('../lib/farm_log.js');
const { CHECK_SCRIPT, CHECK_SCRIPT2, CHECK_SCRIPT3 } = require('../lib/farm.js');
const boot = require('../lib/farm_boot.js');
const lines = []; console.log = (...a) => lines.push(a.join(' '));
const use = async (f, fn) => { try { return await fn(f); } finally { f.close(); } };
const item = (f, name, key) => f.stats.workers.get(name).farm.items.find(i => i.key === key);
const SET_UP = ['bootScript', 'batteryOptimisation', 'cpuset', 'batterySpoof', 'ccminer', 'cronWatchdog', 'magiskGrant', 'foreground', 'statusLed', 'lockScreen', 'wakeLock', 'keys', 'minerProgram'];
const ready = (o) => Object.assign({ unpacked: true, openssh: true, done: new Set(SET_UP) }, o);
const WALLET = 'R' + '1'.repeat(33);

// ---- the stamp ----
test('the stamp changes with what the boot script contains, and only with that', () => {
    let stamp = (set, more) => { let c = config(); Object.assign(c.farm, { proxyUrl: 'http://192.168.1.12:8080' }, more); Object.assign(c.farm.defaults, set); return farmProfile(c); };
    let base = stamp({});
    // each of these has a check of its own, or none is needed
    for (let set of [{ findMeMin: 3 }, { ledColorOk: '00FF00' }, { expectedMHs: 5 }, { minerBuild: 'abc' }, { wallet: WALLET }, { testing: true }, { minerThreads: 4 }, { retireBootScripts: [] }, { termuxSource: 'fdroid' }]) {
        assert.equal(stamp(set).stamp, base.stamp, JSON.stringify(set));
        assert.notEqual(stamp(set).settings, base.settings, 'but the phone is checked again: ' + JSON.stringify(set));
    }
    for (let set of [{ cpuset: '0-3' }, { adbWifiPort: 5556 }, { minerArgs: '-t 4' }, { minerEnv: 'none' }, { keepForeground: false }, { batterySpoof: false }, { screenTimeoutMin: 5 }, { statusLed: false }, { runner: false }, { agent: false }])
        assert.notEqual(stamp(set).stamp, base.stamp, JSON.stringify(set));
    assert.notEqual(stamp({}, { proxyUrl: 'http://192.168.1.13:8080' }).stamp, base.stamp, 'the proxy moved');
    let c = config(); c.farm.proxyUrl = 'http://192.168.1.12:8080'; c.miner = Object.assign({}, c.miner, { path: '~/other/ccminer' });
    assert.notEqual(farmProfile(c).stamp, base.stamp, 'the miner moved');
    // the stamp is made from the script itself: equal stamps, equal scripts
    let text = (p) => boot.generate(p.profile, 'x', { proxyUrl: 'http://192.168.1.12:8080' });
    assert.equal(text(stamp({ findMeMin: 3 })), text(base));
});

// ---- verus.conf ----
const want = { pools: ['192.168.1.12:8000'], own: ['192.168.1.12', '10.0.0.5'], wallet: WALLET, walletSure: true, worker: 's8-aaaaaa', threads: 8 };
const conf = (o) => JSON.stringify(Object.assign(JSON.parse(minerConf({ poolHost: '192.168.1.12', poolPort: 8000, wallet: WALLET, worker: 's8-aaaaaa', threads: 8 })), o));
const cmp = (text, names, w) => compareConf(text, String(text || '').length, Object.assign({}, want, w), names);
const pools = (...urls) => ({ pools: urls.map(url => ({ url })) });
test('miner settings are compared by what they mean', () => {
    for (let [o, w] of [[{}], [{ pools: [{ name: 'mine', url: 'stratum+tcp://192.168.1.12:8000' }] }], [pools('stratum+tcp://10.0.0.5:8000')], [{ 'cpu-priority': 2 }], [{ user: WALLET + '.old-name' }], [{ threads: undefined }],
        [pools('stratum+tcp://192.168.1.12:8000', 'stratum+tcp://pool.example:1')], [{ pools: undefined, url: 'stratum+tcp://192.168.1.12:8000' }],
        [{ user: 'R' + '2'.repeat(33) + '.a' }, { walletSure: false }], [{ threads: 4 }, { threads: null }]])
        assert.deepEqual(cmp(conf(o), null, w).ok, true, JSON.stringify(o));
    for (let [o, text, w] of [[pools('stratum+tcp://192.168.1.99:8000'), /pool 192\.168\.1\.99:8000/], [pools('stratum+tcp://192.168.1.12:8001'), /pool/], [{ pools: [] }, /pool missing/],
        [{ user: 'R' + '2'.repeat(33) + '.a' }, /another wallet \(…222222\)/], [{ user: WALLET }, /no worker name/], [{ threads: 6 }, /6 threads/],
        [{}, /pool 192\.168\.1\.12:8000, then|pool/, { pools: ['127.0.0.1:8000', '192.168.1.12:8000'] }]]) {
        let r = cmp(conf(o), null, w);
        assert.equal(r.ok, false, JSON.stringify(o)); assert.match(r.have, text);
    }
    assert.match(cmp('{ "pools": [', null).have, /damaged/);
    let taken = cmp(conf({ user: WALLET + '.s8-bbbbbb' }), { taken: n => n === 's8-bbbbbb' });
    assert.equal(taken.ok, false); assert.match(taken.have, /s8-bbbbbb belongs to another phone/); assert.equal(taken.worker, null);
    assert.equal(cmp(conf({})).worker, 's8-aaaaaa');
    // nothing to compare with, or not read: not drift
    assert.equal(compareConf(undefined, undefined, want).ok, null);
    assert.equal(compareConf(conf({}), 9000, want).ok, null);
    assert.equal(compareConf(conf({}), 300, { missing: 'unknown the wallet' }).ok, null);
    assert.equal(readConf('[]'), null);
});

test('a phone that mines somewhere else drifts, and Apply corrects it and restarts the miner', () => use(fleet({
    's8-a': ready({ conf: conf({ pools: [{ url: 'stratum+tcp://203.0.113.9:3956' }], user: WALLET + '.my-name' }) }),
    's8-b': ready({ conf: conf({ pools: [{ url: 'stratum+tcp://127.0.0.1:8000' }], user: WALLET + '.s8-a' }) }),
    's8-c': ready({ conf: conf({ pools: [{ url: 'stratum+tcp://127.0.0.1:8000' }], user: WALLET + '.whatever' }) })
}, null, null, { devices: { 's8-c': { wallet: '' } } }), async f => {
    f.list.forEach(p => { p.startSshd(); });
    await new Promise(r => setTimeout(r, 30));
    for (let n of ['s8-a', 's8-b', 's8-c']) await f.farm.checkOne(n);
    assert.match(item(f, 's8-a', 'minerConf').have, /pool 203\.0\.113\.9:3956/);
    assert.match(item(f, 's8-b', 'minerConf').have, /worker name s8-a belongs to another phone/);
    assert.equal(f.stats.workers.get('s8-c').farm.status, 'in sync');
    let r = await f.farm.apply('s8-a', false, 'test');
    assert.equal(r.ok, true, JSON.stringify(r.steps.filter(s => !s.ok)));
    assert.deepEqual(r.steps.map(s => s.key), ['minerConf', 'minerConf']);
    assert.match(r.steps[0].cmd, /cp -p ~\/ccminer\/verus\.conf ~\/ccminer\/verus\.conf\.before-/);
    let now = readConf(f.phone('s8-a').conf);
    assert.deepEqual(now, { pools: ['127.0.0.1:8000'], wallet: WALLET, worker: 'my-name', threads: 8 }, 'it keeps its own worker name');
    assert.equal(f.phone('s8-a').restarts, 1);
    assert.equal(f.stats.workers.get('s8-a').farm.status, 'in sync');
    f.stats.workers.get('s8-a').address = WALLET;
    // without a wallet in the settings a phone keeps the one it has, also when something else is corrected
    let other = 'R' + '2'.repeat(33); f.phone('s8-c').conf = conf({ pools: [{ url: 'stratum+tcp://203.0.113.9:3956' }], user: other + '.whatever' });
    await f.farm.checkOne('s8-c');
    assert.equal(item(f, 's8-c', 'minerConf').have, 'pool 203.0.113.9:3956', 'the wallet itself is not reported');
    await f.farm.apply('s8-c', false, 'test');
    assert.deepEqual(readConf(f.phone('s8-c').conf), { pools: ['127.0.0.1:8000'], wallet: other, worker: 'whatever', threads: 8 });
    // the one with the taken name gets the name the profile gives it
    await f.farm.apply('s8-b', false, 'test');
    assert.equal(readConf(f.phone('s8-b').conf).worker, 's8-xxxs8b'.replace('xxxs8b', f.stats.workers.get('s8-b').inv.serial.slice(-6)));
}));

test('the shell of the two verus.conf steps', () => use(fleet({ 's8-a': ready({ conf: conf({ pools: [{ url: 'stratum+tcp://203.0.113.9:3956' }] }) }) }), async f => {
    f.phone('s8-a').startSshd(); await new Promise(r => setTimeout(r, 30));
    let steps = (await f.farm.apply('s8-a', true, 'test')).steps.map(s => s.cmd);
    let d = tmp(), home = path.join(d, 'home'), bin = path.join(d, 'bin');
    fs.mkdirSync(path.join(home, 'ccminer'), { recursive: true }); fs.mkdirSync(bin);
    let sh = (cmd) => cp.spawnSync('bash', ['-c', cmd], { env: { HOME: home, PATH: bin + ':' + process.env.PATH }, timeout: 20000 });
    let stub = (n, body) => fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    fs.writeFileSync(home + '/ccminer/verus.conf', 'old');
    let r = sh(steps[0]);
    assert.equal(r.status, 0, r.stderr.toString());
    let files = fs.readdirSync(home + '/ccminer').sort();
    assert.equal(files.length, 2); assert.match(files[1], /^verus\.conf\.before-\d{8}-\d{6}$/);
    assert.equal(fs.readFileSync(home + '/ccminer/' + files[1], 'utf8'), 'old');
    assert.deepEqual(readConf(fs.readFileSync(home + '/ccminer/verus.conf', 'utf8')).pools, ['127.0.0.1:8000']);
    // the miner: $d/up exists while it runs. The pattern must be the watchdog's own
    stub('sleep', 'n=$(cat ' + d + '/n 2>/dev/null || echo 0); n=$((n+1)); echo $n > ' + d + '/n; [ -f ' + d + '/dog ] && [ $n -ge 5 ] && touch ' + d + '/up; exit 0');
    stub('pgrep', '[ "$2" = "^' + home + '/ccminer/ccminer-verus( |$)" ] || exit 9; [ -f ' + d + '/up ]');
    stub('pkill', 'echo kill >> ' + d + '/log; rm -f ' + d + '/up');
    stub('screen', 'case "$1" in -dmS) echo start >> ' + d + '/log; [ -f ' + d + '/broken ] || touch ' + d + '/up;; esac');
    let run = (...on) => { for (let x of ['up', 'dog', 'broken', 'n', 'log']) fs.rmSync(path.join(d, x), { force: true }); on.forEach(x => fs.writeFileSync(path.join(d, x), '')); let r = sh(steps[1]); let log = ''; try { log = fs.readFileSync(d + '/log', 'utf8').trim().replace(/\n/g, ','); } catch (e) {} return [r.status, log, r.stdout.toString().trim()]; };
    assert.deepEqual(run('up', 'dog'), [0, 'kill', 'restarted by the watchdog']);
    assert.deepEqual(run('up'), [0, 'kill,start', 'started'], 'no watchdog there');
    assert.deepEqual(run('up', 'broken').slice(0, 2), [1, 'kill,start']);
    assert.equal(run()[0], 1, 'nothing of ours was running');
    fs.rmSync(d, { recursive: true, force: true });
}));

test('a boot script that is replaced later is found and moved away', () => use(fleet({ 's8-a': ready({ conf: conf(pools('stratum+tcp://127.0.0.1:8000')) }) }), async f => {
    f.phone('s8-a').startSshd(); await new Promise(r => setTimeout(r, 30));
    let { evaluate } = require('../lib/farm.js'), p = f.farm.profileFor('s8-a').profile;
    let has = (files, prof) => evaluate({ boot_dir: '1', boot_files: files, boot_script: '1', 'pkg_com.termux': '1', 'pkg_com.termux.boot': '1', uid: '0' }, Object.assign({}, p, prof), 's', {}, {}).items.find(i => i.key === 'bootRetire');
    assert.equal(has('verusproxy-setup start-kluster.sh other'), undefined, 'Kluster has its own check');
    assert.match(has('verusproxy-setup start-sshd').have, /start-sshd/);
    assert.match(has('verusproxy-setup other', { retireBootScripts: ['other'] }).have, /other/);
}));

// ---- the check scripts themselves ----
test('the check reads verus.conf, the hold file, the script version and a running job', () => {
    let d = tmp(), home = path.join(d, 'home'), bin = path.join(d, 'bin'), vp = home + '/.verusproxy';
    for (let x of [vp, home + '/.termux/boot', home + '/ccminer', bin]) fs.mkdirSync(x, { recursive: true });
    let stub = (n, body) => fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    let read = () => { let r = cp.spawnSync('sh', { input: 'BS=' + home + '/.termux/boot/verusproxy-setup; MB=; MC=' + home + '/ccminer/verus.conf\n' + CHECK_SCRIPT3.replaceAll('/data/data/com.termux/files', d), env: { PATH: bin + ':' + process.env.PATH } }); return require('../lib/adb.js').parseKv(r.stdout.toString()); };
    stub('ps', 'echo "bash /x/verus-runs/scripts/job.sh"');
    let kv = read();
    for (let k of ['hold', 'miner_paused', 'job_run', 'boot_v', 'miner_cfg']) assert.equal(kv[k], undefined, k);
    assert.equal(kv.miner_conf, '0');
    let text = minerConf({ poolHost: '192.168.1.12', wallet: WALLET, worker: 'a\\b', threads: 8 });
    fs.writeFileSync(home + '/ccminer/verus.conf', text);
    fs.writeFileSync(vp + '/hold', 'UNTIL=1790000000\n'); fs.writeFileSync(vp + '/miner.paused', '');
    fs.writeFileSync(home + '/.termux/boot/verusproxy-setup', boot.generate(config().farm.defaults, 'abcd1234', {}));
    kv = read();
    assert.equal(kv.hold, '1790000000'); assert.equal(kv.miner_paused, '1'); assert.equal(kv.job_run, '1'); assert.equal(kv.boot_v, String(boot.BOOT_VERSION));
    assert.deepEqual(JSON.parse(kv.miner_cfg), JSON.parse(text), 'also with backslashes in it');
    assert.equal(Number(kv.miner_cfg_len), text.length);
    stub('ps', 'echo "grep [v]erus-runs"');
    assert.equal(read().job_run, undefined, 'the file alone (left by a reboot) is no job');
    fs.rmSync(d, { recursive: true, force: true });
    // short enough to be piped to the phone in one command
    assert.ok(Buffer.from('NAME=verusproxy-setup\n' + CHECK_SCRIPT).toString('base64').length <= 2500);
    assert.ok(Buffer.from(CHECK_SCRIPT2).toString('base64').length <= 2500);
});

// ---- history ----
test('the history says what drifted when, and survives a restart, a new file and a rename', () => {
    let d = tmp(), log = new FarmLog(d);
    let farm = (o) => ({ status: 'drifted', complete: true, items: Object.entries(o).map(([key, ok]) => ({ key, label: 'L ' + key, ok, have: 'x' })) });
    let ev = (n) => log.info(n).events.map(e => e.e + ' ' + (e.items || []).map(i => i.key).join('+'));
    log.checked('p1', farm({ a: true, b: false, c: false }));
    log.checked('p1', farm({ a: true, b: false, c: null }));
    assert.deepEqual(ev('p1'), ['drift b+c'], 'the same again, or not able to tell, is no news');
    let since = log.info('p1').open.b;
    log.checked('p1', { status: 'error', items: [] });
    log.checked('p1', farm({ a: false, b: false, c: true }));
    assert.deepEqual(ev('p1'), ['drift a', 'ok c', 'drift b+c']);
    assert.deepEqual(Object.keys(log.info('p1').open).sort(), ['a', 'b']); assert.equal(log.info('p1').open.b, since);
    log.checked('p1', farm({ b: false }));
    assert.deepEqual(Object.keys(log.info('p1').open), ['b'], 'a check that is switched off is forgotten');
    log.applied('p1', 'eek', { steps: [{ key: 'b', what: 'Fix b', ok: false, result: { code: 1, err: 'no way' } }, { key: 'c', what: 'not run' }] });
    let a = log.info('p1').events[0];
    assert.deepEqual([a.e, a.by, a.ok, a.steps], ['apply', 'eek', false, [{ key: 'b', what: 'Fix b', ok: false, err: 'no way' }]]);
    fs.appendFileSync(path.join(d, 'farm-log.jsonl'), '{"t":1,"n":"p1","e":"dr');       // the power went
    log = new FarmLog(d);
    assert.equal(log.info('p1').open.b, since); assert.equal(log.info('p1').events.length, 4);
    log.add('p2', { e: 'renamed', from: 'p1' });
    log = new FarmLog(d, { maxBytes: 100 });
    assert.equal(log.info('p2').open.b, since); assert.equal(log.info('p1').events.length, 0); assert.equal(log.info('p2').events.length, 5);
    for (let i = 0; i < 8; i++) log.checked('p3', farm({ x: i % 2 === 1 }));
    assert.ok(fs.existsSync(path.join(d, 'farm-log.jsonl.1')));
    assert.equal(new FarmLog(d).info('p2').open.b, since, 'still known when its lines are in no file any more');
    fs.rmSync(d, { recursive: true, force: true });
});
