// Phones that come back: new address, another worker name, someone else at the old address. One phone stays one device.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path');
const { Registry } = require('../lib/registry.js');
console.log = () => {};
let registry, start = Registry.prototype.cableChanged;
Registry.prototype.cableChanged = function () { registry = this; return start.call(this); };
const DAY = 24 * 3600 * 1000;
const s = require('./find-server.js').serve(31000 + process.pid % 9000), { api, stats, phone, off } = s;
const ip = n => '127.0.1.' + n, names = () => [...stats.workers.keys()].sort(), get = n => stats.workers.get(n);

// miners that are logged in now: [worker name, address]
const mine = (...list) => stats.onWorkerMessage({ type: 'vp-stats', pid: 1, pools: [], conns: list.map(([worker, at], i) => ({ id: i, worker, ip: ip(at), since: 1000 + i })), shares: list.map(([worker, at]) => ({ worker, ip: ip(at), acc: 1, work: 10, last: Date.now() })) });
// a device last seen 30 days ago at an address; who: the phone, when its identity was read
const old = (name, at, who, more) => Object.assign(stats.worker(name), { manual: true, ip: ip(at), manualIp: ip(at), lastSeen: Date.now() - 30 * DAY, firstSeen: Date.now() - 60 * DAY, accepted: 100 }, who && { androidId: who.aid, inv: { serial: who.serial, androidId: who.aid, model: 'SM-G950F' } }, more);
const clear = () => { registry.adb.cfg.autoScanMin = 0; mine(); stats.workers.clear(); registry.lastScan = null; registry.autoScanAt = 0; };
let p, q;
test.before(async () => { await new Promise(r => setTimeout(r, 100)); p = await phone(2, { at: 20 }); });

test('new address and another worker name: merged into the old device', async () => {
    clear();
    old('s9tx', 9, p, { notes: 'shelf 2', label: 'my S9' });
    await api('tags/add', { workers: ['s9tx'], tag: 'x' });
    await api('tags/add', { workers: ['unconfigured'], tag: 'y' });
    mine(['unconfigured', 20]);
    assert.deepEqual(names(), ['s9tx', 'unconfigured'], 'not known yet');
    await registry.cycle();
    assert.deepEqual(names(), ['s9tx']);
    let w = get('s9tx');
    assert.deepEqual([w.ip, w.notes, w.label, w.accepted, w.logins], [ip(20), 'shelf 2', 'my S9', 101, ['unconfigured']]);
    mine(['unconfigured', 20]);
    assert.deepEqual([names(), w.accepted], [['s9tx'], 102], 'and its shares go there from now on');
    let row = (await api('stats')).workers[0];
    assert.deepEqual([row.name, row.status === 'offline', row.baseName, row.dupOf, row.tags.sort()], ['s9tx', false, 'unconfigured', null, ['x', 'y']]);
});

test('added by address first: no second and no third device', async () => {
    clear();
    old('s9tx', 9, p);
    let r = await api('devices/add', { devices: [{ ip: ip(20), name: '' }] });
    assert.deepEqual(r.results, [{ name: 's9tx', ip: ip(20), ok: true, known: true }]);
    await registry.cycle();
    mine(['unconfigured', 20]);
    await registry.cycle();
    assert.deepEqual(names(), ['s9tx']);
});

test('three devices from before this was fixed become one, under the name of the farm profile', async () => {
    clear();
    let own = 's8-' + p.serial.slice(-6);
    old('s9tx', 9, p); old(ip(20), 20, p); old(own, 20, p, { firstSeen: Date.now() });
    mine(['unconfigured', 20]);
    await registry.cycle(); await registry.cycle();
    assert.deepEqual(names(), [own]);
    assert.equal(get(own).accepted, 301);
});

test('wiped since: the serial number decides', async () => {
    clear();
    old('s9tx', 9, { serial: p.serial, aid: '00000000deadbeef' });
    mine(['unconfigured', 20]);
    await registry.cycle();
    assert.deepEqual(names(), ['s9tx']);
    assert.equal(get('s9tx').androidId, p.aid);
});

test('another phone at the old address does not become the old device', async () => {
    clear();
    q = await phone(3, { at: 9 });
    old('s9tx', 9, p);
    get('s9tx').lastSeen = Date.now();
    await registry.cycle();
    assert.deepEqual([names(), get('s9tx').ip, get('s9tx').inv.serial], [['s9tx'], null, p.serial]);
    await api('registry/scan', {});
    assert.equal(get('s9tx').ip, ip(20), 'found at its new address');
});

test('two phones whose miners use the same name stay two devices', async () => {
    clear();
    old('s9tx', 30, p); old('s20tx', 31, q);
    mine(['unconfigured', 20]);
    await registry.cycle();
    mine(['unconfigured', 20], ['unconfigured', 9]);
    await registry.cycle(); await registry.cycle();
    mine(['unconfigured', 20], ['unconfigured', 9]);
    assert.deepEqual(names(), ['s20tx', 's9tx']);
    assert.deepEqual([get('s9tx').ip, get('s20tx').ip], [ip(20), ip(9)]);
    // and one after the other, under a name that is a device itself
    clear();
    old('shared', 20, p); old('s20tx', 31, q);
    mine(['shared', 9]);
    await registry.cycle(); mine(['shared', 9]);
    assert.deepEqual(names(), ['s20tx', 'shared']);
    assert.deepEqual([get('shared').inv.serial, get('s20tx').ip], [p.serial, ip(9)]);
    // the other phone is not in the list: it gets its own device
    clear();
    old('shared', 20, p);
    mine(['shared', 9]);
    await registry.cycle(); mine(['shared', 9]);
    assert.deepEqual(names(), ['s8-' + q.serial.slice(-6), 'shared']);
});

test('two phones with one serial number are not merged', async () => {
    clear();
    let real = q.serial; q.serial = p.serial;
    old('a', 20, null, { lastSeen: Date.now() }); old('b', 9, null, { lastSeen: Date.now() });
    await registry.cycle(); await registry.cycle(); await registry.cycle();
    assert.deepEqual(names(), ['a', 'b']);
    q.serial = real;
});

test('looked for by itself when it does not answer, and only then', async () => {
    clear();
    registry.adb.cfg.autoScanMin = 60;
    old('s9tx', 9, p); old('s20tx', 9, q);
    await registry.lookForMissing();
    assert.equal(get('s9tx').ip, ip(20));
    assert.equal(names().length, 2, 'phones that are not in the list are not added');
    let t = registry.lastScan.t;
    await registry.lookForMissing();
    assert.equal(registry.lastScan.t, t, 'not again within the hour');
});

test('by hand, for a device whose serial number was never read', async () => {
    clear();
    old('kluster-7', 77, null); old('s9tx', 20, p); old('s20tx', 9, q);
    assert.match((await api('devices/merge', { from: 's9tx', to: 's20tx' })).error, /two phones/);
    assert.equal((await api('devices/merge', { from: 'kluster-7', to: 's9tx' })).ok, true);
    assert.deepEqual([names(), get('s9tx').accepted, get('s9tx').inv.serial], [['s20tx', 's9tx'], 200, p.serial]);
});

test('not merged while it is being set up', async () => {
    clear();
    let may = registry.mayMerge;
    old('s9tx', 9, p); mine(['unconfigured', 20]);
    registry.mayMerge = () => false;
    await registry.cycle();
    assert.equal(names().length, 2);
    registry.mayMerge = may;
    await registry.cycle();
    assert.deepEqual(names(), ['s9tx']);
});
test.after(() => { s.close(); setTimeout(() => process.exit(process.exitCode || 0), 100); });
