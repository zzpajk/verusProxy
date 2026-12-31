#!/usr/bin/env node
// verusProxy helper for a slave computer: a Linux machine with phones on its USB ports (settings "usb").
// Installed by slave/install.sh as the systemd service verus-slave; updates itself from the proxy.
//
// - Runs the adb server that the phones are connected to, with the proxy's key for all slaves.
// - Gives each phone its way out over the cable, again each time it appears: ports on the phone's own
//   127.0.0.1 lead to the stratum port, the dashboard, a web proxy for downloads and GitHub's SSH port.
// - Sets the phone's clock: without a battery and without WiFi it starts with an old date.
// - Connects the proxy to a phone's SSH, miner status and ADB when it asks for it.
//
// It opens no port in the network. Only Node itself is needed (18.3 or newer), and adb.

const tls = require('tls');
const net = require('net');
const dns = require('dns');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { TLS, FILES, join, lines, say, readFiles, stampOf } = require('./wire.js');

// ports on the phone's 127.0.0.1, besides the stratum port and the dashboard's, which the proxy names
const WEB_PROXY = 3128, GITHUB = 10022, CABLE = 8079;
const LOST_MS = 20000, PHONE_RETRY_MS = 15000, CLOCK_OFF_S = 30;

const log = (...a) => console.log(...a);
const wait = ms => new Promise(r => setTimeout(r, ms));

// ---- adb server protocol ------------------------------------------------------
// spoken directly: no adb process per request

function reader(sock) {
    let want = null;
    let on = () => {
        if (!want) return;
        let b = sock.read(want.n);
        if (b !== null) { let w = want; want = null; w.ok(b.length < w.n ? null : b); }
    };
    let end = () => { on(); if (want) { let w = want; want = null; w.ok(null); } };
    sock.on('readable', on);
    for (let e of ['end', 'close', 'error']) sock.on(e, end);
    let read = n => new Promise(ok => {
        want = { n, ok };
        if (sock.destroyed || sock.readableEnded) end(); else on();
    });
    read.off = () => { sock.off('readable', on); for (let e of ['end', 'close', 'error']) sock.off(e, end); };
    return read;
}
async function readText(read) {      // four hex digits, then that many bytes
    let l = await read(4), n = l ? parseInt(l.toString(), 16) : NaN;
    if (!(n >= 0)) return null;
    let b = n ? await read(n) : '';
    return b === null ? null : b.toString();
}

class AdbServer {
    constructor(home, port) {
        this.home = home;
        this.port = port || 5037;
        this.proc = null;
        this.wanted = false;
    }
    keyFile() { return path.join(this.home, '.android', 'adbkey'); }
    // the key the phones know. A running server keeps the old one, so it is started again
    setKey(text) {
        let f = this.keyFile(), old = null;
        try { old = fs.readFileSync(f, 'utf8'); } catch (e) {}
        if (!text || text === old) return;
        fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
        fs.writeFileSync(f, text, { mode: 0o600 });
        fs.rmSync(f + '.pub', { force: true });
        if (this.proc) { log('new ADB key, starting the adb server again'); this.proc.kill(); }
    }
    async start() {
        if (this.wanted) return;
        this.wanted = true;
        for (;;) {
            // one that somebody started by hand would hold the phones, with another key
            await new Promise(r => execFile('adb', ['-P', String(this.port), 'kill-server'], { timeout: 10000 }, r));
            await new Promise(done => {
                let env = Object.assign({}, process.env, { HOME: this.home, ADB_MDNS_AUTO_CONNECT: '0' });
                this.proc = spawn('adb', ['-P', String(this.port), 'nodaemon', 'server'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
                let err = '';
                this.proc.stderr.on('data', d => { err = (err + d).slice(-500); });
                this.proc.on('error', e => { err = e.message; done(); });
                this.proc.on('exit', c => { log(`adb server ended (${c === null ? 'stopped' : 'exit code ' + c}) ${err.trim().split('\n').pop()}`); done(); });
            });
            this.proc = null;
            await wait(1000);
        }
    }
    // an open connection to a service of the adb server, or of a phone; an error says why not
    open(serial, service) {
        return new Promise((resolve, reject) => {
            let s = net.connect({ port: this.port, host: '127.0.0.1', allowHalfOpen: true, noDelay: true });
            let read = reader(s);
            let timer = setTimeout(() => fail('adb does not answer'), 10000);
            let fail = e => { clearTimeout(timer); s.destroy(); reject(new Error(e)); };
            s.once('error', e => fail(e.code === 'ECONNREFUSED' ? 'the adb server is not running' : e.message));
            s.once('connect', async () => {
                for (let q of serial ? ['host:transport:' + serial, service] : [service]) {
                    s.write(Buffer.byteLength(q).toString(16).padStart(4, '0') + q);
                    let a = await read(4);
                    if (!a) return fail('the phone closed the connection');
                    if (a.toString() !== 'OKAY') return fail(await readText(read) || 'refused');
                }
                clearTimeout(timer);
                s.take = read;
                resolve(s);
            });
        });
    }
    async shell(serial, cmd, timeoutMs) {
        let s = await this.open(serial, 'shell:' + cmd);
        s.take.off();
        return new Promise(ok => {
            let out = '', timer = setTimeout(() => s.destroy(), timeoutMs || 10000);
            s.on('data', d => { out += d; });
            s.on('error', () => {});
            s.on('end', () => s.destroy());
            s.on('close', () => { clearTimeout(timer); ok(out.replace(/\r/g, '')); });
            s.resume();
        });
    }
    async reverse(serial, port, file) {
        let s = await this.open(serial, `reverse:forward:tcp:${port};localfilesystem:${file}`);
        let a = await s.take(4), why = a && a.toString() !== 'OKAY' ? await readText(s.take) : null;
        s.destroy();
        if (!a || a.toString() !== 'OKAY') throw new Error(`port ${port} on the phone: ${why || 'no answer'}`);
    }
}

// ---- the web, for downloads only ----------------------------------------------
// phones reach web servers on the internet through here, but nothing in the local network

function isPrivate(ip) {
    if (net.isIPv6(ip)) {
        let v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
        return v4 ? isPrivate(v4[1]) : !/^[23]/.test(ip);      // 2000::/3 is the public internet
    }
    let [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
}
function publicLookup(host, opts, cb) {
    dns.lookup(host, Object.assign({}, opts, { all: true }), (err, list) => {
        if (err) return cb(err);
        list = list.filter(a => !isPrivate(a.address));
        if (!list.length) return cb(new Error(host + ' is not on the internet'));
        opts.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
    });
}
function mayFetch(host, port) { return !!host && (port === 80 || port === 443) && !(net.isIP(host) && isPrivate(host)); }

function webProxy() {
    let srv = http.createServer((req, res) => {
        let u = null;
        try { u = new URL(req.url); } catch (e) {}
        let host = u && u.hostname.replace(/^\[|\]$/g, '');
        if (!u || u.protocol !== 'http:' || !mayFetch(host, Number(u.port) || 80)) { res.writeHead(403); return res.end('not allowed\n'); }
        let headers = Object.assign({}, req.headers);
        for (let h of ['proxy-connection', 'proxy-authorization', 'connection']) delete headers[h];
        let up = http.request({ host, port: Number(u.port) || 80, method: req.method, path: u.pathname + u.search, headers, lookup: publicLookup }, r => {
            res.writeHead(r.statusCode, r.headers);
            r.pipe(res);
            r.on('error', () => res.destroy());
        });
        up.on('error', e => { if (res.headersSent) return res.destroy(); res.writeHead(502); res.end(e.message + '\n'); });
        req.on('error', () => up.destroy());
        res.on('close', () => up.destroy());
        req.pipe(up);
    });
    srv.on('connect', (req, sock, head) => {
        sock.on('error', () => {});
        let m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url || '');
        if (!m || !mayFetch(m[1], Number(m[2]))) return sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        let up = net.connect({ host: m[1], port: Number(m[2]), lookup: publicLookup, allowHalfOpen: true, noDelay: true });
        up.once('error', e => { if (up.connecting || !up.bytesRead) sock.end(`HTTP/1.1 502 ${e.code || 'Error'}\r\n\r\n`); });
        up.once('connect', () => {
            sock.write('HTTP/1.1 200 OK\r\n\r\n');
            if (head.length) up.write(head);
            join(sock, up);
        });
    });
    srv.on('clientError', (e, s) => s.destroy());
    return srv;
}

// ---- USB ports ------------------------------------------------------------------
// what is plugged in, from the kernel's own list

function usbDevices(root) {
    let out = [], names = [];
    try { names = fs.readdirSync(root); } catch (e) { return out; }
    let read = (d, f) => { try { return fs.readFileSync(path.join(root, d, f), 'utf8').trim(); } catch (e) { return null; } };
    let eps = d => { try { return fs.readdirSync(path.join(root, d)).filter(f => /^ep_/.test(f)).length; } catch (e) { return 0; } };
    let pci = {};
    for (let n of names) {
        let m = /^usb(\d+)$/.exec(n);
        if (m) try { pci[m[1]] = path.basename(path.dirname(fs.realpathSync(path.join(root, n)))); } catch (e) {}
    }
    for (let n of names) {
        let m = /^(?:usb(\d+)|(\d+)-[\d.]+)$/.exec(n);
        if (!m) continue;
        let ifs = names.filter(x => x.startsWith((m[1] ? m[1] + '-0' : n) + ':'));
        out.push({
            path: n, root: !!m[1], controller: pci[m[1] || m[2]] || 'bus ' + (m[1] || m[2]),
            serial: read(n, 'serial'), hub: read(n, 'bDeviceClass') === '09',
            adb: ifs.some(i => read(i, 'bInterfaceClass') === 'ff' && read(i, 'bInterfaceSubClass') === '42' && read(i, 'bInterfaceProtocol') === '01'),
            endpoints: eps(n) + ifs.reduce((s, i) => s + eps(i), 0)
        });
    }
    return out;
}
// per controller: how many devices and data channels (endpoints) are in use. Both have limits
function usbUse(list) {
    let by = {};
    for (let d of list) {
        if (d.root) continue;
        let c = by[d.controller] = by[d.controller] || { controller: d.controller, devices: 0, hubs: 0, phones: 0, endpoints: 0 };
        c.devices++; c.endpoints += d.endpoints;
        if (d.hub) c.hubs++;
        if (d.adb) c.phones++;
    }
    return Object.values(by).sort((a, b) => a.controller < b.controller ? -1 : 1);
}
function tuneUsb(list, root) {
    let set = (f, v) => { try { if (fs.readFileSync(f, 'utf8').trim() !== v) fs.writeFileSync(f, v); } catch (e) {} };
    set('/sys/module/usbcore/parameters/usbfs_memory_mb', '1000');     // the default 16 MB is shared by all phones
    set('/sys/module/usbcore/parameters/autosuspend', '-1');
    for (let d of list) set(path.join(root, d.path, 'power', 'control'), 'on');
}

// ---- helper -----------------------------------------------------------------------

class Helper {
    // cfg: { name, key, box, port, state, run }, and for tests: adbPort, anyDevice, sysfs, update
    constructor(cfg) {
        this.cfg = cfg;
        this.sysfs = cfg.sysfs || '/sys/bus/usb/devices';
        this.adb = new AdbServer(cfg.state, cfg.adbPort);
        this.phones = new Map();      // serial -> { state, tid, path, servers, ready, ... }
        this.box = null;              // the control connection, once the proxy has answered
        this.streams = new Set();
        this.ports = null;
        this.web = webProxy();
        this.reset = new Map();       // USB path -> when its port was last reset
        this.odd = new Map();         // USB path -> since when adb has not seen the phone there
        this.files = readFiles(__dirname);
        this.stamp = stampOf(this.files);
        try { this.ports = JSON.parse(fs.readFileSync(path.join(cfg.state, 'ports.json'), 'utf8')); } catch (e) {}
    }
    start() {
        log(`verusProxy slave helper ${this.stamp}: ${this.cfg.name}, proxy ${this.cfg.box}:${this.cfg.port}`);
        this.connect();
        this.netCheck();
        if (this.ports && fs.existsSync(this.adb.keyFile())) this.phonesOn();     // was set up before: no need to wait for the proxy
        this.usbTimer = setInterval(() => this.usbCheck(), 10000);
        this.usbCheck();
    }
    stop() {
        if (this.adb.proc) this.adb.proc.kill();
        process.exit(0);
    }
    phonesOn() {
        if (this.on) return;
        this.on = true;
        this.adb.start();
        this.watch();
    }

    // ---- the proxy ----
    dial(first) {
        let s = tls.connect(Object.assign({}, TLS, {
            host: this.cfg.box, port: this.cfg.port, checkServerIdentity: () => undefined,
            pskCallback: () => ({ identity: this.cfg.name, psk: Buffer.from(this.cfg.key, 'hex') })
        }));
        s.setNoDelay(true);
        s.on('error', e => { s.why = e; });
        say(s, first);
        return s;
    }
    connect() {
        let s = this.dial({ hello: { stamp: this.stamp, host: os.hostname(), node: process.version, os: osName(), adb: this.adbVersion } });
        let seen = Date.now(), mine = false;
        s.setKeepAlive(true, 10000);
        lines(s, m => {
            seen = Date.now();
            if (m.welcome) {
                mine = true;
                this.box = s;
                log('connected to the proxy');
                this.welcome(m.welcome);
            }
            if (m.ping) say(s, { pong: 1 });
            if (m.update) this.update(m.update);
            if (m.open) this.opened(s, m);
            return false;
        });
        let timer = setInterval(() => { if (Date.now() - seen > LOST_MS) s.destroy(); }, 2000);
        s.on('end', () => s.destroy());      // the proxy stopped: no need to wait for a timeout
        s.on('close', () => {
            clearInterval(timer);
            let why = s.why ? s.why.message.split('\n')[0] : 'closed';
            if (/decrypt error|unknown.psk|bad record mac|handshake failure|illegal parameter/i.test(why)) why = 'the proxy does not accept this slave\'s name and key';
            if (mine) {
                log(`lost the proxy (${why})`);
                this.box = null;
                this.netCheck();
                // miners notice at once and go to their next pool instead of waiting
                for (let x of this.streams) x.destroy();
            } else if (why !== this.lastWhy) log(`can't connect to the proxy: ${why}`);
            this.lastWhy = mine ? null : why;
            setTimeout(() => this.connect(), 1000 + Math.random() * 1000);
        });
    }
    // the proxy is away: is it that machine, or the network of this one? Only in the second case WiFi helps the phones
    async netCheck() {
        if (this.netBusy) return;
        this.netBusy = true;
        while (!this.box) {
            let gw = gateway();
            this.net = (await Promise.all([[this.cfg.box, this.cfg.port], ...(gw ? [[gw, 80], [gw, 53], [gw, 443]] : [])].map(a => answers(...a)))).some(Boolean);
            await wait(10000);
        }
        this.netBusy = false;
    }
    welcome(w) {
        let ports = { pool: Number(w.stratumPort) || 8000, web: Number(w.webPort) || 8080 };
        if (JSON.stringify(ports) !== JSON.stringify(this.ports)) {
            this.ports = ports;
            fs.writeFileSync(path.join(this.cfg.state, 'ports.json'), JSON.stringify(ports));
            for (let p of this.phones.values()) p.tid = null;     // set up again
        }
        this.adb.setKey(w.adbKey);
        this.phonesOn();
        this.usbSent = null;
        this.report();
        this.usbCheck();
    }
    report() {
        say(this.box, { phones: Array.from(this.phones, ([serial, p]) => ({ serial, state: p.state === 'device' && !p.ready ? 'starting' : p.state, path: p.path, model: p.model, functions: p.functions, clockOff: p.clockOff, error: p.error })) });
    }
    // the proxy wants a stream to a phone, or to the adb server itself
    async opened(ctl, m) {
        let a;
        try {
            if (m.service === 'adb-server') a = await new Promise((ok, no) => {
                let s = net.connect({ port: this.adb.port, host: '127.0.0.1', allowHalfOpen: true, noDelay: true }, () => ok(s));
                s.once('error', no);
            });
            else { a = await this.adb.open(String(m.serial), String(m.service)); a.take.off(); }
        } catch (e) { return say(ctl, { fail: m.open, err: e.message }); }
        this.stream(a, { data: m.open });
    }
    stream(local, first) {
        let d = this.dial(first);
        for (let s of [local, d]) { this.streams.add(s); s.on('close', () => this.streams.delete(s)); }
        join(local, d);
    }

    // the proxy has another version of these files
    async update(u) {
        if (this.cfg.update === false || this.updating || !u || !u.files || u.stamp === this.stamp) return;
        let last = {}, note = path.join(this.cfg.state, 'update.json');
        try { last = JSON.parse(fs.readFileSync(note, 'utf8')); } catch (e) {}
        if (last.stamp === u.stamp && Date.now() - last.ts < 10 * 60000) return;     // just tried: it did not take
        this.updating = true;
        let next = __dirname + '.new', old = __dirname + '.old';
        try {
            if (FILES.some(f => typeof u.files[f] !== 'string') || stampOf(u.files) !== u.stamp) throw new Error('incomplete');
            fs.writeFileSync(note, JSON.stringify({ stamp: u.stamp, ts: Date.now() }));
            fs.rmSync(next, { recursive: true, force: true });
            fs.mkdirSync(next, { mode: 0o755 });
            for (let f of FILES) fs.writeFileSync(path.join(next, f), u.files[f]);
            await new Promise((ok, no) => execFile(process.execPath, [path.join(next, 'helper.js'), '--check'], { timeout: 20000 }, (e, out, err) => e ? no(new Error((/^\w*Error.*$/m.exec(err) || [e.message.split('\n')[0]])[0])) : ok()));
            fs.rmSync(old, { recursive: true, force: true });
            fs.renameSync(__dirname, old);
            fs.renameSync(next, __dirname);
            log(`updated to ${u.stamp}, restarting`);
            this.stop();                      // systemd starts the new one
        } catch (e) {
            log('update failed, going on as before:', e.message);
            this.updating = false;
        }
    }

    // ---- phones ----
    // follow the adb server's list: it sends the whole list again whenever something changes
    async watch() {
        for (;;) {
            let s = null;
            try {
                s = await this.adb.open(null, 'host:track-devices-l');
                for (let t; (t = await readText(s.take)) !== null;) this.listed(t);
            } catch (e) {}
            if (s) s.destroy();
            this.listed('');
            await wait(500);
        }
    }
    listed(text) {
        let seen = new Set();
        for (let l of text.split('\n')) {
            let m = /^(\S+)\s+(no permissions|\S+)(.*)$/.exec(l.trim());
            if (!m) continue;
            let [, serial, state, rest] = m, get = k => (new RegExp('\\b' + k + ':(\\S+)').exec(rest) || [])[1] || null;
            let usb = get('usb');
            if (!usb && !this.cfg.anyDevice) continue;
            seen.add(serial);
            let p = this.phones.get(serial);
            if (!p) this.phones.set(serial, p = { servers: {} });
            p.path = usb;
            p.model = p.model || (get('model') || '').replace(/_/g, ' ') || null;
            if (p.state === state && p.tid === get('transport_id')) continue;
            if (p.state !== state) log(`${serial} (USB ${usb || '-'}): ${state}`);
            Object.assign(p, { state, tid: get('transport_id'), ready: false, error: null });
            if (state === 'device') this.setUp(serial, p, p.tid);
        }
        for (let [serial, p] of this.phones) {
            if (seen.has(serial)) continue;
            log(`${serial}: gone`);
            for (let v of Object.values(p.servers)) v.close();
            this.phones.delete(serial);
        }
        if (text || seen.size !== this.lastSize) this.report();
        this.lastSize = seen.size;
    }
    // the phone's way out. Android drops these ports whenever the connection breaks
    async setUp(serial, p, tid) {
        let current = () => this.phones.get(serial) === p && p.tid === tid && p.state === 'device';
        while (current()) {
            try {
                let dir = path.join(this.cfg.run, serial.replace(/[^\w-]/g, '_'));
                fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
                for (let [kind, port] of [['pool', this.ports.pool], ['web', this.ports.web], ['proxy', WEB_PROXY], ['github', GITHUB], ['cable', CABLE]]) {
                    let file = path.join(dir, kind);
                    if (!p.servers[kind]) {
                        fs.rmSync(file, { force: true });
                        let srv = p.servers[kind] = net.createServer({ allowHalfOpen: true, pauseOnConnect: true }, s => this.fromPhone(serial, kind, s));
                        await new Promise((ok, no) => { srv.once('error', no); srv.listen(file, ok); });
                    }
                    await this.adb.reverse(serial, port, file);
                }
                await this.setClock(serial, p);
                if (!current()) return;
                p.ready = true;
                p.error = null;
                log(`${serial}: ready` + (p.model ? ` (${p.model})` : ''));
                this.report();
                return;
            } catch (e) {
                if (!current()) return;
                if (p.error !== e.message) log(`${serial}: ${e.message}`);
                p.error = e.message;
                this.report();
                await wait(PHONE_RETRY_MS);
            }
        }
    }
    async setClock(serial, p) {
        let ask = async () => {
            let out = await this.adb.shell(serial, 'echo "vp|$(date +%s)|$(getprop ro.product.model 2>/dev/null)|$(getprop sys.usb.state 2>/dev/null)|"');
            let m = /vp\|(\d+)\|([^|]*)\|([^|]*)\|/.exec(out);
            if (!m) throw new Error('the phone does not run commands: ' + out.trim().slice(0, 80));
            p.model = m[2].trim() || p.model;
            p.functions = m[3].trim() || null;
            p.clockOff = Math.round(Number(m[1]) - Date.now() / 1000);
        };
        await ask();
        // a slave that has no time itself yet (no battery on its board either) must not pass it on
        if (Math.abs(p.clockOff) <= CLOCK_OFF_S || Date.now() < 1767225600000 || this.cfg.clock === false) return;
        let was = p.clockOff, t = new Date(Date.now() + 500), two = n => String(n).padStart(2, '0');
        let alt = two(t.getUTCMonth() + 1) + two(t.getUTCDate()) + two(t.getUTCHours()) + two(t.getUTCMinutes()) + t.getUTCFullYear() + '.' + two(t.getUTCSeconds());
        let out = await this.adb.shell(serial, `su -c "date @${Math.floor(t / 1000)} || date -u ${alt}" 2>&1`, 15000);
        await ask();
        log(`${serial}: clock was off by ${was} s, now ${p.clockOff} s` + (Math.abs(p.clockOff) > CLOCK_OFF_S ? `: ${out.trim().split('\n').pop().slice(0, 100)}` : ''));
    }
    // the phone connected to one of its own ports
    fromPhone(serial, kind, s) {
        s.on('error', () => {});
        if (kind === 'cable') return s.end(`box=${this.box ? 'up' : this.net === false ? 'lost' : 'down'} time=${Math.floor(Date.now() / 1000)} slave=${this.cfg.name}\n`);
        if (kind === 'proxy') { s.resume(); return this.web.emit('connection', s); }
        if (kind === 'github') { join(s, net.connect({ host: 'github.com', port: 22, allowHalfOpen: true, noDelay: true })); return s.resume(); }
        if (!this.box) return s.destroy();
        this.stream(s, { dial: kind, serial });
        s.resume();
    }

    // ---- USB ----
    usbCheck() {
        let list = usbDevices(this.sysfs), use = usbUse(list), t = Date.now();
        tuneUsb(list, this.sysfs);
        let text = JSON.stringify(use);
        if (this.box && text !== this.usbSent) { this.usbSent = text; say(this.box, { info: { usb: use } }); }
        if (!this.on) return;
        // a phone the kernel sees and adb does not (or only as offline) for a minute: unplug and plug its port, in software
        let known = new Map(Array.from(this.phones.values()).map(p => [p.path, p.state]));
        for (let d of list) {
            let state = known.get(d.path);
            if (!d.adb || (state && state !== 'offline')) { this.odd.delete(d.path); continue; }
            if (!this.odd.has(d.path)) this.odd.set(d.path, t);
            if (t - this.odd.get(d.path) < (this.cfg.oddMs || 60000) || t - (this.reset.get(d.path) || 0) < 10 * 60000) continue;
            this.reset.set(d.path, t);
            this.odd.delete(d.path);
            let f = path.join(this.sysfs, d.path, 'authorized');
            log(`USB ${d.path}: adb does not reach the phone there, resetting the port`);
            try { fs.writeFileSync(f, '0'); setTimeout(() => { try { fs.writeFileSync(f, '1'); } catch (e) {} }, 1000); } catch (e) { log(`USB ${d.path}: ${e.message}`); }
        }
    }
}

// this machine's way out of its own network, from the kernel's route table
function gateway() {
    try {
        for (let l of fs.readFileSync('/proc/net/route', 'utf8').split('\n')) {
            let [, to, gw] = l.split('\t');
            if (to === '00000000' && gw !== '00000000') return Buffer.from(gw, 'hex').reverse().join('.');
        }
    } catch (e) {}
    return null;
}
// is there a machine at this address? One that refuses the connection is there too
function answers(host, port) {
    return new Promise(ok => {
        let s = net.connect({ host, port }), timer = setTimeout(() => done(false), 3000);
        let done = v => { clearTimeout(timer); s.destroy(); ok(v); };
        s.on('connect', () => done(true));
        s.on('error', e => done(e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET'));
    });
}

function osName() { try { return /^PRETTY_NAME="?([^"\n]+)/m.exec(fs.readFileSync('/etc/os-release', 'utf8'))[1]; } catch (e) { return os.type(); } }

module.exports = { Helper, isPrivate, usbDevices, usbUse };

if (require.main === module) {
    if (process.argv[2] === '--check') process.exit(0);     // these files load
    let cfg = Object.assign({ port: 8001, state: '/var/lib/verus-slave', run: '/run/verus-slave' }, JSON.parse(fs.readFileSync(process.argv[2] || '/etc/verus-slave.json', 'utf8')));
    for (let d of [cfg.state, cfg.run]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    let helper = new Helper(cfg);
    for (let sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => helper.stop());
    execFile('adb', ['version'], (e, out) => {
        helper.adbVersion = e ? 'not installed' : ((/version ([\d.]+)/.exec(out) || [])[1] || '?') + ' (' + ((/^Version (\S+)/m.exec(out) || [])[1] || '?') + ')';
        helper.start();
    });
}
