// The profile setting "cable": phones that go over a USB slave computer, with WiFi as the way back.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path'), net = require('net'), cp = require('child_process');
const { fleet, tmp, sleep, config } = require('./helpers.js');
const { evaluate } = require('../lib/farm.js');
const { compareConf } = require('../lib/miner_conf.js');
const boot = require('../lib/farm_boot.js');
console.log = () => {};
const REAL_SLEEP = cp.execSync('command -v sleep', { shell: '/bin/sh' }).toString().trim();

// ---- the watchdog on a stand-in for the phone. One round = 50 ms and a little ----
// what the slave's helper answers (cable) and the miner with its two pools are small servers here
class Phone {
    async start(profile, files) {
        let d = this.d = tmp(), bin = path.join(d, 'bin'), home = this.home = path.join(d, 'home');
        fs.mkdirSync(bin); fs.mkdirSync(home + '/.verusproxy', { recursive: true }); fs.mkdirSync(home + '/ccminer'); fs.mkdirSync(home + '/.ssh');
        fs.writeFileSync(home + '/ccminer/ccminer-verus', '', { mode: 0o755 });
        for (let [n, t] of Object.entries(files || {})) this.write(n, t);
        let stub = (n, body) => fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
        if (!fs.existsSync(d + '/wifi')) this.write('../wifi', '1');
        // root: only WiFi and the screen are asked for here
        stub('su', '[ -f ' + d + '/noroot ] && exit 1\ncase "$2" in *wifi_on*) cat ' + d + '/wifi;; "svc wifi enable") echo 1 > ' + d + '/wifi; echo x >> ' + d + '/svc;; "svc wifi disable") echo 0 > ' + d + '/wifi; echo x >> ' + d + '/svc;; esac');
        stub('pgrep', 'case "$2" in *verus-runs*) [ -f ' + d + '/job ];; *) exit 0;; esac');
        for (let n of ['pkill', 'screen', 'sshd', 'termux-wake-lock']) stub(n, 'exit 0');
        stub('sleep', 'echo . >> ' + d + '/rounds; exec ' + REAL_SLEEP + ' 0.05');
        this.box = null; this.pool = 1; this.pools = ['127.0.0.1:8000', '192.168.1.12:8000']; this.told = 0; this.takes = true;
        let cable = net.createServer(s => { s.on('error', () => {}); if (this.box) s.end(`box=${this.box} time=1 slave=tiny-1\n`); else s.destroy(); });
        let miner = net.createServer(s => {
            s.on('error', () => {});
            s.once('data', q => {
                let [c, n] = String(q).split('|');
                if (c === 'switchpool') { this.told++; if (this.takes) this.pool = Number(n); return s.end('ok|'); }
                s.end(`POOL=x;ALGO=verus;URL=stratum+tcp://${this.pools[c === 'pool' && n !== undefined ? Number(n) : this.pool]};USER=R.x;ACC=5|\0`);
            });
        });
        this.servers = [cable, miner];
        for (let s of this.servers) await new Promise(r => s.listen(0, '127.0.0.1', r));
        this.ports = this.servers.map(s => s.address().port);
        this.env = { PATH: bin + ':' + process.env.PATH, HOME: home, PREFIX: d + '/usr' };
        this.run(profile);
        return this;
    }
    run(profile) {
        let c = Object.assign({}, config().farm.defaults, { agent: false, runner: false, statusLed: false, keepForeground: false, cpuset: '' }, profile), f = path.join(this.d, 'boot.sh');
        fs.writeFileSync(f, boot.generate(c, 'abcd1234', { proxyUrl: 'http://192.168.1.12:8080' }).replaceAll('/data/data/com.termux/files', this.d).replace('ask 8079', 'ask ' + this.ports[0]).replaceAll('ask 4068', 'ask ' + this.ports[1]));
        this.p = cp.spawn('sh', [f, 'loop-run'], { env: this.env, stdio: 'ignore', detached: true });
    }
    kill() { try { process.kill(-this.p.pid, 'SIGKILL'); } catch (e) {} }
    write(n, t) { fs.writeFileSync(path.join(this.home, n), t); }
    read(n) { try { return fs.readFileSync(path.join(this.home, n), 'utf8'); } catch (e) { return null; } }
    wifi() { return this.read('../wifi').trim() === '1'; }
    rounds() { return (this.read('../rounds') || '').length / 2; }
    async after(n) { let to = this.rounds() + n; for (let i = 0; i < 2000 && this.rounds() < to; i++) await sleep(5); }
    log() { return this.read('.verusproxy/boot.log') || ''; }
    async logged(re) { for (let i = 0; i < 1000 && !re.test(this.log()); i++) await sleep(10); assert.match(this.log(), re); }
    end() { this.kill(); this.servers.forEach(s => s.close()); fs.rmSync(this.d, { recursive: true, force: true }); }
}
const phone = async (profile, files, fn) => { let p = new Phone(); try { await fn(await p.start(Object.assign({ cable: true }, profile), files)); } finally { p.end(); await sleep(20); } };
const APT = '../usr/etc/apt/apt.conf.d/99verusproxy-cable';

test('the miner goes back to the cable, WiFi goes off after 10 rounds and comes back 5 rounds after the cable went', () => phone({}, { '.ssh/config': 'ServerAliveInterval 30\nHost github.com\n  IdentityFile ~/.ssh/mine\n' }, async p => {
    await p.after(3);
    assert.equal(p.read('.verusproxy/cable').trim(), 'gone'); assert.equal(p.told, 0);
    assert.doesNotMatch(p.log(), /cable/, 'a phone on WiFi has nothing to tell');
    p.box = 'up';
    await p.logged(/cable: connected through tiny-1\n/);
    await p.after(4);
    assert.equal(p.told, 1); assert.equal(p.pool, 0); assert.equal(p.wifi(), true, 'not yet');
    // downloads: the web proxy, but not for the dashboard, which has its own port on the cable
    assert.match(p.read(APT), /^Acquire::http::Proxy "http:\/\/127\.0\.0\.1:3128";\nAcquire::https::Proxy "http:\/\/127\.0\.0\.1:3128";\n$/);
    assert.match(p.read('.curlrc'), /^proxy = "http:\/\/127\.0\.0\.1:3128"$/m); assert.match(p.read('.curlrc'), /^noproxy = "127\.0\.0\.1,localhost,192\.168\.1\.12"\nconnect-to = "192\.168\.1\.12:8080:127\.0\.0\.1:8080"$/m);
    assert.equal(cp.execSync('git config --global http.proxy', { env: Object.assign({}, p.env, { XDG_CONFIG_HOME: p.d }) }).toString().trim(), 'http://127.0.0.1:3128');
    let ssh = cp.spawnSync('ssh', ['-G', '-F', p.home + '/.ssh/config', 'github.com']);
    if (!ssh.error) {
        for (let re of [/^hostname 127\.0\.0\.1$/m, /^port 10022$/m, /^hostkeyalias github\.com$/m, /^identityfile ~\/\.ssh\/mine$/m]) assert.match(ssh.stdout.toString(), re);
        let other = cp.spawnSync('ssh', ['-G', '-F', p.home + '/.ssh/config', 'example.com']).stdout.toString();
        assert.match(other, /^hostname example\.com$/m); assert.match(other, /^serveraliveinterval 30$/m, 'the owner\'s line is still for all hosts');
    }
    await p.logged(/WiFi disabled: 10 minutes on the cable/);
    assert.equal(p.wifi(), false);
    // someone switches it on again: off once more, not at once
    p.write('../wifi', '1'); await p.after(3); assert.equal(p.wifi(), true); await p.after(10); assert.equal(p.wifi(), false);
    p.box = null; p.pool = 1;
    await p.logged(/cable: gone/);
    await p.after(2);
    assert.equal(p.wifi(), false, 'a restarting slave does not bring its phones onto WiFi');
    assert.equal(p.read(APT), null); assert.equal(p.read('.curlrc'), null); assert.equal(p.read('.gitconfig'), null);
    assert.equal(p.read('.ssh/config'), 'ServerAliveInterval 30\nHost github.com\n  IdentityFile ~/.ssh/mine\n');
    await p.logged(/WiFi enabled: no cable for 5 minutes/);
    assert.equal(p.wifi(), true);
    assert.equal(p.read('../svc').length / 2, 3, 'root changed WiFi only when it was needed');
}));

test('the proxy being away does not bring WiFi back, the slave without a network does', () => phone({}, { '../wifi': '0' }, async p => {
    p.box = 'up'; p.pool = 0;
    await p.after(6);
    p.box = 'down';
    await p.logged(/cable: connected, but the proxy is away/);
    await p.after(12);
    assert.equal(p.wifi(), false); assert.ok(p.read(APT), 'downloads do not need the proxy');
    p.box = 'lost';
    await p.logged(/WiFi enabled: no cable/);
    assert.equal(p.read(APT), null);
}));

test('a cable that comes and goes counts as gone', () => phone({}, { '../wifi': '0' }, async p => {
    for (let i = 0; i < 6 && !p.wifi(); i++) { p.box = 'up'; await p.after(2); p.box = null; await p.after(2); }
    assert.equal(p.wifi(), true);
    p.box = 'up'; p.pool = 0;
    await p.after(7); assert.equal(p.wifi(), true, 'and WiFi stays until it has held for 10 rounds');
    await p.logged(/WiFi disabled/);
}));

test('Testing and benchmark jobs: the miner and WiFi stay as they are, but a lost cable still brings WiFi back', () => phone({}, { '.verusproxy/hold': 'UNTIL=0\n' }, async p => {
    p.box = 'up';
    await p.after(14);
    assert.equal(p.told, 0); assert.equal(p.wifi(), true);
    fs.rmSync(p.home + '/.verusproxy/hold'); p.write('../job', ''); p.pool = 0;
    await p.after(14);
    assert.equal(p.wifi(), true);
    p.write('../wifi', '0'); p.box = null;
    await p.logged(/WiFi enabled/);
    fs.rmSync(p.d + '/job'); p.box = 'up'; p.pool = 1;
    await p.logged(/told to go back/);
    await p.logged(/WiFi disabled/);
}));

test('cableWifi "on" keeps WiFi on; without root nothing is tried in vain', () => phone({ cableWifi: 'on' }, { '../wifi': '0' }, async p => {
    p.box = 'up';
    await p.logged(/WiFi enabled: it always stays on/);
    await p.after(14); assert.equal(p.wifi(), true); assert.equal(p.pool, 0);
    p.kill(); p.write('../noroot', ''); p.write('.verusproxy/boot.log', '');
    p.run({ cable: true, cableWifi: 'auto' });
    await p.after(14);
    assert.doesNotMatch(p.log(), /WiFi/); assert.equal(p.wifi(), true);
    p.box = null;
    await p.logged(/WiFi could not be enabled/); await p.after(4);
    assert.equal(p.log().match(/could not/g).length, 1, 'said once'); fs.rmSync(p.d + '/noroot'); p.write('../wifi', '0');
    await p.logged(/WiFi enabled/);
}));

test('a miner that does not stay on the cable is not pushed every minute, and one without that pool never', () => phone({}, {}, async p => {
    p.box = 'up'; p.takes = false;
    await p.after(13);
    assert.ok(p.told >= 3 && p.told <= 4, String(p.told));
    p.pools.shift(); p.pool = 0; let n = p.told;
    await p.after(24);
    assert.equal(p.told, n); assert.equal(p.wifi(), true);
}));

test('switching the setting off cleans up', () => phone({}, { '.curlrc': 'silent\n' }, async p => {
    p.box = 'up'; p.pool = 0;
    await p.logged(/WiFi disabled/);
    assert.match(p.read('.curlrc'), /proxy.*silent\n$/s);
    p.kill(); p.run({ cable: false });
    await p.logged(/WiFi enabled: the cable setting is off/);
    await p.after(3);
    assert.deepEqual([p.wifi(), p.read(APT), p.read('.curlrc'), p.read('.gitconfig'), p.read('.ssh/config'), p.read('.verusproxy/cable')], [true, null, 'silent\n', null, null, null]);
}));

// ---- on the proxy ----
test('the setting is off by default and then changes nothing on any phone', () => {
    let d = config().farm.defaults, old = Object.assign({}, d);
    assert.equal(d.cable, false);
    delete old.cable; delete old.cableWifi;
    assert.equal(boot.stampOf(d, {}), boot.stampOf(old, {}), 'same stamp: no phone drifts');
    let on = Object.assign({}, d, { cable: true });
    assert.notEqual(boot.stampOf(on, {}), boot.stampOf(d, {}));
    assert.equal(boot.stampOf(Object.assign({}, on, { minerEnv: 'userland' }), {}), boot.stampOf(Object.assign({}, d, { minerEnv: 'userland' }), {}), 'only for miners in Termux');
});

test('miner settings with the cable first; Apply writes them, and plugged in or not is no drift', async () => {
    let f = fleet({ 's8-a': { unpacked: true, openssh: true }, 's8-b': { unpacked: true, openssh: true } }, null, null, { devices: { 's8-a': { cable: true } } });
    try {
        f.list.forEach(p => p.startSshd()); await sleep(30);
        let want = n => f.farm.minerConfFor(n, f.stats.workers.get(n), f.farm.profileFor(n));
        assert.deepEqual(want('s8-a').pools, ['127.0.0.1:8000', '127.0.0.1:8000'].map((x, i) => i ? want('s8-b').pools[0] : x));
        assert.equal(want('s8-b').pools.length, 1);
        let a = want('s8-a'), b = want('s8-b'), box = Object.assign({}, a, { pools: ['127.0.0.1:8000', '192.168.1.12:8000'], own: ['192.168.1.12'] }), wifi = JSON.stringify({ pools: [{ url: 'stratum+tcp://192.168.1.12:8000' }], user: a.wallet + '.x', threads: 8 });
        assert.match(compareConf(wifi, wifi.length, box).have, /^pool 192\.168\.1\.12:8000/, 'one pool is not enough with the cable');
        let two = a.text.replace(/("url": "stratum\+tcp:\/\/)127\.0\.0\.1:8000(",\s+"timeout": 150\s+}\s+\])/, '$1192.168.1.12:8000$2');
        assert.equal(compareConf(two, two.length, box).ok, true);
        assert.equal(compareConf(two, two.length, Object.assign({}, b, { pools: ['192.168.1.12:8000'], own: ['192.168.1.12'] })).ok, false, 'and the cable first is wrong without it');
        let r = await f.farm.apply('s8-a', false, 'x');
        assert.ok(r.steps.some(s => s.key === 'minerConf' && s.ok && /over the cable, then/.test(s.what)));
        assert.deepEqual(JSON.parse(f.phone('s8-a').conf).pools.map(p => p.name), ['cable', 'verus.io']);
        // what the check says about it is never a fault
        let prof = Object.assign({}, config().farm.defaults, { cable: true }), item = (cable) => evaluate({ uid: '0', farm3_done: '1', cable }, prof, 's', {}, {}).items.find(i => i.key === 'cable');
        assert.deepEqual(['up 0', 'gone 1', 'down 3', 'up null'].map(c => item(c).have), ['on the cable, WiFi off', 'no cable, WiFi on', 'on the cable, but the proxy is away, WiFi off', 'on the cable']);
        assert.equal(item('gone 1').ok, true); assert.equal(item(undefined).ok, null);
        assert.equal(evaluate({ uid: '0', farm3_done: '1' }, config().farm.defaults, 's', {}, {}).items.some(i => i.key === 'cable'), false);
    } finally { f.close(); }
});
