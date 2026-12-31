// Automatic repairs: what it does by itself, what it leaves to a person, and the brakes.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path');
const { fleet, sleep } = require('./helpers.js');
const { Fixer } = require('../lib/farm_fixer.js');
const lines = []; console.log = (...a) => lines.push(a.join(' '));
const MIN = 60000, HOUR = 60 * MIN;
const SET_UP = ['bootScript', 'batteryOptimisation', 'cpuset', 'batterySpoof', 'ccminer', 'cronWatchdog', 'magiskGrant', 'foreground', 'statusLed', 'lockScreen', 'wakeLock', 'keys', 'minerProgram', 'minerConf'];
const NOW = { settle: 0, up: 0, again: [0, 0], ask: HOUR, late: 5, recheck: 5 };
// phones that are set up, with the fixer in this mode. o: options per phone
async function farm(n, mode, fn, o, times, profile, more) {
    let phones = {};
    for (let i = 1; i <= n; i++) phones['s8-' + i] = Object.assign({ unpacked: true, openssh: true, done: new Set(SET_UP) }, (o || {})['s8-' + i]);
    let f = fleet(phones, profile, null, more);
    try {
        f.list.forEach(p => p.startSshd()); await sleep(30);
        f.fixer = f.farm.fixer = new Fixer(f.farm, f.registry, f.stats, Object.assign({}, NOW, times));
        f.w = name => f.stats.workers.get(name);
        f.check = async () => { for (let p of f.list) await f.farm.checkOne(p.name); };
        // this goes wrong on these phones, and the setup check sees it
        f.drift = async (key, ...names) => { for (let x of names) { f.phone(x).done.delete(key); await f.farm.checkOne(x); } };
        // one round of the clock, until everything it started has ended
        f.round = async () => { f.fixer.cycle(); for (let i = 0; i < 1000 && (f.fixer.running.size || f.fixer.queue.length); i++) await sleep(5); };
        f.did = name => f.farm.log.of(name).events.filter(e => e.e !== 'drift' && e.e !== 'ok');
        f.runs = p => f.phone(p).log.length;
        await f.check();
        for (let p of f.list) assert.equal(f.w(p.name).farm.status, 'in sync', p.name + ': ' + JSON.stringify(f.w(p.name).farm.drift));
        if (mode) f.fixer.setMode(mode, 'eek');
        await fn(f);
    } finally { if (f.fixer) f.fixer.state.mode = 'off'; f.close(); }
}

test('off by default: nothing is written down or done', () => farm(4, null, async f => {
    await f.drift('cpuset', 's8-1'); await f.round();
    assert.equal(f.fixer.state.mode, 'off');
    assert.equal(f.w('s8-1').farm.status, 'drifted'); assert.deepEqual(f.did('s8-1'), []);
    assert.deepEqual(f.fixer.info().waiting.map(g => [g.key, g.phones]), [['cpuset', ['s8-1']]], 'but it shows what it could do');
}));

test('"only write down" writes each drift down once and touches nothing', () => farm(4, 'watch', async f => {
    await f.drift('cpuset', 's8-1'); let n = f.runs('s8-1');
    await f.round(); await f.round();
    assert.deepEqual(f.did('s8-1').map(e => [e.e, e.items.map(i => i.key)]), [['would', ['cpuset']]]);
    assert.match(f.did('s8-1')[0].steps[0], /foreground cpuset to 0-7/);
    assert.equal(f.runs('s8-1'), n); assert.equal(f.w('s8-1').farm.status, 'drifted');
    // gone and back: written down again
    f.phone('s8-1').done.add('cpuset'); await f.check(); await f.round(); await f.drift('cpuset', 's8-1'); await f.round();
    assert.equal(f.did('s8-1').length, 2);
    // but what a person asks for is done
    f.fixer.request(['s8-1'], 'cpuset', 'eek'); await f.round();
    assert.equal(f.w('s8-1').farm.status, 'in sync');
}));

test('on: repairs what drifted, only that, and says so in the history', () => farm(6, 'on', async f => {
    await f.drift('cpuset', 's8-1'); await f.drift('ccminer', 's8-2'); await f.drift('cronWatchdog', 's8-3');
    let quiet = f.runs('s8-4');
    await f.round();
    for (let n of ['s8-1', 's8-2', 's8-3']) assert.equal(f.w(n).farm.status, 'in sync', n);
    let e = f.did('s8-1');
    assert.deepEqual([e.length, e[0].e, e[0].auto, e[0].by, e[0].steps.map(s => s.key)], [1, 'apply', true, 'automatic repair', ['cpuset']]);
    assert.equal(f.runs('s8-4'), quiet, 'the others are left alone');
    assert.equal(f.w('s8-1').fix.cpuset.t.length, 1, 'counted, in case it comes back');
    assert.equal(f.fixer.brief().needs, 0);
}));

test('left out: Testing, a benchmark job, autoFix false, new phones, no connection, a phone someone works on', () => farm(9, null, async f => {
    f.farm.farmConfig().farm.devices = { 's8-2': { autoFix: false } };
    await f.drift('cpuset', 's8-1', 's8-2', 's8-3', 's8-4', 's8-5', 's8-6');
    f.w('s8-3').inv = null;         // not known yet when it is switched on
    f.farm.holds.start(['s8-1'], { minutes: 60, reason: 'x' }, 'eek');
    f.w('s8-4').conn.adb.state = 'offline';
    f.phone('s8-5').job = 1; await f.farm.checkOne('s8-5');
    let mine = {}; assert.ok(f.farm.lockPhone('s8-6', f.w('s8-6').ip, mine));
    f.fixer.setMode('on', 'eek'); f.w('s8-3').inv = { model: 'SM-G950F' };
    f.fixer.resume('eek');          // (6 of 9 at once)
    await f.round();
    for (let i = 1; i <= 6; i++) assert.equal(f.w('s8-' + i).farm.status === 'in sync', false, 's8-' + i);
    let i = f.fixer.info();
    assert.deepEqual(i.leftOut, { offline: 1, testing: 2, setting: 1, new: 1 });
    assert.deepEqual(i.needs.map(g => [g.kind, g.phones.map(p => p.name)]), [['new', ['s8-3']]]);
    f.farm.unlockPhone(mine);
    // set up by a person once: from then on it is looked after
    f.farm.farmConfig().farm.devices = {};
    await f.farm.apply('s8-3', false, 'eek'); assert.equal(f.w('s8-3').farm.status, 'in sync');
    await f.drift('cpuset', 's8-3'); await f.round();
    assert.equal(f.w('s8-3').farm.status, 'in sync');
    assert.equal(f.w('s8-6').farm.status, 'in sync', 'free again');
}));

test('waits: until it is wrong for 5 minutes, and until the phone is up for 10', () => farm(4, 'on', async f => {
    let t = Date.now(), w = f.w('s8-1'), due = (at) => f.fixer.due('s8-1', w, at).map(r => r.key);
    await f.drift('cpuset', 's8-1');
    w.live = { ts: t, bootAt: t - HOUR };
    assert.deepEqual(due(t + 1 * MIN), []); assert.deepEqual(due(t + 6 * MIN), ['cpuset']);
    w.live.bootAt = t - 2 * MIN;
    assert.deepEqual(due(t + 6 * MIN), [], 'up for 8 minutes'); assert.deepEqual(due(t + 9 * MIN), ['cpuset']);
    w.live.ts = t - 30 * MIN; assert.deepEqual(due(t + 9 * MIN), [], 'no reading: it may be starting');
    w.live.ts = t; w.farm.ts = t - 24 * HOUR; assert.deepEqual(due(t + 9 * MIN), [], 'an old check says nothing about now');
}, null, { settle: 5 * MIN, up: 10 * MIN }));

test('an item that fails, or comes back, 3 times in a day is left to a person, until they try again', () => farm(6, 'on', async f => {
    f.phone('s8-1').broken = /dev\/cpuset/; await f.drift('cpuset', 's8-1');
    for (let i = 0; i < 5; i++) await f.round();
    assert.deepEqual(f.did('s8-1').map(e => e.e), ['apply', 'apply', 'apply', 'gaveup']);
    assert.deepEqual(f.fixer.needs().map(g => [g.kind, g.key, g.phones[0].name, g.phones[0].what]), [['stopped', 'cpuset', 's8-1', 'tried 3 times: broken on purpose']]);
    assert.equal(f.fixer.brief().needs, 1);
    // the other items of this phone go on
    await f.drift('wakeLock', 's8-1'); await f.round();
    assert.deepEqual(f.w('s8-1').farm.drift.length, 1);
    // "Try again": only this one
    f.phone('s8-1').broken = null;
    assert.equal(f.fixer.request(['s8-1'], 'cpuset', 'eek').phones, 1); await f.round();
    assert.equal(f.w('s8-1').farm.status, 'in sync'); assert.equal(f.did('s8-1').pop().by, 'eek');
    assert.deepEqual([f.fixer.info().answers[0].key, f.fixer.info().answers[0].ok], ['cpuset', true]);
    // repaired fine each time, but it does not last
    for (let i = 0; i < 4; i++) { await f.drift('cpuset', 's8-2'); await f.round(); }
    assert.equal(f.w('s8-2').farm.status, 'drifted'); assert.equal(f.did('s8-2').filter(e => e.e === 'apply').length, 3);
    assert.match(f.fixer.needs()[0].phones[0].what, /it came back every time/);
    // a day later it may again; right for a day: forgotten
    let day = Date.now() + 25 * HOUR; f.phone('s8-2').done.add('cpuset'); await f.check(); f.fixer.tidy('s8-2', f.w('s8-2'), day);
    assert.equal(f.w('s8-2').fix, undefined);
}));

test('longer and longer between tries', () => farm(4, 'on', async f => {
    f.phone('s8-1').broken = /dev\/cpuset/; await f.drift('cpuset', 's8-1'); await f.round();
    let w = f.w('s8-1'), at = m => { w.farm.ts = Date.now() + m * MIN; return f.fixer.due('s8-1', w, Date.now() + m * MIN).length; };
    assert.deepEqual([at(5), at(11)], [0, 1]);
    w.fix.cpuset.t.push(Date.now());
    assert.deepEqual([at(11), at(61)], [0, 1]);
}, null, { again: [10 * MIN, HOUR] }));

test('the same item on more than 1 in 5 phones: it pauses and asks, whoever looks can let it go on', () => farm(20, 'on', async f => {
    await f.drift('cpuset', ...[1, 2, 3, 4].map(i => 's8-' + i)); await f.drift('ccminer', 's8-9');
    await f.round();
    assert.equal(f.fixer.state.paused, null, '4 of 20 is not a crowd'); assert.equal(f.w('s8-4').farm.status, 'in sync');
    await f.drift('cpuset', ...[11, 12, 13, 14, 15].map(i => 's8-' + i)); await f.drift('wakeLock', 's8-10');
    await f.round();
    assert.match(f.fixer.state.paused.why, /5 of 20 phones drift on "Foreground cpuset" at once/);
    assert.equal(f.w('s8-11').farm.status, 'drifted'); assert.equal(f.w('s8-10').farm.status, 'drifted', 'everything waits');
    // it stays paused over a restart of the proxy
    let again = new Fixer(f.farm, f.registry, f.stats, NOW);
    assert.equal(again.state.mode, 'on'); assert.ok(again.state.paused);
    // a person can still have one thing done
    f.fixer.request(['s8-10'], 'wakeLock', 'eek'); await f.round(); assert.equal(f.w('s8-10').farm.status, 'in sync');
    f.fixer.resume('eek'); await f.round(); await f.round();
    for (let i = 11; i <= 15; i++) assert.equal(f.w('s8-' + i).farm.status, 'in sync');
    // the next time it asks again
    assert.deepEqual(f.fixer.state.ack, {});
    await f.drift('cpuset', ...[11, 12, 13, 14, 15].map(i => 's8-' + i)); await f.round();
    assert.ok(f.fixer.state.paused);
    f.fixer.setMode('watch', 'eek'); assert.match(f.fixer.info().wouldPause, /5 of 20/);
}));

test('4 phones at a time, package upgrades 2; farm.fixParallel changes that', () => farm(40, 'on', async f => {
    let slow = f.list.slice(0, 7);
    slow.forEach(p => { p.hang = /dev\/cpuset/; p.hangMs = 80; });
    await f.drift('cpuset', ...slow.map(p => p.name));
    f.fixer.cycle(); assert.equal(f.fixer.running.size, 4); f.fixer.cycle(); assert.equal(f.fixer.running.size, 4);
    f.farm.farmConfig().farm.fixParallel = 6; f.fixer.cycle(); assert.equal(f.fixer.running.size, 6);
    f.fixer.setMode('off', 'eek');
    for (let i = 0; i < 400 && f.fixer.running.size; i++) await sleep(5);
    f.list.slice(10, 14).forEach(p => { p.openssh = false; }); await f.check();
    f.fixer.state.mode = 'on'; slow.forEach(p => { f.w(p.name).trusted = 0; });
    f.fixer.cycle(); assert.deepEqual([...f.fixer.running.values()].map(r => r.heavy), [true, true]);
    await f.round(); await f.round(); await f.round();
    assert.equal(f.w('s8-14').farm.status, 'in sync');
}));

test('miners that stop after a repair: two of them pause everything', () => farm(12, 'on', async f => {
    // the repair of the crontab takes the miner down with it
    for (let n of ['s8-1', 's8-2']) {
        let p = f.phone(n), ssh = p.ssh.bind(p);
        p.ssh = async cmd => { let r = await ssh(cmd); if (/crontab/.test(cmd)) p.done.delete('ccminer'); return r; };
    }
    await f.drift('cronWatchdog', 's8-1'); await sleep(110); f.fixer.cycle(); await sleep(90);
    assert.deepEqual(f.fixer.state.harm.map(h => h.name), ['s8-1']); assert.equal(f.fixer.state.paused, null);
    await f.drift('cronWatchdog', 's8-2'); await sleep(110); f.fixer.cycle(); await sleep(90);
    assert.match(f.fixer.state.paused.why, /The miner stopped on s8-1 and s8-2 after a repair/);
}, null, { again: [HOUR, HOUR], settle: 100 }));     // (seen before the fixer itself starts the miner again)

test('asks first for what it must not do alone, and names what only a person can do', () => farm(6, 'on', async f => {
    // autoboot: installs a Magisk module, changes how the phone starts
    f.farm.farmConfig().farm.devices = { 's8-1': { magiskAutoboot: 'auto' } }; await f.check();
    f.w('s8-1').farm.items.push({ key: 'termuxBoot', label: 'Termux:Boot', ok: false, have: 'missing' });
    let n = f.runs('s8-1'); await f.round();
    assert.equal(f.runs('s8-1'), n);
    let g = f.fixer.needs();
    assert.deepEqual(g.map(x => [x.kind, x.key]), [['ask', 'autoboot'], ['manual', 'termuxBoot']]);
    assert.match(g[0].phones[0].what, /Install magisk-autoboot/); assert.match(g[1].phones[0].what, /Install Termux:Boot/);
}));

test('a phone that is gone when its turn comes costs no try', () => farm(4, 'on', async f => {
    await f.drift('cpuset', 's8-1'); f.phone('s8-1').up = false; await f.round();
    assert.equal(f.w('s8-1').fix, undefined); assert.ok(f.w('s8-1').fixWait >= Date.now() - 1000);
    assert.equal(f.fixer.leftOut('s8-1', f.w('s8-1')), 'offline');
    f.phone('s8-1').up = true; await f.check(); await f.round();
    assert.equal(f.w('s8-1').farm.status, 'in sync');
}));

test('SSH down and given up on: the steps over SSH wait, they do not fail one by one', () => farm(4, 'on', async f => {
    let p = f.phone('s8-1'); p.sshd.close(); p.sshd = null; p.starting = false; p.broken = /openssh is not installed/;
    for (let i = 0; i < 4; i++) { await f.check(); await f.round(); }
    assert.ok(f.w('s8-1').fix.sshd.stopped);
    await f.drift('cronWatchdog', 's8-1'); await f.drift('cpuset', 's8-1'); await f.round();
    assert.equal(f.w('s8-1').fix.cronWatchdog, undefined, 'not tried'); assert.equal(f.phone('s8-1').done.has('cpuset'), true, 'over ADB it goes on');
}));

test('switched off half-way: no further steps', () => farm(4, 'on', async f => {
    let p = f.phone('s8-1'); p.hang = /deviceidle/; p.hangMs = 60;
    p.done.delete('cpuset'); await f.drift('batteryOptimisation', 's8-1');
    f.fixer.cycle(); await sleep(40); f.fixer.setMode('off', 'eek'); await f.round();
    assert.equal(p.done.has('cpuset'), false);
}));

test('a damaged repairs.json means off', () => farm(1, 'on', async f => {
    let file = f.fixer.file;
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).mode, 'on');
    fs.writeFileSync(file, '{ "mode": "on"');
    assert.equal(new Fixer(f.farm, f.registry, f.stats).state.mode, 'off');
    fs.writeFileSync(file, '{ "mode": "everything" }');
    assert.equal(new Fixer(f.farm, f.registry, f.stats).state.mode, 'off');
    assert.deepEqual(f.fixer.setMode('x', 'eek').ok, false);
}));
