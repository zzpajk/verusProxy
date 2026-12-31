// Testing: phones that are left alone, on the proxy and by the watchdog on the phone.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path'), cp = require('child_process');
const { fleet, tmp, sleep, config } = require('./helpers.js');
const { Tags } = require('../lib/tags.js');
const { MinerManager } = require('../lib/miner_manager.js');
const boot = require('../lib/farm_boot.js');
console.log = () => {};
const use = async (f, fn) => { try { return await fn(f); } finally { f.close(); } };
const HOUR = 3600e3;
const phones = (...names) => Object.fromEntries(names.map(n => [n, { unpacked: true, openssh: true }]));
const up = async (f) => { f.list.forEach(p => p.startSshd()); await sleep(30); };
const settled = async (fn) => { for (let i = 0; i < 200 && !fn(); i++) await sleep(5); assert.ok(fn(), fn.toString()); };
const w = (f, n) => f.stats.workers.get(n);
// real tags instead of the test's list, in a folder of their own
function realTags(f) { let c = config(); c.dashboard.dataDir = tmp(); let t = new Tags(c); f.farm.tags = f.farm.holds.tags = f.batch.tags = t; t.dir = c.dashboard.dataDir; t.again = () => new Tags(c); return t; }

test('a phone in Testing gets no repairs until its time is over', () => use(fleet(phones('s8-a', 's8-b')), async f => {
    await up(f);
    let { holds, log } = f.farm, a = f.phone('s8-a');
    await f.farm.checkOne('s8-a');
    let drift = w(f, 's8-a').farm.drift.length;
    assert.ok(drift > 0);
    for (let bad of [{}, { minutes: 0 }, { minutes: 1e9 }, { minutes: 'x' }]) assert.equal(holds.start(['s8-a'], bad, 'eek').ok, false, 'an end is needed');
    assert.equal(holds.start(['nobody'], { minutes: 5 }, 'eek').ok, false);
    let r = holds.start(['s8-a', 'nobody'], { minutes: 60, reason: '  <b>new kernel\n' }, 'eek');
    assert.equal(r.ok, true); assert.equal(r.phones, 1);
    await settled(() => a.hold && holds.row('s8-a').phone !== 'waiting');
    assert.ok(Math.abs(a.hold * 1000 - Date.now() - HOUR) < 3000, 'the phone has the end time');
    let row = holds.row('s8-a');
    assert.deepEqual([row.kind, row.by, row.reason, row.phone], ['phone', 'eek', 'b new kernel', 'none'], 'no boot script there yet');
    // nothing may touch it, a plan is still shown
    a.log = [];
    assert.match((await f.farm.apply('s8-a', false, 'x')).error, /in Testing: b new kernel/);
    let plan = await f.farm.apply('s8-a', true, 'x');
    assert.match(plan.held, /in Testing/); assert.ok(plan.steps.length);
    await f.run();
    assert.equal(f.result('s8-a').state, 'skipped'); assert.match(f.result('s8-a').result, /in Testing/); assert.equal(f.result('s8-b').state, 'ready');
    assert.deepEqual(a.log, [], 'not one command that changes something');
    assert.ok(w(f, 's8-a').farm.items.some(i => i.ok === false), 'but it is still checked');
    // a longer test is the same test
    let since = row.since;
    holds.start(['s8-a'], { minutes: 120, reason: 'longer' }, 'eek');
    assert.equal(holds.row('s8-a').since, since);
    // over: the phone hears it, is checked, and can be set up
    w(f, 's8-a').hold.until = Date.now() - 1;
    await holds.cycle();
    await settled(() => a.hold === undefined);
    assert.equal(holds.row('s8-a'), null); assert.equal(w(f, 's8-a').hold, undefined);
    assert.deepEqual(log.info('s8-a').events.filter(e => /test/.test(e.e)).map(e => e.e), ['tested', 'testing']);
    assert.equal((await f.farm.apply('s8-a', false, 'x')).held, undefined);
}));

test('a tag in Testing: also phones that get it later, until it is switched off', () => use(fleet(phones('s8-a', 's8-b')), async f => {
    await up(f);
    let t = realTags(f), { holds } = f.farm;
    t.change(['s8-a'], 'Bench', true);
    assert.equal(holds.setTag('nope', true, {}, 'eek').ok, false);
    assert.deepEqual(holds.setTag('Bench', true, { reason: 'plan B' }, 'eek'), { ok: true, tag: 'Bench', testing: true, phones: 1 });
    await settled(() => f.phone('s8-a').hold === 0);
    assert.equal(holds.why('s8-b'), null);
    t.change(['s8-b'], 'Bench', true);
    await holds.cycle();
    assert.equal(f.phone('s8-b').hold, 0); assert.match(holds.why('s8-b'), /in Testing \(tag "Bench"\): plan B/);
    // ending it for one phone says why it goes on
    holds.start(['s8-a'], { minutes: 5 }, 'eek');
    assert.equal(f.farm.holds.row('s8-a').kind, 'phone'); assert.equal(holds.wanted('s8-a'), 0, 'the phone is not told an end');
    assert.deepEqual(holds.end(['s8-a'], 'eek'), { ok: true, phones: 1, still: [{ name: 's8-a', kind: 'tag', tag: 'Bench' }] });
    assert.equal(holds.row('s8-a').kind, 'tag');
    // kept over a restart, renamed and merged with the tag, gone with it
    assert.equal(t.again().testing.Bench.reason, 'plan B');
    t.create('Other'); t.rename('Bench', 'Other');
    assert.ok(holds.why('s8-a'), 'merging tags never ends a test'); assert.equal(t.list().find(x => x.name === 'Other').testing.by, 'eek');
    holds.setTag('Other', false, {}, 'eek');
    await settled(() => f.phone('s8-a').hold === undefined && f.phone('s8-b').hold === undefined);
    assert.equal(holds.why('s8-a'), null);
    holds.setTag('Other', true, {}, 'eek'); t.remove('Other');
    assert.equal(holds.why('s8-a'), null); assert.equal(JSON.stringify(t.testing), '{}');
    t.change(['s8-a'], 'constructor', true); assert.equal(holds.why('s8-a'), null);
    fs.rmSync(t.dir, { recursive: true, force: true });
}));

test('"testing": true in the farm settings, and a benchmark job by itself', () => use(fleet(phones('s8-a', 's8-b'), null, null, { devices: { 's8-a': { testing: true } } }), async f => {
    await up(f);
    let { holds } = f.farm, b = f.phone('s8-b');
    await holds.cycle();
    assert.equal(f.phone('s8-a').hold, 0); assert.equal(holds.row('s8-a').kind, 'setting');
    // the job starts after the last check: Apply looks again before it does anything
    await f.farm.checkOne('s8-b');
    b.job = 1; b.log = [];
    let r = await f.farm.apply('s8-b', false, 'x');
    assert.equal(r.held, true); assert.match(r.error, /benchmark job/); assert.deepEqual(b.log, []);
    assert.equal(holds.row('s8-b').kind, 'job'); assert.equal(b.hold, undefined, 'its watchdog knows by itself');
    await f.plan();
    assert.match(f.result('s8-b').result, /benchmark job/);
    // over: seen by the next look, not blocked by the old one
    b.job = 0;
    assert.equal((await f.farm.apply('s8-b', false, 'x')).held, undefined);
}));

test('a phone that does not answer is told later, and what the check finds on it counts', () => use(fleet(phones('s8-a')), async f => {
    let { holds } = f.farm, a = f.phone('s8-a');
    a.up = false;                                             // no ADB, and sshd is not running
    holds.start(['s8-a'], { minutes: 60 }, 'eek');
    await settled(() => holds.tries.get('s8-a'));
    assert.equal(holds.row('s8-a').phone, 'waiting');
    await holds.cycle(); assert.equal(holds.tries.get('s8-a').n, 1, 'not again at once');
    a.up = true; holds.tries.get('s8-a').next = 0;
    await holds.cycle();
    assert.ok(a.hold, 'over ADB root when SSH does not answer'); assert.equal(holds.row('s8-a').phone, 'told');
    // Termux was reinstalled, so the file is gone: written again after the next check
    delete a.hold; await f.farm.checkOne('s8-a');
    assert.equal(holds.row('s8-a').phone, 'waiting');
    await holds.cycle(); assert.ok(a.hold);
    // a boot script from before Testing existed goes on as always
    a.done.add('bootScript'); a.bootV = 11; await f.farm.checkOne('s8-a');
    assert.equal(holds.row('s8-a').phone, 'old');
    a.bootV = 12; await f.farm.checkOne('s8-a');
    assert.equal(holds.row('s8-a').phone, 'told');
    // a file nobody asked for goes away
    holds.end(['s8-a'], 'eek'); await settled(() => a.hold === undefined);
    a.hold = 0; await f.farm.checkOne('s8-a'); await holds.cycle();
    assert.equal(a.hold, undefined);
}));

test('Testing in the middle of a setup stops it after the running step', () => use(fleet(phones('s8-a')), async f => {
    await up(f);
    let seen = 0;
    let r = await f.farm.apply('s8-a', false, 'x', { onStep: () => { if (++seen === 2) f.farm.holds.start(['s8-a'], { minutes: 5 }, 'eek'); } });
    assert.equal(r.stopped, true); assert.equal(r.steps.filter(s => s.result).length, 2);
}));

test('miner updates leave phones in Testing out, unless one is picked by itself', () => use(fleet(phones('s8-a', 's8-b')), async f => {
    await up(f);
    let c = config(); c.dashboard.dataDir = tmp();
    let asked = [], mm = new MinerManager(c, f.stats, { cfg: { port: 8022, ports: [{ port: 8022 }], parallel: 4 }, disabledReason: () => null, sshRaw: async (n) => { asked.push(n); return { code: 0, out: 'result=ok', err: '' }; } });
    mm.held = n => f.farm.holds.whyNow(n); mm.checkOne = async () => ({ ok: true });
    f.farm.holds.start(['s8-a'], { minutes: 5 }, 'eek');
    let run = async (o) => { asked = []; let id = mm.start(Object.assign({ action: 'rollback', by: 'x' }, o)).id, targets = () => mm.jobs.find(j => j.id === id).targets; await settled(() => targets().every(t => mm.done(t))); return targets().map(t => t.state + ' ' + asked.includes(t.name)); };
    assert.deepEqual(await run({ workers: ['s8-a', 's8-b'], evenTesting: true }), ['skipped false', 'failed true']);
    assert.deepEqual(await run({ workers: ['s8-a'] }), ['skipped false']);
    assert.deepEqual(await run({ workers: ['s8-a'], evenTesting: true }), ['failed true']);
    f.phone('s8-b').job = 1; w(f, 's8-b').farm.ts -= 5 * 60e3;
    assert.deepEqual(await run({ workers: ['s8-b'] }), ['skipped false'], 'a benchmark job, found by a fresh look');
    fs.rmSync(c.dashboard.dataDir, { recursive: true, force: true });
}));

// ---- the watchdog, on a stand-in for the phone: state in files, one minute = 50 ms ----
class Dog {
    constructor(mode, files) {
        let d = this.d = tmp(), bin = path.join(d, 'bin'), home = path.join(d, 'home');
        fs.mkdirSync(bin); fs.mkdirSync(home + '/.verusproxy', { recursive: true }); fs.mkdirSync(home + '/ccminer');
        fs.writeFileSync(home + '/ccminer/ccminer-verus', '', { mode: 0o755 });
        for (let [n, t] of Object.entries(files || {})) this.set(n, t);
        let stub = (n, body) => fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
        let say = (t) => 'echo "' + t + '" >> ' + d + '/log';
        stub('su', say('su $2') + '; case "$2" in *mCurrentFocus*) echo woke;; esac');
        stub('pgrep', 'case "$2" in *verus-runs*) [ -f ' + d + '/job ];; *ccminer*) [ -f ' + d + '/miner ];; sshd) exit 1;; *) exit 1;; esac');
        stub('pkill', say('stop miner') + '; rm -f ' + d + '/miner');
        stub('screen', 'case "$1" in -dmS) ' + say('start miner') + '; touch ' + d + '/miner;; esac');
        stub('sshd', say('sshd')); stub('termux-wake-lock', say('wake lock'));
        stub('sleep', 'exec ' + cp.execSync('command -v sleep', { shell: '/bin/sh' }).toString().trim() + ' 0.05');
        let f = path.join(d, 'boot.sh');
        let c = Object.assign({}, config().farm.defaults, { agent: false, runner: false });
        fs.writeFileSync(f, boot.generate(c, 'abcd1234', {}).replaceAll('/data/data/com.termux/files', d).replace(/^CPUSET=.*/m, "CPUSET='0-7'").replaceAll('/dev/cpuset/foreground/cpus', d + '/cpus'));
        this.set('cpus', '0-3');
        this.p = cp.spawn('sh', [f, mode], { env: { PATH: bin + ':' + process.env.PATH, HOME: home }, stdio: 'ignore', detached: true });
    }
    file(n) { return path.join(this.d, n === 'hold' || n === 'miner.paused' ? 'home/.verusproxy/' + n : n); }
    set(n, t) { fs.writeFileSync(this.file(n), t || ''); }
    rm(n) { fs.rmSync(this.file(n), { force: true }); }
    has(n) { return fs.existsSync(this.file(n)); }
    read(n) { try { return fs.readFileSync(path.join(this.d, n), 'utf8'); } catch (e) { return ''; } }
    did() { let t = this.read('log'); fs.writeFileSync(this.d + '/log', ''); return { front: /mCurrentFocus/.test(t), cpus: /cpuset|\/cpus/.test(t), start: /start miner/.test(t), stop: /stop miner/.test(t), sshd: /^sshd$/m.test(t), lock: /wake lock/.test(t), adb: /start adbd/.test(t), screen: /screen_off_timeout/.test(t) }; }
    async after(n) { await sleep(60 * n); return this.did(); }
    async logged(re) { for (let i = 0; i < 300 && !re.test(this.read('home/.verusproxy/boot.log')); i++) await sleep(10); assert.match(this.read('home/.verusproxy/boot.log'), re); }
    stop() { try { process.kill(-this.p.pid); } catch (e) {} fs.rmSync(this.d, { recursive: true, force: true }); }
}
const dog = async (mode, files, fn) => { let d = new Dog(mode, files); try { await fn(d); } finally { d.stop(); await sleep(20); } };

test('watchdog: without a test it looks after the miner, the cores and the app in front', () => dog('run', {}, async d => {
    await d.logged(/ccminer started/);
    let x = await d.after(8);
    assert.deepEqual(x, { front: true, cpus: true, start: true, stop: false, sshd: true, lock: true, adb: true, screen: true });
}));

test('watchdog: in Testing it leaves them alone, also after a reboot, and goes on when the file is gone', () => dog('run', { hold: 'UNTIL=0\n' }, async d => {
    await d.logged(/testing: the miner/);
    assert.deepEqual(await d.after(10), { front: false, cpus: false, start: false, stop: false, sshd: true, lock: true, adb: true, screen: false }, 'ADB, SSH and the wake lock are kept');
    d.rm('hold');
    await d.logged(/testing is over/);
    await d.logged(/ccminer started/);
    let x = await d.after(4);
    assert.ok(x.front && x.cpus && x.start);
    // and into a test while it runs
    d.set('hold', 'UNTIL=0\n'); await d.after(4); d.rm('miner');
    assert.deepEqual(Object.values(await d.after(8)).some(Boolean), false);
}));

test('watchdog: the end time works without the proxy, and not before', () => dog('loop-run', { hold: 'UNTIL=' + Math.floor(Date.now() / 1000 + 3600) }, async d => {
    await d.logged(/testing: the miner/);
    assert.equal((await d.after(6)).start, false);
    d.set('hold', 'UNTIL=' + Math.floor(Date.now() / 1000 - 1));
    await d.logged(/testing is over/);
    assert.equal(d.has('hold'), false);
    await d.logged(/ccminer started/);
    for (let t of ['', 'UNTIL=\n', 'UNTIL=soon\n']) { d.set('hold', t); await d.after(4); assert.equal(d.has('hold'), true, JSON.stringify(t) + ' has no end'); d.rm('hold'); await d.after(3); }
}));

test('watchdog: a benchmark job in Testing still gets the CPU, and the miner comes back after it', () => dog('loop-run', { hold: 'UNTIL=0\n', miner: '' }, async d => {
    await d.logged(/testing: the miner/);
    d.did(); d.set('job');
    await d.logged(/stopped the miner for the benchmark job/);
    assert.equal(d.has('miner.paused'), true);
    d.rm('job');
    await d.logged(/benchmark job finished/);
    let x = await d.after(5);
    assert.equal(x.stop, true); assert.equal(x.start, true); assert.equal(d.has('miner.paused'), false); assert.equal(x.front, false);
    // a miner the tester stopped is not started by a job that ends
    d.rm('miner'); d.set('job'); await d.after(5); d.rm('job');
    assert.equal((await d.after(8)).start, false);
}));

test('watchdog: a job cut off by a reboot is not taken for a running one', () => dog('loop-run', { 'miner.paused': 'stopped\n' }, async d => {
    await d.logged(/ccminer started/);
    assert.equal(d.has('miner.paused'), false);
}));

// ---- files that root makes in Termux's home ----
// root is a stand-in here: "id" says 0, and chown and chcon only write down what they were asked
function asRoot(fn) {
    let d = tmp(), bin = path.join(d, 'bin'), home = path.join(d, 'home');
    fs.mkdirSync(bin); fs.mkdirSync(home);
    let stub = (n, body) => fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    stub('id', 'echo 0'); stub('chown', 'echo "chown $*" >> ' + d + '/log'); stub('chcon', 'echo "chcon $*" >> ' + d + '/log');
    stub('ls', 'echo "u:object_r:app_data_file:s0:c154,c256 $2"');
    let env = { PATH: bin + ':' + process.env.PATH, HOME: home }, me = fs.statSync(home);
    return Promise.resolve(fn({ d, home, env, stub, owner: me.uid + ':' + me.gid, log: () => { try { return fs.readFileSync(d + '/log', 'utf8').trim().split('\n'); } catch (e) { return []; } } }))
        .finally(() => fs.rmSync(d, { recursive: true, force: true }));
}

test('the LED loop hands the log it makes over to Termux', () => asRoot(async x => {
    fs.writeFileSync(x.d + '/boot.sh', boot.generate(config().farm.defaults, 'abcd1234', {}).replaceAll('/data/data/com.termux/files', x.d));
    let p = cp.spawn('sh', [x.d + '/boot.sh', 'led-run'], { env: x.env, stdio: 'ignore', detached: true }), log = x.home + '/.verusproxy/boot.log';
    try {
        await settled(() => x.log().length >= 4);
        assert.deepEqual(x.log().slice(0, 2), ['chown ' + x.owner + ' ' + x.home + '/.verusproxy ' + log, 'chcon u:object_r:app_data_file:s0:c154,c256 ' + x.home + '/.verusproxy ' + log]);
        assert.match(fs.readFileSync(log, 'utf8'), /led: off/);
    } finally { try { process.kill(-p.pid); } catch (e) {} }
}));

test('a hold file and repaired files written by root get the owner and label of the home folder', () => asRoot(async x => {
    let run = (cmd) => cp.spawnSync('sh', ['-c', cmd.replaceAll('/data/data/com.termux/files', x.d)], { env: x.env }), cmds = [];
    await use(fleet(phones('s8-a')), async f => {
        await up(f, true);
        f.farm.ssh = null;                              // only ADB root is left
        let shell = f.farm.registry.adb.shell;
        f.farm.registry.adb.shell = (s, cmd, o) => { if (/hold_ok/.test(cmd)) cmds.push(cmd); return shell.call(f.farm.registry.adb, s, cmd, o); };
        f.farm.holds.start(['s8-a'], { minutes: 5 }, 'x');
        await settled(() => cmds.length);
    });
    fs.mkdirSync(x.home + '/.verusproxy');
    let r = run(cmds[0]);
    assert.match(r.stdout.toString(), /hold_ok/, r.stderr.toString());
    assert.match(fs.readFileSync(x.home + '/.verusproxy/hold', 'utf8'), /^UNTIL=\d+$/m);
    assert.deepEqual(x.log().map(l => l.split(' ')[0]), ['chown', 'chcon']);
    // Apply's step for files of another user; a phone without labels is fine too
    fs.writeFileSync(x.d + '/log', ''); x.stub('ls', 'echo "? $2"');
    fs.mkdirSync(x.home + '/.ssh'); fs.writeFileSync(x.home + '/.ssh/id_ecdsa', '', { mode: 0o644 });
    let { planFixes } = require('../lib/farm.js');
    let step = planFixes({ root: true, termuxUid: 10154, items: [{ key: 'homeOwner', ok: false, have: 'owned by another user: .ssh/id_ecdsa' }] }, config().farm.defaults, 's', {}).steps.find(s => s.key === 'homeOwner');
    r = run(step.cmd);
    assert.match(r.stdout.toString(), /owned/, r.stderr.toString());
    assert.deepEqual(x.log(), ['chown ' + x.owner + ' .ssh/id_ecdsa']);
    assert.equal(fs.statSync(x.home + '/.ssh/id_ecdsa').mode & 0o777, 0o600);
}));
