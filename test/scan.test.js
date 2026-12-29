// The network scan with stubbed sockets: nothing is sent anywhere.
const test = require('node:test'), assert = require('node:assert'), net = require('net'), { EventEmitter } = require('events');
const { Registry } = require('../lib/registry.js');
const { Adb } = require('../lib/adb.js');
const { config } = require('./helpers.js');
const lines = [];
console.log = (...a) => lines.push(a.join(' '));

// behaviour per address: { after: ms until it answers, kind: 'open' | an error code }, or none = silent.
// wakes: ms after the first try from which on it answers at once (a phone with sleeping WiFi)
function network(t, hosts) {
    let tries = {}, first = {}, now = 0, most = 0;
    t.mock.method(net, 'createConnection', ({ host }) => {
        let s = new EventEmitter(), h = hosts[host], timers = [];
        tries[host] = (tries[host] || 0) + 1;
        first[host] = first[host] || Date.now();
        most = Math.max(most, ++now);
        let at = (ms, fn) => timers.push(setTimeout(fn, ms));
        s.setTimeout = ms => at(ms, () => s.emit('timeout'));
        let gone = false;
        s.destroy = () => { if (!gone) { gone = true; now--; } timers.forEach(clearTimeout); };
        if (h) {
            let ms = h.wakes !== undefined ? Math.max(first[host] + h.wakes - Date.now(), 1) : h.after || 1;
            if (h.wakes === undefined || Date.now() > first[host] || tries[host] === 1) at(ms, () => h.kind && h.kind !== 'open' ? s.emit('error', Object.assign(new Error(h.kind), { code: h.kind })) : s.emit('connect'));
        }
        return s;
    });
    return { tries, most: () => most };
}
function registry(adb) {
    let cfg = config();
    Object.assign(cfg.adb, { enabled: true, bin: '/bin/false', scan: ['10.9.9.0/24'], scanTimeoutSec: 0.5 }, adb);
    cfg.dashboard.auth = 'x:y';
    let r = new Registry(cfg, { workers: new Map(), save() {} });
    r.adb.connect = async ip => ({ ok: true, state: 'device', serial: ip + ':5555' });
    r.readIds = async s => ({ serial: 'ce0117' + s.split(':')[0].split('.').pop().padStart(8, 'f'), model: 'SM-G950F' });
    return r;
}

test('fast, slow, sleeping, refused and silent addresses', async t => {
    let n = network(t, {
        '10.9.9.10': { after: 2 }, '10.9.9.11': { after: 350 }, '10.9.9.12': { wakes: 900 },
        '10.9.9.20': { kind: 'ECONNREFUSED' }, '10.9.9.21': { kind: 'EHOSTUNREACH', after: 20 }
    });
    let s = await registry().scan();
    assert.deepEqual(s.found.map(f => f.ip), ['10.9.9.10', '10.9.9.11', '10.9.9.12']);
    assert.equal(n.tries['10.9.9.10'], 1);
    assert.equal(n.tries['10.9.9.11'], 1, 'slow, but within the time');
    assert.equal(n.tries['10.9.9.12'], 2, 'asleep the first time');
    assert.equal(n.tries['10.9.9.20'], 1, 'refused: not again');
    assert.equal(n.tries['10.9.9.21'], 2, 'no such host yet: again');
    assert.equal(n.tries['10.9.9.99'], 2, 'silent: again, once');
    assert.equal(n.most() <= 64, true);
    let log = lines.filter(l => l.startsWith('registry: scan'));
    assert.equal(log.length, 1);
    assert.match(log[0], /10\.9\.9\.0\/24: 4 of 254 addresses answered, 3 with ADB open \(3 new\), [\d.]+ s$/);
});

test('retries are a setting', async t => {
    let n = network(t, { '10.9.9.12': { wakes: 900 } });
    let s = await registry({ scanRetries: 0 }).scan();
    assert.equal(s.found.length, 0);
    assert.equal(n.tries['10.9.9.99'], 1);
});

test('two clicks at once are one scan', async t => {
    let n = network(t, {}), r = registry({ scanRetries: 0 });
    let [a, b] = await Promise.all([r.scan(), r.scan()]);
    assert.equal(a, b);
    assert.equal(n.tries['10.9.9.99'], 1);
    assert.equal(r.scanning, null);
});

test('settings: defaults and limits', () => {
    let c = a => new Adb({ adb: a }).cfg;
    assert.deepEqual([c({}).scanTimeoutSec, c({}).scanRetries], [3, 1]);
    assert.deepEqual([c({ scanTimeoutSec: 99, scanRetries: 99 }).scanTimeoutSec, c({ scanRetries: 99 }).scanRetries, c({ scanRetries: 0 }).scanRetries], [15, 5, 0]);
});

test('an empty /24 with the shipped settings takes about half a minute at most', async t => {
    network(t, {});
    let r = registry({ scanTimeoutSec: 3 }), t0 = Date.now();
    await r.scan();
    let s = (Date.now() - t0) / 1000;
    process.stdout.write('# empty /24: ' + s.toFixed(1) + ' s\n');
    assert.ok(s > 20 && s < 30, s + ' s');
});
