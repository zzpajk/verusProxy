// Testing and the setup history over the dashboard's own API, with the real server and simulated phones.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs');
const { sleep } = require('./helpers.js');
console.log = () => {};
test('Testing over the API: start, end, a tag, what is left out, and the history', async () => {
    let s = require('./find-server.js').serve(40000 + process.pid % 9000), t = [];
    try {
    for (let i = 1; i <= 3; i++) { let p = await s.phone(i, { unpacked: true, openssh: true }); p.startSshd(); t.push(p); }
    let until = async fn => { for (let i = 0; i < 400; i++) { let r = await fn(); if (r) return r; await sleep(10); } assert.fail(fn.toString()); };
    await until(async () => (await s.api('stats')).workers);
    await s.api('devices/add', { devices: t.map((p, i) => ({ name: 'p' + (i + 1), ip: p.ip })), tag: 'Bench' });
    let row = async n => (await s.api('stats')).workers.find(w => w.name === n);
    await until(async () => { let w = await row('p3'); return w && w.inv && w.conn && w.conn.adb === 'device'; });
    assert.equal((await row('p1')).testing, null);
    assert.match((await s.api('farm/testing/start', { workers: ['p1'] })).error, /give an end/);
    assert.equal((await s.api('farm/testing/start', { workers: ['p1'], minutes: 60, reason: 'x' })).phones, 1);
    let w = await row('p1');
    assert.equal(w.testing.kind, 'phone'); assert.equal(w.testing.by, 'test'); assert.equal(w.testing.reason, 'x');
    await until(() => t[0].hold);
    // several phones: the one in Testing is left out; by itself it can be used
    let run = await s.api('ssh/run', { workers: ['p1', 'p2'], command: 'uptime' });
    assert.deepEqual([run.ok, run.leftOut], [true, ['p1']]);
    assert.deepEqual((await s.api('ssh/run?id=' + run.id)).targets.map(x => x.name), ['p2']);
    assert.deepEqual((await s.api('ssh/run', { workers: ['p1'], command: 'uptime' })).leftOut, []);
    let ap = await s.api('farm/apply', { worker: 'p1', dryRun: false });
    assert.deepEqual([ap.ok, ap.held], [false, true]);
    // the whole tag
    assert.equal((await s.api('farm/testing/tag', { tag: 'Bench', on: true })).phones, 3);
    let st = await s.api('stats');
    assert.deepEqual(st.workers.map(w => w.testing && w.testing.kind).sort(), ['phone', 'tag', 'tag']); assert.equal(st.tags.find(x => x.name === 'Bench').testing.by, 'test');
    assert.match((await s.api('ssh/run', { workers: ['p1', 'p2'], command: 'uptime' })).error, /All of these are in Testing/);
    assert.equal((await s.api('farm/testing/end', { workers: ['p1'] })).still[0].tag, 'Bench');
    assert.equal((await s.api('farm/testing/tag', { tag: 'Bench', on: false })).ok, true);
    await until(() => t.every(p => p.hold === undefined));
    assert.equal((await row('p1')).testing, null);
    assert.equal((await s.api('farm/testing/end', { workers: ['p1'] })).ok, false);
    // kept in stats.json
    await s.api('farm/testing/start', { workers: ['p2'], minutes: 60, reason: 'kept' });
    await until(() => { try { return JSON.parse(fs.readFileSync(s.cfg.dashboard.dataDir + '/stats.json', 'utf8')).workers.find(w => w.name === 'p2').hold.reason === 'kept'; } catch (e) { return false; } });
    let h = await until(async () => { let r = await s.api('farm/history?worker=p1'); return r.events.some(e => e.e === 'drift') && r; });
    assert.deepEqual(h.events.filter(e => /test/.test(e.e)).map(e => e.e), ['tested', 'testing']); assert.ok(h.open.cpuset);
    // renamed: Testing and history go along
    await s.api('devices/rename', { from: 'p2', to: 'q2' });
    assert.equal((await row('q2')).testing.reason, 'kept');
    assert.ok((await s.api('farm/history?worker=q2')).events.some(e => e.e === 'testing'));
    } finally { s.close(); fs.rmSync(s.cfg.dashboard.dataDir, { recursive: true, force: true }); }
});
test.after(() => setTimeout(() => process.exit(process.exitCode || 0), 100));
