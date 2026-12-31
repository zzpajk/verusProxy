// Automatic repairs over the dashboard's own API, with the real server and simulated phones.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs');
const { sleep } = require('./helpers.js');
console.log = () => {};
test('Repairs over the API: off at first, switched on, one step asked for, kept in the files', async () => {
    let s = require('./find-server.js').serve(50000 + (process.pid * 7) % 9000), t = [];
    try {
        let done = ['bootScript', 'batteryOptimisation', 'batterySpoof', 'cronWatchdog', 'magiskGrant', 'foreground', 'statusLed', 'lockScreen', 'wakeLock', 'keys', 'minerProgram', 'minerConf', 'ccminer'];
        for (let i = 1; i <= 3; i++) { let p = await s.phone(i, { unpacked: true, openssh: true, done: new Set(done) }); p.startSshd(); t.push(p); }
        let until = async fn => { for (let i = 0; i < 400; i++) { let r = await fn(); if (r) return r; await sleep(10); } assert.fail(fn.toString()); };
        await until(async () => (await s.api('stats')).workers);
        await s.api('devices/add', { devices: t.map((p, i) => ({ name: 'p' + (i + 1), ip: p.ip })) });
        let row = async n => (await s.api('stats')).workers.find(w => w.name === n);
        await until(async () => { let ws = (await s.api('stats')).workers; return ws.length === 3 && ws.every(w => w.inv && w.conn && w.conn.adb === 'device'); });
        await s.api('farm/check', { workers: ['p1', 'p2', 'p3'] });
        assert.deepEqual((await s.api('stats')).repairs, { mode: 'off', paused: false, running: 0, needs: 0 });
        let i = await s.api('farm/repairs');
        assert.equal(i.mode, 'off'); assert.equal(i.phones, 3); assert.deepEqual(i.waiting.map(g => [g.key, g.phones.length]), [['cpuset', 3]]);
        // one step on one phone, without switching anything on
        let r = await s.api('farm/repairs/request', { workers: ['p1', 'nobody'], key: 'cpuset' });
        assert.deepEqual([r.ok, r.phones], [true, 1]);
        await until(async () => (await row('p1')).farm.status === 'in sync');
        await until(async () => (await s.api('farm/repairs')).answers.length);
        assert.ok(!t[1].done.has('cpuset'));
        assert.equal((await s.api('farm/repairs/request', { workers: ['nobody'], key: 'cpuset' })).ok, false);
        // the switch
        assert.equal((await s.api('farm/repairs/mode', { mode: 'all' })).ok, false);
        assert.equal((await s.api('farm/repairs/mode', { mode: 'watch' })).ok, true);
        assert.equal((await s.api('stats')).repairs.mode, 'watch');
        i = await s.api('farm/repairs'); assert.equal(i.by, 'test'); assert.deepEqual(i.leftOut, { offline: 0, testing: 0, setting: 0, new: 0 });
        assert.equal((await s.api('farm/repairs/resume', {})).error, 'not paused');
        assert.equal((await s.api('farm/repairs/mode', { mode: 'off' })).ok, true);
        assert.equal(JSON.parse(fs.readFileSync(s.cfg.dashboard.dataDir + '/repairs.json', 'utf8')).mode, 'off');
        await until(() => { try { return JSON.parse(fs.readFileSync(s.cfg.dashboard.dataDir + '/stats.json', 'utf8')).workers.every(w => w.trusted); } catch (e) { return false; } });
        assert.equal((await s.api('farm/repairs/nothing', {})).ok, false);
    } finally { s.close(); fs.rmSync(s.cfg.dashboard.dataDir, { recursive: true, force: true }); }
});
test.after(() => setTimeout(() => process.exit(process.exitCode || 0), 100));
