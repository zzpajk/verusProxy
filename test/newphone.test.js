// What the first real new phone showed: openssh is not there yet, and neither is adb_keys.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path'), cp = require('child_process');
const { fleet, tmp } = require('./helpers.js');
const keys = require('../lib/farm_keys.js');
const log = []; console.log = (...a) => log.push(a.join(' '));

test('one Apply on a new phone: packages first, then everything over SSH in the same run', async () => {
    let f = fleet({ 's8-a': { unpacked: true, sshdMs: 0 } });
    try {
        let plan = await f.farm.apply('s8-a', true, 'test'), order = plan.steps.map(s => s.key);
        assert.equal(plan.ok, true, plan.error);
        assert.equal(order.includes('sshd'), false, 'no sshd step that can only fail');
        assert.equal(order[0], 'termuxPackages');
        assert.equal(order.filter(k => k === 'termuxPackages').length, 1);
        let r = await f.farm.apply('s8-a', false, 'test');
        assert.deepEqual(r.steps.filter(s => !s.ok).map(s => s.what + ': ' + s.result.err), []);
        for (let k of ['bootScript', 'cronWatchdog', 'minerProgram', 'minerConf', 'ccminer', 'keys']) assert.ok(order.includes(k), k);
    } finally { f.close(); }
});

test('openssh is there but sshd is not running: only started, as before', async () => {
    let f = fleet({ 's8-a': { unpacked: true, openssh: true } });
    try { assert.deepEqual((await f.farm.apply('s8-a', true, 'test')).steps.map(s => s.key).filter(k => k === 'sshd' || k === 'termuxPackages'), ['sshd']); } finally { f.close(); }
});

test('packages that fail: the steps over SSH are skipped, and the log says why', async () => {
    let f = fleet({ 's8-a': { unpacked: true, broken: /full-upgrade/ } });
    try {
        let r = await f.farm.apply('s8-a', false, 'test');
        assert.ok(r.steps.filter(s => s.skipped).length > 3);
        assert.ok(log.some(l => /Install openssh.*FAILED broken on purpose/.test(l)), log.join('\n'));
        assert.ok(log.some(l => /steps over SSH skipped: sshd did not start \(broken on purpose\)/.test(l)));
    } finally { f.close(); }
});

// the real check script on a stand-in for the phone's folders
test('no adb_keys file means "missing", a folder that may not be read means "unreadable"', () => {
    let d = tmp(), run = () => {
        let out = cp.execFileSync('sh', ['-c', keys.KEYS_CHECK.replaceAll('/data/misc/adb', d + '/adb').replaceAll('/data/data', d + '/none')]).toString();
        return Object.fromEntries(out.trim().split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    };
    let want = { adbFps: [keys.fp('AAAAkey')], sshHash: 'x', adb: ['AAAAkey a@b'], ssh: [] };
    assert.equal(keys.evaluateKeys(run(), want).ok, null, 'no folder to look into');
    fs.mkdirSync(path.join(d, 'adb'));
    let r = keys.evaluateKeys(run(), want);
    assert.equal(r.ok, false); assert.match(r.have, /1 ADB key missing/);
    fs.writeFileSync(path.join(d, 'adb', 'adb_keys'), 'AAAAkey a@b\n');
    assert.doesNotMatch(keys.evaluateKeys(run(), want).have, /missing/);
});
