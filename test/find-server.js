// The real dashboard server with simulated phones on 127.0.1.x: scan, add, set up. Used by find.test.js;
// `node test/find-server.js [new phones] [added phones]` serves it for a look in a browser.
const net = require('net'), http = require('http');
const { config, tmp, sleep, Phone } = require('./helpers.js');
const { Adb } = require('../lib/adb.js');
const { SshRunner } = require('../lib/ssh_runner.js');
const { Farm } = require('../lib/farm.js');
const { FarmBatch } = require('../lib/farm_batch.js');
const { FleetStats } = require('../lib/stats_master.js');

const AUTH = 'Basic ' + Buffer.from('test:test').toString('base64');

// phone n: Galaxy S8 with serial ce0117 + 10 digits. opts.state: 'unauthorized' or 'offline'; opts.at: its address (127.0.1.<at>)
// silent: a scan then takes 4 s
function serve(port, times, silent) {
    let cfg = config(), adbPort = port + 1, sshPort = port + 2, phones = new Map(), servers = new Map(), farm;
    Object.assign(cfg.dashboard, { dataDir: tmp(), host: '127.0.0.1', port, auth: 'test:test', ccminerApi: false });
    Object.assign(cfg.adb, { enabled: true, bin: '/bin/false', port: adbPort, scan: ['127.0.1.0/24'], scanTimeoutSec: 0.5, liveEveryMin: 0 });
    Object.assign(cfg.farm.defaults, { magiskAutoboot: 'none', runner: false, wallet: 'R' + '1'.repeat(33), termuxSource: 'fdroid' });
    cfg.farm.proxyUrl = 'http://127.0.0.1:1';
    cfg.farm.tags = { 'own settings': { runner: false } };
    cfg.ssh.port = sshPort; cfg.ssh.enabled = true;

    let at = ip => phones.get(ip);
    let of = p => { for (let [n, w] of stats.workers) if (w.ip === p.ip) return n; return null; };
    let st = p => (!p ? { ok: false, state: 'unreachable', msg: 'Phone not reachable on the network.' } : p.state ? { ok: false, state: p.state, msg: p.state } : { ok: true, state: 'device', msg: null });
    Object.assign(Adb.prototype, {
        checkVersion: async () => 'test',
        devices: async () => ({ ok: true, list: module.exports.usb.concat(Array.from(phones.values()).filter(p => !p.state).map(p => ({ serial: p.ip + ':' + adbPort, state: 'device', usb: false }))) }),
        connect: async function (ip) { await sleep(20); return Object.assign({ serial: this.serial(ip) }, st(at(ip))); },
        state: async function (serial) { return st(at(serial.split(':')[0])); },
        enableTcp: async () => ({ ok: true, ip: '127.0.1.200' }),
        inventory: async function (serial) {
            let p = at(serial.split(':')[0]);
            return { ok: true, facts: { serial: p.serial, androidId: p.aid, make: 'samsung', model: 'SM-G950F', cores: 8, abi: 'arm64-v8a', root: { su: true, adbGranted: true } } };
        },
        shell: async (serial, script) => {
            let p = at(serial.split(':')[0]);
            if (!p) return { code: 1, out: '', err: 'device offline' };
            if (script.startsWith('echo "aid=')) return { code: 0, out: p.mute ? '' : `aid=${p.aid}\nsn=${p.serial}\nmake=samsung\nmodel=SM-G950F\nmkt=\nkind=${p.kind || 'default'}`, err: '' };
            let name = of(p), prof = farm.profileFor(name);
            return p.adb(script, prof.stamp, farm.keysFor(prof), farm.ledFor(name, prof).hash);
        }
    });
    SshRunner.prototype.sshRaw = async (name, ip, prt, cmd) => at(ip).ssh(cmd);
    SshRunner.prototype.disabledReason = () => null;
    Farm.prototype.farmConfig = function () { farm = this; this.miner.library = [{ sha256: 'ab'.repeat(32), arch: 'aarch64', label: 'test' }]; return cfg; };
    Farm.prototype.installMiner = async (name, w) => { at(w.ip).done.add('minerProgram'); return { code: 0, out: 'installed' }; };
    let limits = FarmBatch.prototype.limits;
    FarmBatch.prototype.limits = function () { Object.assign(this.times, { retry: 5, poll: 20, unpack: 2000, sshd: 1000 }, times); return limits.call(this); };

    // addresses without a phone are silent, as on a real network (loopback would refuse at once)
    if (silent) {
        let real = net.createConnection;
        net.createConnection = function (o, ...a) {
            if (!o || o.port !== adbPort || phones.has(o.host)) return real.call(net, o, ...a);
            let k = new net.Socket(); return k;
        };
    }
    let stats = new FleetStats(cfg);
    require('../lib/dashboard_server.js').start(cfg, stats, null);
    let api = (p, body) => new Promise((res, rej) => {
        let q = http.request({ host: '127.0.0.1', port, path: '/api/' + p, method: body ? 'POST' : 'GET', headers: { Authorization: AUTH, 'X-VP-Control': '1' } }, r => { let t = ''; r.on('data', d => { t += d; }); r.on('end', () => res(JSON.parse(t))); });
        q.on('error', rej); q.end(body ? JSON.stringify(body) : undefined);
    });
    let phone = (n, opts) => {
        let o = opts || {}, ip = '127.0.1.' + (o.at || n), p = new Phone(ip, sshPort, o);
        Object.assign(p, { ip, serial: 'ce0117' + String(9000000000 + n * 7919 + n), aid: (n + 1).toString(16).padStart(16, 'a') }, o.id);
        phones.set(ip, p);
        return new Promise(r => { let s = net.createServer(c => { c.on('error', () => {}); c.end(); }).listen(adbPort, ip, () => r(p)); servers.set(ip, s); });
    };
    let off = p => { phones.delete(p.ip); servers.get(p.ip).close(); p.close(); };
    return { api, stats, cfg, phone, off, port, close: () => Array.from(phones.values()).forEach(off) };
}
module.exports = { serve, usb: [] };

if (require.main === module) (async () => {
    let s = serve(Number(process.env.PORT) || 48200, {}, true);
    for (let i = 1; i <= Number(process.argv[2] || 3) + Number(process.argv[3] || 0); i++) await s.phone(i);
    console.log(`http://127.0.0.1:${s.port}/ (login test / test)`);
})();
