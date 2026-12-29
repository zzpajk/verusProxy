// "Add phones": the page's own sorting and name checks, and the way from a scan to a finished set-up.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path');
const { sleep } = require('./helpers.js');
console.log = () => {};
const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const part = /\/\/ \[find-logic[^\n]*\n([\s\S]*?)\/\/ \[\/find-logic\]/.exec(page)[1];
const { findState, findGroups, findNameProblems } = new Function(part + '; return { findState, findGroups, findNameProblems };')();
const ips = l => l.map(f => f.ip);

test('new, moved, already added and in need of a look', () => {
    let g = findGroups([
        { ip: '1', state: 'device', model: 'SM-G950F', knownAs: 'a' },
        { ip: '2', state: 'unauthorized', knownAs: null },
        { ip: '3', state: 'device', model: 'SM-G950F', knownAs: null },
        { ip: '4', state: 'device', model: 'SM-G950F', knownAs: 'b', pending: true, oldIp: '9' },
        { ip: '5', state: 'unauthorized', knownAs: 'c' },
        { ip: '6', state: 'device', model: 'SM-G950F', knownAs: 'removed since' },
        { ip: '7', state: 'offline', knownAs: null },
        { ip: '8', state: 'device', model: 'SM-G950F', knownAs: 'd', moved: true }
    ], ['a', 'b', 'c', 'd']);
    assert.deepEqual(ips(g.fresh), ['3', '6', '2', '7'], 'ready ones first');
    assert.deepEqual([ips(g.moved), ips(g.attention), ips(g.added)], [['4'], ['5'], ['1', '8']]);
    assert.deepEqual(findGroups(undefined, []), { fresh: [], moved: [], attention: [], added: [] }, 'no scan yet');
});

test('states: only ready phones are ticked by themselves', () => {
    let s = f => { let r = findState(f); return [r.key, r.can, r.on]; };
    assert.deepEqual(s({ state: 'device', model: 'SM-G950F' }), ['ready', true, true]);
    assert.deepEqual(s({ state: 'device' }), ['silent', true, false]);
    assert.deepEqual(s({ state: 'unauthorized' }), ['allow', true, false]);
    assert.deepEqual(s({ state: 'unreachable' }), ['gone', false, false]);
    assert.deepEqual(s({ state: 'offline' }), ['other', false, false]);
    assert.deepEqual(s({ state: 'device', model: 'Shield', kind: 'tv' }), ['other', false, false]);
});

test('names: twice, taken, empty, letters', () => {
    let have = [{ name: 's8-1', ip: '10.0.0.1' }, { name: 'no-address', ip: null }];
    let p = findNameProblems([{ ip: 'a', name: 'x' }, { ip: 'b', name: 'x' }, { ip: 'c', name: 's8-1' }, { ip: 'd', name: '' }, { ip: 'e', name: 'a b' }, { ip: 'f', name: 'no-address' }, { ip: 'g', name: 's8-2' }], have);
    assert.deepEqual([...p.keys()].sort(), ['a', 'b', 'c', 'd', 'e']);
    assert.match(p.get('a'), /Same name/); assert.match(p.get('c'), /already has this name/);
    assert.equal(findNameProblems([{ ip: '10.0.0.1', name: 's8-1' }], have).size, 0, 'its own address');
});

test('scan, add with a tag, set up, move', async () => {
    let s = require('./find-server.js').serve(30000 + process.pid % 9000);
    let { api, stats } = s, by = (r, ip) => r.found.find(f => f.ip === '127.0.1.' + ip);
    try {
        await sleep(100);
        for (let i = 1; i <= 50; i++) await s.phone(i);
        await s.phone(60, { state: 'unauthorized' });
        let going = api('registry/scan', { keepAddresses: true }), seen = [];
        for (let i = 0; i < 20; i++) { await sleep(10); let p = (await api('registry')).scanning; if (p) seen.push(p); }
        let r = await going;
        assert.ok(seen.length > 3 && seen.every(p => p.total > 0 && p.done <= p.total), 'progress: ' + JSON.stringify(seen));
        assert.equal((await api('registry')).scanning, null);
        assert.deepEqual((await api('registry')).setupTags, ['own settings']);
        let g = findGroups(r.found, []);
        assert.equal(g.fresh.length, 51);
        assert.equal(new Set(g.fresh.map(f => f.suggestedName)).size, 51, 'all names differ');
        assert.equal(g.fresh[50].state, 'unauthorized');

        // add two and set them up: nothing on the phones changes before the plan is confirmed
        let two = g.fresh.slice(0, 2).map(f => ({ ip: f.ip, name: f.suggestedName }));
        let a = await api('registry/add-found', { devices: two, tag: 'batch 1' });
        assert.deepEqual([a.added, a.tag, a.tagError], [2, 'batch 1', null]);
        assert.equal((await api('farm/batch/plan', { tag: 'batch 1' })).ok, true);
        let until = async st => { for (let i = 0; i < 600; i++) { let j = (await api('farm/batch')).job; if (st.includes(j.state)) return j; await sleep(25); } throw new Error('never ' + st); };
        let job = await until(['planned']);
        assert.deepEqual(job.phones.map(p => [p.name, p.state]), two.map(d => [d.name, 'planned']).sort());
        assert.equal((await api('farm/batch/start', { id: job.id })).ok, true);
        job = await until(['done']);
        assert.equal(job.counts.ready, 2, JSON.stringify(job.phones));

        // a tag that can't be used: the phone is added, and the page hears why it has no tag
        a = await api('registry/add-found', { devices: [{ ip: '127.0.1.3', name: 'third' }], tag: '<>' });
        assert.equal(a.added, 1); assert.match(a.tagError, /tag/);

        // the third one gets a new address
        let w = stats.workers.get('third'); for (let i = 0; i < 100 && !w.inv; i++) await sleep(20);
        let old = { id: { serial: w.inv.serial, aid: w.inv.androidId } };
        w.ip = '127.0.1.99'; w.manualIp = '127.0.1.99';
        assert.equal(old.id.serial, by(r, 3).serial);
        r = await api('registry/scan', { keepAddresses: true });
        assert.deepEqual([by(r, 3).pending, by(r, 3).oldIp, by(r, 3).knownAs, w.ip], [true, '127.0.1.99', 'third', '127.0.1.99'], 'only said');
        assert.deepEqual(ips(findGroups(r.found, [...stats.workers.keys()]).moved), ['127.0.1.3']);
        assert.equal((await api('registry/update-address', { ips: ['127.0.1.4'] })).ok, false, 'not a moved one');
        assert.equal((await api('registry/update-address', { ips: ['127.0.1.3'] })).updated, 1);
        assert.deepEqual([w.ip, w.manualIp], ['127.0.1.3', '127.0.1.3']);
        // other callers: the scan itself updates, as before
        w.ip = '127.0.1.99';
        r = await api('registry/scan', {});
        assert.deepEqual([w.ip, by(r, 3).moved, by(r, 3).pending], ['127.0.1.3', true, false]);

        // added by address: no longer new in the list
        assert.equal((await api('devices/add', { devices: [{ ip: '127.0.1.5', name: 'typed' }] })).ok, true);
        assert.equal((await api('registry')).lastScan.found.find(f => f.ip === '127.0.1.5').knownAs, 'typed');
    } finally { s.close(); }
});
test.after(() => setTimeout(() => process.exit(process.exitCode || 0), 100));
