// The hub: where the slave computers with the USB phones connect (settings "usb"). A process of its own, started
// by lib/usb.js, because all mining over USB passes through it and the dashboard is sometimes busy for a while.
//
// Every USB phone gets one address on this machine's own loopback network, 127.77.x.y, tied to its serial number:
// it stays the same on another board or slave, and nobody else in the network can reach it. The phone's miner
// connects to the stratum port from that address, and its SSH and miner status ports answer there, so for the
// rest of the proxy it is a phone like any other. The adb server of slave number n answers at 127.77.255.n:5037.

const tls = require('tls');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { TLS, join, lines, say, readFiles, stampOf } = require('../slave/wire.js');

const PING_MS = 5000, LOST_MS = 20000, OPEN_MS = 10000;

class Hub extends EventEmitter {
    // o: { port, host, stratumPort, webPort, phonePorts: [8022, 4068], dir: data/usb, adbKey: private key text, slaveDir }
    constructor(o) {
        super();
        this.o = o;
        this.slaves = new Map();      // name -> { sock, n, since, seen, info, streams } while connected
        this.known = {};              // data/usb/slaves.json: name -> { key, n, added }
        this.phones = new Map();      // serial -> { slave, addr, state, path, ... } while plugged in
        this.pending = new Map();     // id -> a stream the slave was asked to open
        this.bound = new Set();       // addresses that already listen
        this.addrFile = path.join(o.dir, 'addresses.json');
        try { this.addrs = JSON.parse(fs.readFileSync(this.addrFile, 'utf8')); } catch (e) {
            // starting over would give known addresses to other phones
            if (e.code !== 'ENOENT') throw new Error(`${this.addrFile} can't be read (${e.message}): restore or remove it`);
            this.addrs = {};
        }
        this.files = readFiles(o.slaveDir);
        this.stamp = stampOf(this.files);
        this.srv = tls.createServer(Object.assign({}, TLS, {
            pskCallback: (sock, id) => {
                let s = Object.prototype.hasOwnProperty.call(this.known, id) ? this.known[id] : null;
                if (!s) return null;
                sock.slave = id;
                return Buffer.from(s.key, 'hex');
            }
        }), s => this.accept(s));
        this.srv.on('tlsClientError', (e, s) => this.refused(s));
        this.srv.on('error', e => {
            console.log(`usb: slave port ${o.port}: ${e.message}, trying again in 10 s`);
            setTimeout(() => this.listen(), 10000);
        });
    }
    listen() { this.srv.listen(this.o.port, this.o.host || '0.0.0.0'); }

    // a slave with a wrong or removed key tries again every second or two: one line a minute is enough
    refused(s) {
        let t = Date.now();
        if (t - (this.lastRefused || 0) < 60000) return;
        this.lastRefused = t;
        console.log(`usb: refused a connection from ${String((s && s.remoteAddress) || '?').replace(/^::ffff:/, '')} on the slave port (unknown slave or wrong key)`);
    }

    setSlaves(known) {
        this.known = known;
        for (let [name, c] of this.slaves) if (!known[name] || known[name].key !== c.key) c.sock.destroy();
        this.changed();
    }

    addressOf(serial) {
        if (!Object.prototype.hasOwnProperty.call(this.addrs, serial)) {
            let n = 0;
            for (let a of Object.values(this.addrs)) { let p = a.split('.'); n = Math.max(n, p[2] * 256 + Number(p[3])); }
            do { n++; } while (n % 256 === 0 || n % 256 === 255);
            if (n >= 255 * 256) throw new Error('no addresses left');
            this.addrs[serial] = `127.77.${n >> 8}.${n & 255}`;
            fs.writeFileSync(this.addrFile + '.tmp', JSON.stringify(this.addrs, null, 1));
            fs.renameSync(this.addrFile + '.tmp', this.addrFile);
        }
        return this.addrs[serial];
    }

    // ---- connections from slaves ----
    accept(s) {
        if (!s.slave) return s.destroy();
        s.setNoDelay(true);
        s.setKeepAlive(true, 10000);
        s.on('error', () => {});
        let first = true, wait = setTimeout(() => s.destroy(), OPEN_MS);
        lines(s, m => {
            if (first) {
                first = false;
                clearTimeout(wait);
                if (m.data) { this.dialledBack(s, m.data); return true; }
                if (m.dial) { this.dialled(s, m); return true; }
                if (!m.hello) { s.destroy(); return true; }
                this.control(s, m.hello);
                return false;
            }
            let c = this.slaves.get(s.slave);
            if (!c || c.sock !== s) { s.destroy(); return true; }
            c.seen = Date.now();
            if (m.phones) this.setPhones(s.slave, m.phones);
            if (m.info) { Object.assign(c.info, m.info); this.changed(); }
            if (m.fail) {
                let p = this.pending.get(m.fail);
                if (p) p.no(new Error(String(m.err || 'failed').slice(0, 200)));
            }
            return false;
        });
    }
    // streams end with the slave's control connection: a miner behind a dead slave must not look connected
    track(name, sock) {
        let c = this.slaves.get(name);
        if (!c) return false;
        c.streams.add(sock);
        sock.on('close', () => c.streams.delete(sock));
        return true;
    }
    dialledBack(s, id) {
        let p = this.pending.get(id);
        if (!p || p.slave !== s.slave || !this.track(s.slave, s)) return s.destroy();
        p.ok(s);
    }
    // phone -> proxy: to the stratum port or the dashboard, from the phone's own address
    dialled(s, m) {
        let p = this.phones.get(m.serial), port = { pool: this.o.stratumPort, web: this.o.webPort }[m.dial];
        if (!p || p.slave !== s.slave || !port || !this.track(s.slave, s)) return s.destroy();
        let up = net.connect({ host: '127.0.0.1', port, localAddress: p.addr, allowHalfOpen: true, noDelay: true });
        join(s, up);
    }
    control(s, hello) {
        let name = s.slave, old = this.slaves.get(name), t = Date.now();
        if (old) old.sock.destroy();
        let info = {};
        for (let k of ['stamp', 'host', 'node', 'adb', 'os']) if (hello[k] !== undefined) info[k] = String(hello[k]).slice(0, 80);
        let c = { sock: s, n: this.known[name].n, key: this.known[name].key, since: t, seen: t, info, streams: new Set(), ip: String(s.remoteAddress || '').replace(/^::ffff:/, '') };
        this.slaves.set(name, c);
        c.timer = setInterval(() => { if (Date.now() - c.seen > LOST_MS) s.destroy(); else say(s, { ping: 1 }); }, PING_MS);
        s.on('end', () => s.destroy());
        s.on('close', () => this.lost(name, c));
        if (info.stamp !== this.stamp) {
            console.log(`usb: sending ${name} the current helper (${info.stamp || '?'} -> ${this.stamp})`);
            say(s, { update: { stamp: this.stamp, files: this.files } });
        }
        say(s, { welcome: { stratumPort: this.o.stratumPort, webPort: this.o.webPort, adbKey: this.o.adbKey || null } });
        this.serve('127.77.255.' + c.n, [5037], () => ({ slave: name, service: 'adb-server' }));
        console.log(`usb: slave ${name} connected from ${c.ip}`);
        this.changed();
    }
    lost(name, c) {
        clearInterval(c.timer);
        for (let s of c.streams) s.destroy();
        for (let [, p] of this.pending) if (p.conn === c) p.no(new Error('the slave disconnected'));
        if (this.slaves.get(name) !== c) return;      // it has connected again meanwhile
        this.slaves.delete(name);
        this.setPhones(name, []);
        console.log(`usb: slave ${name} disconnected`);
        this.changed();
    }

    // ---- proxy -> phone ----
    // a stream to a service on a phone ("tcp:8022"): the slave is asked, and connects back once the phone's side is open
    open(slave, serial, service) {
        return new Promise((resolve, reject) => {
            let c = this.slaves.get(slave);
            if (!c) return reject(new Error('the slave is not connected'));
            let id = crypto.randomBytes(16).toString('hex');
            let done = (fn, v) => { clearTimeout(timer); this.pending.delete(id); fn(v); };
            let timer = setTimeout(() => done(reject, new Error('no answer from the slave')), OPEN_MS);
            this.pending.set(id, { slave, conn: c, ok: s => done(resolve, s), no: e => done(reject, e) });
            say(c.sock, { open: id, serial, service });
        });
    }
    // answer on an address of this machine; target() says where a connection goes, null = nowhere right now
    serve(addr, ports, target) {
        if (this.bound.has(addr)) return;
        this.bound.add(addr);
        for (let port of ports) {
            let srv = net.createServer({ allowHalfOpen: true, pauseOnConnect: true, noDelay: true }, s => {
                s.on('error', () => {});
                let t = target(port);
                if (!t) return s.resetAndDestroy();
                this.open(t.slave, t.serial, t.service).then(d => { if (s.destroyed) return d.destroy(); join(s, d); s.resume(); }, () => s.resetAndDestroy());
            });
            srv.on('error', e => console.log(`usb: can't answer on ${addr}:${port}: ${e.message}`));
            srv.listen(port, addr);
        }
    }

    setPhones(slave, list) {
        let now = new Set();
        for (let p of Array.isArray(list) ? list.slice(0, 256) : []) {
            if (!p || typeof p.serial !== 'string' || !/^[a-z0-9][\w.:-]{0,63}$/i.test(p.serial)) continue;
            let serial = p.serial, addr;
            try { addr = this.addressOf(serial); } catch (e) { console.log(`usb: no address for ${serial}: ${e.message}`); continue; }
            now.add(serial);
            let old = this.phones.get(serial);
            let str = (v, n) => typeof v === 'string' && v ? v.slice(0, n) : null;
            this.phones.set(serial, {
                serial, slave, addr, state: str(p.state, 20) || '?', path: str(p.path, 40), model: str(p.model, 60),
                functions: str(p.functions, 60), clockOff: typeof p.clockOff === 'number' ? p.clockOff : null, error: str(p.error, 200),
                since: old && old.slave === slave && old.state === p.state ? old.since : Date.now()
            });
            this.serve(addr, this.o.phonePorts, port => {
                let q = this.phones.get(serial);
                return q && q.state === 'device' ? { slave: q.slave, serial, service: 'tcp:' + port } : null;
            });
        }
        for (let [serial, p] of this.phones) if (p.slave === slave && !now.has(serial)) this.phones.delete(serial);
        this.changed();
    }

    // tell the dashboard, at most five times a second
    changed() {
        if (this.telling) return;
        this.telling = setTimeout(() => { this.telling = null; this.emit('state', this.state()); }, 200);
    }
    state() {
        return {
            slaves: Array.from(this.slaves, ([name, c]) => ({ name, n: c.n, ip: c.ip, since: c.since, current: c.info.stamp === this.stamp, info: c.info })),
            phones: Array.from(this.phones.values())
        };
    }
}

module.exports = { Hub };

// started by lib/usb.js with the options as JSON
if (require.main === module) {
    let o = JSON.parse(process.argv[2]), file = path.join(o.dir, 'slaves.json');
    try { o.adbKey = fs.readFileSync(path.join(o.dir, 'adbkey'), 'utf8'); } catch (e) {}
    let hub = new Hub(o);
    let read = () => {
        try { hub.setSlaves(JSON.parse(fs.readFileSync(file, 'utf8'))); }
        catch (e) { if (e.code !== 'ENOENT') console.log(`usb: ${file} can't be read: ${e.message}`); else hub.setSlaves({}); }
    };
    read();
    fs.watchFile(file, { interval: 2000 }, read);     // also changed by deploy/usb-slave.js
    hub.on('state', s => { if (process.connected) process.send({ type: 'usb', state: s }); });
    process.on('disconnect', () => process.exit(0));  // the proxy is gone
    process.on('SIGINT', () => {});                   // Ctrl-C reaches the proxy too, which then disconnects
    hub.listen();
}
