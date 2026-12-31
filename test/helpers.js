// Simulated phones for the tests: no adb, no ssh, nothing outside 127.0.0.0/8.
const net = require('net'), fs = require('fs'), os = require('os'), path = require('path');
const { Farm } = require('../lib/farm.js');
const { FarmBatch } = require('../lib/farm_batch.js');
const keys = require('../lib/farm_keys.js');

const config = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const quick = { retry: 5, poll: 5, unpack: 400, sshd: 200 };

// a phone as the add-on zip leaves it: Magisk root, Termux apps installed but never opened, nothing else.
// It answers the farm's three check scripts from its state, and Apply's steps change that state.
class Phone {
    constructor(ip, port, opts) {
        Object.assign(this, { ip, port, unpacked: false, openssh: false, sshd: null, termux: true, signer: '7c3fcce', keyTrusted: true, unpackMs: 20, sshdMs: 0, up: true, log: [], done: new Set() }, opts);
    }
    kv(o) { return { code: 0, out: Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => k + '=' + v).join('\n'), err: '' }; }
    startSshd() {
        if (this.sshd || this.starting) return;
        this.starting = true;
        setTimeout(() => { this.sshd = net.createServer(c => { c.on('error', () => {}); c.end('SSH-2.0-test\r\n'); }).listen(this.port, this.ip); }, this.sshdMs);
    }
    open() { if (this.termux && !this.opening) { this.opening = true; setTimeout(() => { this.unpacked = true; }, this.unpackMs); } }
    async adb(script, stamp, want, led) {
        if (!this.up) return { code: 1, out: '', err: 'device offline' };
        let d = this.done, on = k => (d.has(k) ? 1 : 0);
        if (script.includes('farm_done=1')) return this.kv({
            uid: 0, 'pkg_com.termux': this.termux ? 1 : 0, 'pkg_com.termux.boot': this.termux ? 1 : 0, termux_ver: '0.119', boot_dir: this.unpacked ? 1 : '?',
            boot_script: on('bootScript') || undefined, boot_stamp: d.has('bootScript') ? stamp : undefined, idle: on('batteryOptimisation'), cpuset: d.has('cpuset') ? '0-7' : '0-3', adbprop: 5555,
            bat_stopped: on('batterySpoof'), miners: on('ccminer'), miner_users: d.has('ccminer') ? 'u0_a150' : '', termux_uid: this.termux ? 10150 : '',
            cron_wd: d.has('cronWatchdog') ? 1 : undefined, cron_kl: d.has('cronWatchdog') ? 0 : undefined, crond: on('cronWatchdog'), ula: 0,
            pol: 'policy=2|uid=2000|until=0' + (d.has('magiskGrant') ? ' policy=2|uid=10150|until=0' : ''), farm_done: 1 });
        if (script.includes('farm2_done=1')) return this.kv({ screen: 'ON_UNLOCKED', focus: d.has('foreground') ? 'com.termux/x' : '', led_hash: d.has('statusLed') ? led : undefined, led_run: on('statusLed'), led_target: 0,
            'sig_com.termux': this.termux ? this.signer : '', 'sig_com.termux.boot': this.termux ? this.signer : '', lock_off: d.has('lockScreen'), wakelock: this.wakeUnread ? undefined : on('wakeLock'), farm2_done: 1 });
        if (script.includes('farm3_done=1')) return this.kv({ miner_bin: on('minerProgram'), miner_conf: this.conf ? 1 : on('minerConf'), miner_cfg_len: this.conf && this.conf.length, miner_cfg: this.conf && this.conf.replace(/\s+/g, ' '),
            miner_paused: this.job || undefined, job_run: this.job || undefined, hold: this.hold, boot_v: d.has('bootScript') ? this.bootV || 12 : undefined, pkg_bad: this.unpacked ? '' : undefined, pkg_missing: this.unpacked ? (this.openssh ? '' : 'git ssh') : undefined,
            keys_done: 1, adb_fp: want.adbFps.join(' '), ssh_block: d.has('keys') ? want.sshHash : undefined, farm3_done: 1 });
        if (/verusproxy\/hold/.test(script)) return this.setHold(script);
        // Apply's steps over ADB
        this.log.push(script.slice(0, 60));
        if (this.broken && this.broken.test(script)) return { code: 1, out: '', err: 'broken on purpose' };
        if (this.hang && this.hang.test(script)) { await sleep(this.hangMs || 600); return { code: null, out: '', err: '', timedOut: true }; }
        if (/am start -n com\.termux/.test(script)) { d.add('foreground'); this.open(); }
        else if (/full-upgrade/.test(script)) { if (!this.unpacked) return { code: 1, out: '', err: 'no apt' }; this.openssh = true; this.startSshd(); if (!this.sshdMs) await sleep(10); }   // (the real step waits a second for sshd)
        else if (/openssh is not installed/.test(script)) { if (!this.openssh) return { code: 1, out: 'openssh is not installed in Termux (pkg install openssh)', err: '' }; this.startSshd(); }
        else if (/service-wakelock/.test(script)) { if (!d.has('foreground')) return { code: 1, out: '', err: 'Termux was not opened' }; d.add('wakeLock'); }
        else if (/set-disabled/.test(script)) d.add('lockScreen');
        else if (/battery unplug/.test(script)) d.add('batterySpoof');
        else if (/deviceidle/.test(script)) d.add('batteryOptimisation');
        else if (/policies/.test(script)) d.add('magiskGrant');
        else if (/cpuset/.test(script)) d.add('cpuset');
        return { code: 0, out: 'ok', err: '' };
    }
    async ssh(cmd) {
        if (!this.sshd || !this.keyTrusted) return { code: 255, out: '', err: this.sshd ? 'Permission denied (publickey).' : 'Connection refused' };
        if (/verusproxy\/hold/.test(cmd)) return this.setHold(cmd);
        this.log.push('ssh ' + cmd.slice(0, 60));
        let d = this.done;
        if (/authorized_keys/.test(cmd)) d.add('keys');
        else if (/led\.conf|led-run/.test(cmd)) d.add('statusLed');
        else if (/crontab/.test(cmd)) d.add('cronWatchdog');
        else if (/\.termux\/boot/.test(cmd)) d.add('bootScript');
        else if (/vptmp/.test(cmd)) { d.add('minerConf'); this.conf = Buffer.from(/echo (\S+) \| base64/.exec(cmd)[1], 'base64').toString(); }
        else if (/pkill -f "\^\$B/.test(cmd)) this.restarts = (this.restarts || 0) + 1;
        else if (/screen -dmS/.test(cmd)) d.add('ccminer');
        return { code: 0, out: 'ok', err: '' };
    }
    // the file that tells the phone's watchdog about Testing
    setHold(cmd) { let m = /UNTIL=(\d+)/.exec(cmd); if (m) this.hold = Number(m[1]); else delete this.hold; return { code: 0, out: 'hold_ok', err: '' }; }
    close() { if (this.sshd) this.sshd.close(); }
}

// a real Farm and FarmBatch over simulated phones. profile: settings on top of the shipped defaults
let nextPort = 20000 + (process.pid * 97) % 12000;      // (test files run at the same time, with pids next to each other)
function fleet(phones, profile, times, farmSettings) {
    let cfg = config(), dir = tmp(), port = nextPort++;
    Object.assign(cfg.farm.defaults, { magiskAutoboot: 'none', runner: false, wallet: 'R' + '1'.repeat(33), termuxSource: 'fdroid' }, profile);
    Object.assign(cfg.farm, { proxyUrl: 'http://127.0.0.1:1' }, farmSettings);
    cfg.dashboard.dataDir = dir;
    cfg.ssh.port = port;
    let stats = { workers: new Map(), save() {}, history: () => ({ workers: {} }), reachable: () => true };
    let byIp = new Map(), tagged = new Map();
    let list = Object.entries(phones).map(([name, o], i) => {
        let p = new Phone('127.0.1.' + (i + 1), port, o);
        p.name = name; byIp.set(p.ip, p);
        stats.workers.set(name, { name, ip: p.ip, conn: { adbPort: true, adb: { state: 'device' } }, inv: { serial: 'ce0117' + name.replace(/\W/g, '').padStart(8, 'x'), model: 'SM-G950F', cores: 8, abi: 'arm64-v8a', root: { su: true, adbGranted: true } } });
        tagged.set(name, ['new']);
        return p;
    });
    let farm;
    let info = p => { let prof = farm.profileFor(p.name); return [prof.stamp, farm.keysFor(prof), farm.ledFor(p.name, prof).hash]; };
    let running = 0, most = 0;
    let adb = {
        cfg: { parallel: 6 }, serial: ip => ip + ':5555',
        shell: async (serial, script) => { let p = byIp.get(serial.split(':')[0]); return p.adb(script, ...info(p)); }
    };
    let registry = { adb, adbDisabledReason: () => null, identify: async ip => (byIp.get(ip).id || {}), checkOne: async () => {}, freshen: async () => {}, refresh: async () => {} };
    let ssh = { disabledReason: () => null, sshRaw: async (name, ip, prt, cmd) => byIp.get(ip).ssh(cmd) };
    let miner = { library: [{ sha256: 'ab'.repeat(32), arch: 'aarch64', label: 'test' }] };
    farm = new Farm(cfg, stats, registry, { of: n => tagged.get(n) || [] }, ssh, miner);
    farm.farmConfig = () => cfg;
    farm.installMiner = async (name, w) => { let p = byIp.get(w.ip); if (!p.keyTrusted) return { code: 1, err: 'no ssh', out: '' }; p.done.add('minerProgram'); return { code: 0, out: 'installed' }; };
    let apply = farm.apply.bind(farm), at = new Map();
    farm.apply = async (name, dry, by, opts) => {
        if (dry) return apply(name, dry, by, opts);
        at.set(name, (at.get(name) || 0) + 1); running = [...at.values()].filter(Boolean).length; most = Math.max(most, running);
        try { return await apply(name, dry, by, opts); } finally { at.set(name, at.get(name) - 1); }
    };
    let batch = new FarmBatch(farm, registry, { of: n => tagged.get(n) || [] }, stats, Object.assign({}, quick, times));
    let until = async (states) => { for (let i = 0; i < 4000; i++) { if (states.includes(batch.job.state)) return batch.info(); await sleep(5); } throw new Error('still ' + batch.job.state + ' ' + JSON.stringify(batch.info())); };
    return {
        farm, batch, stats, registry, tagged, list, most: () => most, phone: n => list.find(p => p.name === n),
        plan: async () => { let r = batch.plan('new', 'test'); if (!r.ok) throw new Error(r.error); return until(['planned', 'stopped']); },
        finish: () => until(['done', 'stopped']),
        async run() { await this.plan(); let r = batch.start(batch.job.id, 'test'); if (!r.ok) throw new Error(r.error); return this.finish(); },
        result: n => batch.info().phones.find(p => p.name === n),
        close() { list.forEach(p => p.close()); fs.rmSync(dir, { recursive: true, force: true }); }
    };
}
module.exports = { fleet, config, tmp, sleep, Phone };
