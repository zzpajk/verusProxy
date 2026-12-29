const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), net = require('net'), http = require('http'), path = require('path');
const { config, tmp, sleep } = require('./helpers.js');
const { suggestName, samePhone, nameProblem } = require('../lib/device_names.js');
console.log = () => {};
const none = () => false;

test('suggested names', () => {
    let s8 = { model: 'SM-G950F', serial: 'ce0117a1b2c3361b02', androidId: '0123456789abcdef', ip: '192.168.1.50' };
    assert.equal(suggestName(s8, [], none), 's8-361b02');
    assert.equal(suggestName(Object.assign({}, s8, { model: 'SM G950F' }), [], none), 's8-361b02', 'as adb devices writes it');
    assert.equal(suggestName(Object.assign({}, s8, { marketName: 'Galaxy S8' }), [], none), 's8-361b02');
    assert.equal(suggestName(s8, [{ name: 'x', serial: 'ce0999ffffff361b02' }], none), 's8-c3361b02', 'longer when the end is the same');
    assert.equal(suggestName(Object.assign({}, s8, { serial: null }), [], none), 's8-89abcdef', 'Android ID without a serial number');
    assert.equal(suggestName(Object.assign({}, s8, { serial: '0123456789ABCDEF' }), [], none), 's8-89abcdef', 'a made-up serial number');
    assert.equal(suggestName({ model: 'M2101K7BNY', marketName: 'Redmi Note 10S', serial: 'abc123def456' }, [], none), 'Redmi-Note-10S');
    assert.equal(suggestName({ model: 'M2101K7BNY', marketName: 'Redmi Note 10S', serial: 'abc123def456' }, [], n => n === 'Redmi-Note-10S'), 'redminote1-def456');
    assert.equal(suggestName({ model: 'SM-G991B', serial: 'r5cr1234567' }, [], none), 'smg991b-234567');
    assert.equal(suggestName({ ip: '192.168.1.7' }, [], none), 'phone-7');
    assert.equal(suggestName(s8, [], none, '{model}'), 's8-361b02', 'a pattern without the serial number is not unique');
});

test('same phone or not', () => {
    assert.equal(samePhone({ serial: 'abc12345' }, { serial: 'ABC12345' }), true);
    assert.equal(samePhone({ serial: 'abc12345', androidId: '0123456789abcdef' }, { serial: 'abc12345', androidId: 'fedcba9876543210' }), true, 'wiped');
    assert.equal(samePhone({ serial: 'abc12345' }, { serial: 'abc12346' }), false);
    assert.equal(samePhone({ serial: 'abc12345' }, { androidId: '0123456789abcdef' }), null);
});

test('a USB phone with a taken name', () => {
    let stats = { workers: new Map([['s8-1', { ip: '192.168.1.5', inv: { serial: 'abc12345' } }]]), reachable: () => false };
    assert.equal(nameProblem(stats, 's8-1', null, { serial: 'abc12345' }), null);
    assert.match(nameProblem(stats, 's8-1', null, { serial: 'zzz99999' }), /another phone/);
});

// the whole way through the dashboard's own API: scan, add, add again. "Network" = 127.0.0.0/24
test('scan and add', async () => {
    let dir = tmp(), cfg = config(), adbPort = 41000 + process.pid % 9000, port = adbPort + 9001, servers = [];
    process.env.FAKE_ADB = dir;
    let phones = list => fs.writeFileSync(path.join(dir, 'phones.txt'), list.map(l => l.join(' ')).join('\n') + '\n');
    let listen = ip => new Promise(r => { let s = net.createServer(c => { c.on('error', () => {}); c.end(); }).listen(adbPort, ip, r); servers.push(s); });
    Object.assign(cfg.dashboard, { dataDir: dir, host: '127.0.0.1', port, auth: 'test:test', ccminerApi: false });
    Object.assign(cfg.adb, { enabled: true, bin: path.join(__dirname, 'fake-adb.sh'), port: adbPort, scan: ['127.0.0.0/24'] });
    cfg.ssh.port = adbPort + 1;
    let { FleetStats } = require('../lib/stats_master.js');
    let stats = new FleetStats(cfg);
    require('../lib/dashboard_server.js').start(cfg, stats, null);
    await sleep(200);
    let api = (p, body, headers) => new Promise((res, rej) => {
        let q = http.request({ host: '127.0.0.1', port, path: '/api/' + p, method: body ? 'POST' : 'GET', headers: Object.assign({ Authorization: 'Basic ' + Buffer.from('test:test').toString('base64'), 'X-VP-Control': '1' }, headers) }, r => { let t = ''; r.on('data', d => { t += d; }); r.on('end', () => res(Object.assign({ http: r.statusCode }, JSON.parse(t)))); });
        q.on('error', rej); q.end(body ? JSON.stringify(body) : undefined);
    });
    try {
        for (let i of [11, 12, 13, 14, 15]) await listen('127.0.0.' + i);
        phones([['127.0.0.11', 'ce01170000361b02', '1111111111111111', 'SM-G950F'], ['127.0.0.12', 'ce01180000361b02', '2222222222222222', 'SM-G950F'], ['127.0.0.13', 'ce01170000a4790d', '3333333333333333', 'SM-G950F']]);
        let s = await api('registry/scan', {}), by = ip => s.found.find(f => f.ip === ip);
        assert.equal(s.found.length, 5);
        assert.equal(new Set(s.found.map(f => f.suggestedName)).size, 5, 'all different: ' + s.found.map(f => f.suggestedName));
        assert.equal(by('127.0.0.13').suggestedName, 's8-a4790d');

        // the same name twice in one request: only the first gets it
        let r = await api('registry/add-found', { devices: [{ ip: '127.0.0.11', name: 'same' }, { ip: '127.0.0.12', name: 'same' }, { ip: '127.0.0.13', name: 's8-a4790d' }], tag: 'new' });
        assert.deepEqual(r.results.map(x => x.ok), [true, false, true]);
        assert.match(r.results[1].error, /pick another name/);
        assert.equal(stats.workers.get('same').ip, '127.0.0.11');
        let st = await api('stats');
        assert.deepEqual(st.workers.filter(w => w.tags.includes('new')).map(w => w.name).sort(), ['s8-a4790d', 'same']);

        // a later request, and an address typed by hand: refused too
        r = await api('registry/add-found', { devices: [{ ip: '127.0.0.12', name: 's8-a4790d' }] });
        assert.equal(r.ok, false);
        r = await api('devices/add', { devices: [{ ip: '127.0.0.12', name: 's8-a4790d' }] });
        assert.match(r.results[0].error, /another phone/);
        r = await api('devices/add', { devices: [{ ip: '127.0.0.21', name: 'x' }, { ip: '127.0.0.22', name: 'x' }] });
        assert.deepEqual(r.results.map(x => x.ok), [true, false]);
        assert.equal(stats.workers.get('s8-a4790d').ip, '127.0.0.13');

        // a phone without ADB at a new address: its name can move on once the old address is silent
        stats.reachable = () => true;
        assert.equal((await api('devices/add', { devices: [{ ip: '127.0.0.23', name: 'x' }] })).ok, false);
        stats.reachable = () => false;
        assert.equal((await api('devices/add', { devices: [{ ip: '127.0.0.23', name: 'x' }] })).ok, true);
        assert.equal(stats.workers.get('x').ip, '127.0.0.23');

        // the phone moved, and a new one has its old address
        phones([['127.0.0.14', 'ce01170000a4790d', '3333333333333333', 'SM-G950F'], ['127.0.0.13', 'ce0117000055aa55', '4444444444444444', 'SM-G950F']]);
        // typed by hand: the phone itself says who it is
        assert.equal((await api('devices/add', { devices: [{ ip: '127.0.0.14', name: 's8-a4790d' }] })).ok, true);
        assert.equal(stats.workers.get('s8-a4790d').ip, '127.0.0.14');
        stats.workers.get('s8-a4790d').ip = '127.0.0.13';       // and once more, found by a scan
        s = await api('registry/scan', {});
        assert.equal(by('127.0.0.14').knownAs, 's8-a4790d');
        assert.equal(stats.workers.get('s8-a4790d').ip, '127.0.0.14');
        assert.equal(by('127.0.0.13').knownAs, null);
        assert.equal(by('127.0.0.13').suggestedName, 's8-55aa55');
        // wiped since: new Android ID, same serial number
        stats.workers.get('s8-a4790d').inv = { serial: 'ce01170000a4790d' };
        phones([['127.0.0.15', 'ce01170000a4790d', '9999999999999999', 'SM-G950F']]);
        s = await api('registry/scan', {});
        assert.equal(by('127.0.0.15').knownAs, 's8-a4790d');

        // the batch API: same page only, and a login
        assert.equal((await api('farm/batch/plan', { tag: 'nope' })).ok, false);
        assert.equal((await api('farm/batch/plan', { tag: 'new' }, { 'X-VP-Control': '0' })).http, 403);
        assert.equal((await api('farm/batch/plan', { tag: 'new' }, { Authorization: '' })).http, 401);
        assert.equal((await api('farm/batch')).job, null);
    } finally { servers.forEach(x => x.close()); }
});
// the dashboard server has no stop: end the process when the tests are over
test.after(() => setTimeout(() => process.exit(process.exitCode || 0), 100));
