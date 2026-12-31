// The parts of the phone's boot script that wake it, keep Termux in front and run the status LED, on a stand-in
// for the phone. The states are the ones read on real S8s on 31 December 2026.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path'), cp = require('child_process');
const { fleet, tmp, sleep, config } = require('./helpers.js');
const { evaluate, CHECK_SCRIPT2, CHECK_SCRIPT3 } = require('../lib/farm.js');
const { parseKv } = require('../lib/adb.js');
const boot = require('../lib/farm_boot.js');
console.log = () => {};
// (Android's own shell is mksh)
const SHELLS = ['sh', 'mksh'].filter(s => cp.spawnSync('sh', ['-c', 'command -v ' + s]).status === 0);
const BODY = fs.readFileSync(path.join(__dirname, '..', 'lib', 'phone', 'farm-boot.sh'), 'utf8');

// s: { nfc, wake, sleeping, keyguard, focus }, one file each. helps: what ends the stuck state
class Screen {
    constructor(s, helps) {
        let d = this.d = tmp(), stub = (n, body) => fs.writeFileSync(path.join(d, n), '#!/bin/sh\ncd ' + d + '\n' + body + '\n', { mode: 0o755 });
        for (let [k, v] of Object.entries(Object.assign({ nfc: 'ON_UNLOCKED', wake: 'Awake', sleeping: 'false', keyguard: 'false', focus: 'com.termux/com.termux.HomeActivity', helps: helps || '' }, s))) fs.writeFileSync(path.join(d, 's_' + k), v);
        let free = 'echo false > s_sleeping; echo false > s_keyguard; echo ON_UNLOCKED > s_nfc';
        stub('dumpsys', 'case "$1" in nfc) echo "mScreenState=$(cat s_nfc)";; power) echo "  mWakefulness=$(cat s_wake)"; echo "Wake Locks: size=0";; ' +
            'window) echo "  mCurrentFocus=Window{1 u0 $(cat s_focus)}"; echo "  mFocusedApp=com.termux/x";; activity) echo "  isSleeping=$(cat s_sleeping)"; echo "  mKeyguardShowing=$(cat s_keyguard)";; esac');
        stub('input', 'echo "key $2" >> log; case "$2" in 224) echo Awake > s_wake; [ "$(cat s_helps)" = wake ] && { ' + free + '; }; [ -f off ] && [ "$(cat s_helps)" = offon ] && { ' + free + '; };; 223) touch off;; esac; exit 0');
        stub('wm', 'echo dismiss >> log; case "$(cat s_helps)" in dismiss) ' + free + ';; esac');
        stub('am', 'echo front >> log; [ $(cat s_sleeping) = false ] && [ $(cat s_keyguard) = false ] && echo com.termux/com.termux.HomeActivity > s_focus; exit 0');
        stub('settings', 'exit 0'); stub('sleep', 'exit 0');
        this.env = { PATH: d + ':' + process.env.PATH };
    }
    run(sh, cmd) { fs.rmSync(this.d + '/log', { force: true }); let r = cp.spawnSync(sh, ['-c', cmd], { env: this.env }); let log = ''; try { log = fs.readFileSync(this.d + '/log', 'utf8').trim().replace(/\n/g, ','); } catch (e) {} return { rc: r.status, out: r.stdout.toString().trim().replace(/\n/g, ','), err: r.stderr.toString().trim(), log }; }
    close() { fs.rmSync(this.d, { recursive: true, force: true }); }
}
const NONE = 'null';
const STUCK = { sleeping: 'true', keyguard: 'true', focus: NONE };       // s8-932503, s8-a4790d, s8-74350c: screen on, NFC says unlocked
const DOZING = { wake: 'Dozing', sleeping: 'true', focus: 'NotificationShade' };   // s8-a0d70d: screen off, NFC says unlocked

test('waking a phone and bringing Termux to the front, from each state seen', () => {
    for (let sh of SHELLS) for (let [what, s, helps, deep, log, front] of [
        ['a good phone is left alone', {}, '', 1, '', true],
        ['another app in front', { focus: 'com.android.settings/x' }, '', 1, 'front', true],
        ['screen off', { nfc: 'OFF_LOCKED', wake: 'Asleep', sleeping: 'true', focus: NONE }, 'wake', 0, 'key 224,front', true],
        ['swipe lock screen', { nfc: 'ON_LOCKED', keyguard: 'true', focus: 'NotificationShade' }, 'dismiss', 0, 'dismiss,front', true],
        ['dozing, although NFC says unlocked', DOZING, 'wake', 0, 'key 224,front', true],
        ['counts as asleep with the screen on', STUCK, 'dismiss', 1, 'dismiss,front', true],
        ['the same, and only the screen off and on helps', STUCK, 'offon', 1, 'dismiss,key 223,key 224,dismiss,front', true],
        ['which it does not do every time', STUCK, 'offon', 0, 'dismiss,front', false],
        ['nothing helps', STUCK, '', 1, 'dismiss,key 223,key 224,dismiss,front', false]]) {
        let p = new Screen(s, helps);
        try {
            let r = p.run(sh, 'DEEP=' + deep + '\n' + boot.FRONT);
            assert.deepEqual([r.log, r.err], [log, ''], sh + ': ' + what);
            assert.equal(/com\.termux/.test(fs.readFileSync(p.d + '/s_focus', 'utf8')), front, sh + ': ' + what);
        } finally { p.close(); }
    }
    assert.ok(!boot.FRONT.includes("'"));
});

test('Apply: the same, and it says when it did not work; the setup check says why', () => {
    let f = fleet({ 's8-a': { unpacked: true } });
    return f.farm.apply('s8-a', true, 'test').then(plan => {
        let cmd = plan.steps.find(s => s.key === 'foreground').cmd;
        for (let sh of SHELLS) for (let [s, helps, rc] of [[STUCK, 'offon', 0], [STUCK, '', 1], [DOZING, 'wake', 0], [{}, '', 0]]) {
            let p = new Screen(s, helps), r = p.run(sh, cmd);
            assert.equal(r.rc, rc, sh + ' ' + JSON.stringify(r)); assert.match(rc ? r.err : r.out, rc ? /still has no window in front/ : /in front/);
            p.close();
        }
        let look = (s) => { let p = new Screen(s), kv = parseKv(cp.spawnSync('sh', ['-c', CHECK_SCRIPT2], { env: p.env }).stdout.toString()); p.close();
            return evaluate(Object.assign({ 'pkg_com.termux': '1', 'pkg_com.termux.boot': '1', uid: '0' }, kv), f.farm.profileFor('s8-a').profile, 's', {}, {}).items.find(i => i.key === 'foreground'); };
        assert.equal(look({}).ok, true);
        assert.deepEqual([look(STUCK).ok, look(STUCK).have], [false, 'no window: Android counts the phone as asleep or locked']);
        assert.match(look({ focus: 'com.android.settings/x' }).have, /in front: another window/);
    }).finally(() => f.close());
});

test('the watchdog turns the screen off and on once an hour at most, and logs the same thing once', () => {
    let fn = BODY.slice(BODY.indexOf('deep=0; front=""'), BODY.indexOf('# the status LED loop runs as root; its own lock'));
    for (let sh of SHELLS) {
        let r = cp.spawnSync(sh, ['-c', 'KEEP_FRONT=1; FRONT=x; T=100000; date() { echo $T; }; log() { echo "$*"; }; A="screen off and on"\n' +
            'su() { case "$2" in "DEEP=1"*) echo "$A";; *) echo "brought to the front";; esac; }\n' + fn + '\nkeep_front; keep_front; keep_front; T=104000; keep_front; su() { :; }; keep_front; su() { echo "brought to the front"; }; keep_front']);
        assert.equal(r.stderr.toString(), '');
        assert.deepEqual(r.stdout.toString().trim().split('\n'), ['off and on', 'brought to the front', 'off and on', 'brought to the front'].map(t => 'keep in front: ' + (t === 'off and on' ? 'screen off and on' : t)), sh);
    }
});

// ---- the LED loop ----
const NAME = 'verusproxy-setup';
function phone(sh, script) {
    let d = tmp(), dir = path.join(d, 'home/.termux/boot'), bin = path.join(d, 'bin');
    fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(d + '/home/.verusproxy'); fs.mkdirSync(bin);
    let stub = (n, body) => fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    stub('id', 'echo 0'); stub('chown', 'exit 0'); stub('chcon', 'exit 0');
    fs.symlinkSync(cp.execSync('command -v ' + sh).toString().trim(), bin + '/sh');
    let real = boot.generate(config().farm.defaults, 'abcd1234', {}).replaceAll('/data/data/com.termux/files', d), file = path.join(dir, NAME);
    fs.writeFileSync(file, script || real);
    let env = { PATH: bin + ':' + process.env.PATH, HOME: d + '/home' }, lock = d + '/home/.verusproxy/led.lock/';
    let read = n => { try { return fs.readFileSync(lock + n, 'utf8').trim(); } catch (e) { return null; } };
    let alive = pid => { try { return fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1][0] !== 'Z'; } catch (e) { return false; } };
    let until = async fn => { for (let i = 0; i < 300 && !fn(); i++) await sleep(10); assert.ok(fn(), fn.toString()); };
    let cmd = (start) => cp.spawnSync('sh', ['-c', boot.ledLoop(NAME, start).replaceAll('/data/data/com.termux/files', d).replace("P='termux/boot", "P='" + d + "/home/.termux/boot")], { env, timeout: 20000 });
    return { d, file, real, env, read, alive, until, cmd, close() { cmd(false); fs.rmSync(d, { recursive: true, force: true }); } };
}
test('the LED loop says its version and stops at once when told to', async () => {
    for (let sh of SHELLS) {
        let p = phone(sh);
        try {
            cp.spawn('sh', [p.file, 'led-run'], { env: p.env, stdio: 'ignore' }); await p.until(() => fs.existsSync(p.d + '/home/.verusproxy/led.state'));
            let pid = p.read('pid'); assert.equal(p.read('v'), String(boot.BOOT_VERSION));
            await sleep(50); process.kill(Number(pid)); let t = Date.now();
            await p.until(() => !p.alive(pid)); assert.ok(Date.now() - t < 1500, sh); assert.equal(p.read('pid'), null, 'no lock left behind');
        } finally { p.close(); }
    }
});
test('Apply replaces a loop of an older script, also one that does not listen, and not itself', async () => {
    for (let sh of SHELLS) {
        let p = phone(sh, 'L=$HOME/.verusproxy/led.lock; mkdir $L; echo $$ > $L/pid; trap "exit 0" TERM; while :; do sleep 30; done');
        try {
            cp.spawn('sh', [p.file, 'led-run'], { env: p.env, stdio: 'ignore' }); await p.until(() => p.read('pid'));
            let old = p.read('pid'); fs.writeFileSync(p.file, p.real);
            let r = p.cmd(); assert.deepEqual([r.status, r.stdout.toString().trim()], [0, 'started'], r.stderr.toString());
            assert.equal(p.alive(old), false); assert.notEqual(p.read('pid'), old); assert.equal(p.alive(p.read('pid')), true); assert.equal(p.read('v'), String(boot.BOOT_VERSION));
            assert.equal(p.cmd(false).stdout.toString().trim(), 'stopped'); assert.equal(p.read('pid'), null);
            fs.writeFileSync(p.file, 'exit 3'); r = p.cmd(); assert.equal(r.status, 1); assert.match(r.stderr.toString(), /does not start/);
        } finally { p.close(); }
    }
});
test('the setup check notices the loop of an older script, and Apply replaces it over ADB root', () => {
    let f = fleet({ 's8-a': { unpacked: true } }), prof = f.farm.profileFor('s8-a'), led = f.farm.ledFor('s8-a', prof);
    try {
        let look = (o) => evaluate(Object.assign({ 'pkg_com.termux': '1', 'pkg_com.termux.boot': '1', uid: '0', farm2_done: '1', led_run: '1', led_hash: led.hash, led_target: '0', termux_uid: '10150' }, o), prof.profile, prof.stamp, {}, { led }).items.find(i => i.key === 'statusLed');
        assert.equal(look({ boot_v: '14', led_v: '14' }).ok, true);
        assert.deepEqual([look({ boot_v: '14', led_v: '' }).ok, look({ boot_v: '14', led_v: '' }).have], [false, 'the loop of an older script still runs']);
        assert.equal(look({ boot_v: '13', led_v: '' }).ok, true, 'a script that does not say it');
        let { planFixes } = require('../lib/farm.js');
        let plan = (items, profile) => planFixes({ root: true, termuxUid: 10150, items: items.map(key => ({ key, ok: false, have: '' })) }, Object.assign({}, prof.profile, profile), 's', { ledConf: led.text, ledTarget: 0 }).steps;
        assert.deepEqual(plan(['statusLed']).map(s => s.via), ['ssh', 'adb-root']);
        let s = plan(['bootStamp']); assert.deepEqual(s.map(x => [x.via, x.what.split(' ')[0]]), [['ssh', 'Write'], ['adb-root', 'Replace'], ['ssh', 'Restart']]);
        assert.match(plan(['bootStamp'], { statusLed: false })[1].cmd, /echo stopped$/);
        assert.equal(plan(['bootStamp', 'statusLed']).filter(x => /led-ru\[n\]/.test(x.cmd)).length, 1, 'once is enough');
    } finally { f.close(); }
    assert.ok(CHECK_SCRIPT3.includes('led_v='));
});
