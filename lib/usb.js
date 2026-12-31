// Phones on USB (settings "usb"): this proxy's side of the slave computers they are plugged into.
// The work is done by the hub, a process of its own (lib/usb_hub.js); this starts it, keeps the list of slaves
// and knows where every USB phone is.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fork, execFileSync } = require('child_process');
const { proxyHost } = require('./proxy_url.js');
const { realSerial } = require('./device_names.js');
const { Ports } = require('./usb_ports.js');

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/i;

function usbDir(config) { return path.join(path.resolve(__dirname, '..', (config.dashboard || {}).dataDir || 'data'), 'usb'); }
function slavePort(config) { return Number((config.usb || {}).port) || 8001; }

// an address that a USB phone has on this machine (127.77.x.y, see lib/usb_hub.js)
function isCable(ip) { return /^127\.77\.\d+\.\d+$/.test(ip || ''); }
// a device that only its miner has made known, through the cable: nobody has added it yet, so its board's tag is due
function onlyMined(w) { return isCable(w.ip) && !w.usbSerial && !w.lanIp && !w.manual; }
// where a phone is plugged in, from the kernel's name for the USB port ("1-4.2.3"): the board hangs on a port of
// the slave (1-4), the phone on a port of the board, through its hub chips (2.3)
function placeOf(path) {
    let m = /^(\d+-\d+)(?:\.([\d.]+))?$/.exec(path || '');
    return m ? { board: m[1], port: m[2] || null } : { board: null, port: null };
}

// ---- the slaves: data/usb/slaves.json, name -> { key, n, added } -------------------
// n is the slave's number for its address 127.77.255.n; a removed slave's number is not used again by the next one

function readSlaves(config) {
    try { return JSON.parse(fs.readFileSync(path.join(usbDir(config), 'slaves.json'), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return {}; throw new Error('data/usb/slaves.json can\'t be read: ' + e.message); }
}
function writeSlaves(config, slaves) {
    let dir = usbDir(config), f = path.join(dir, 'slaves.json');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(f + '.tmp', JSON.stringify(slaves, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(f + '.tmp', f);
}
// a new slave and the command to run on it. The command holds the slave's key: it is shown once
function addSlave(config, name) {
    name = String(name || '').trim();
    if (!NAME_RE.test(name)) return { ok: false, error: 'a name has letters, digits and dashes, at most 31' };
    let slaves = readSlaves(config);
    if (Object.keys(slaves).some(n => n.toLowerCase() === name.toLowerCase())) return { ok: false, error: `there already is a slave "${name}". Remove it first to give it a new key` };
    let used = new Set(Object.values(slaves).map(s => s.n)), n = Math.max(0, ...used) + 1;
    if (n > 254) { n = 1; while (used.has(n)) n++; }
    if (n > 254) return { ok: false, error: 'no more than 254 slaves' };
    let key = crypto.randomBytes(32).toString('hex');
    slaves[name] = { key, n, added: Date.now() };
    writeSlaves(config, slaves);
    return { ok: true, name, command: installCommand(config, name, key) };
}
function removeSlave(config, name) {
    let slaves = readSlaves(config);
    if (!Object.prototype.hasOwnProperty.call(slaves, name)) return { ok: false, error: 'no slave with that name' };
    delete slaves[name];
    writeSlaves(config, slaves);
    return { ok: true };
}
function installCommand(config, name, key) {
    let host = proxyHost(config) || '<address of this machine>';
    let from = `http://${host}:${(config.dashboard || {}).port || 8080}/slave`;
    return `curl -fsS ${from}/install.sh | sudo sh -s -- ${from} ${host}:${slavePort(config)} ${name} ${key}`;
}

// one ADB key for all slaves, separate from this machine's own, so it can be replaced without locking the proxy out
function ensureAdbKey(config) {
    let f = path.join(usbDir(config), 'adbkey');
    if (fs.existsSync(f)) return null;
    try {
        fs.mkdirSync(usbDir(config), { recursive: true, mode: 0o700 });
        execFileSync((config.adb || {}).bin || 'adb', ['keygen', f + '.new'], { timeout: 20000, stdio: 'ignore' });
        // the text after the key is what a phone shows for it
        let pub = fs.readFileSync(f + '.new.pub', 'utf8').trim().split(/\s+/)[0];
        fs.writeFileSync(f + '.pub', pub + ' verusproxy-slaves\n');
        fs.chmodSync(f + '.new', 0o600);
        fs.rmSync(f + '.new.pub');
        fs.renameSync(f + '.new', f);
        return null;
    } catch (e) { return e.code === 'ENOENT' ? 'the adb tool is not installed on this machine' : e.message; }
}
function adbPublicKey(config) {
    try { return fs.readFileSync(path.join(usbDir(config), 'adbkey.pub'), 'utf8').trim(); } catch (e) { return null; }
}

// ---- the hub ------------------------------------------------------------------------

class Usb {
    constructor(config) {
        this.config = config;
        this.on = (config.usb || {}).enabled === true;
        this.changed = [];              // called when a slave or phone comes, goes or changes
        this.gone = new Map();          // slave name -> { t, phones } since it was lost
        this.ports = new Ports(usbDir(config));
        this.take({ slaves: [], phones: [] });
        if (!this.on) return;
        let err = ensureAdbKey(config);
        if (err) console.log(`usb: no ADB key for the slaves: ${err}. Phones will not accept them`);
        this.startHub();
    }
    startHub() {
        let c = this.config, d = c.dashboard || {}, ssh = c.ssh || {};
        let ports = [Number(ssh.port) || 8022, Number(d.ccminerApiPort) || 4068];
        for (let p of Array.isArray(ssh.ports) ? ssh.ports : []) ports.push(Number(p && typeof p === 'object' ? p.port : p));
        let opts = {
            port: slavePort(c), dir: usbDir(c), slaveDir: path.join(__dirname, '..', 'slave'),
            stratumPort: Number(c.stratumPort) || 8000, webPort: Number(d.port) || 8080,
            phonePorts: Array.from(new Set(ports)).filter(p => p > 0 && p < 65536)
        };
        this.hub = fork(path.join(__dirname, 'usb_hub.js'), [JSON.stringify(opts)]);
        this.hub.on('message', m => { if (m && m.type === 'usb') this.take(m.state); });
        this.hub.on('error', e => console.log('usb: hub', e.message));
        this.hub.on('exit', code => {
            this.take({ slaves: [], phones: [] });
            console.log(`usb: the hub stopped (exit code ${code}), starting it again: USB phones reconnect`);
            setTimeout(() => this.startHub(), 2000);
        });
    }

    // what the hub knows now: { slaves, phones } as in Hub.state()
    take(state) {
        let had = this.byIp || new Map(), now = new Set(state.slaves.map(s => s.name));
        for (let s of (this.state || state).slaves) if (!now.has(s.name)) this.gone.set(s.name, { t: Date.now(), phones: Array.from(had.values()).filter(p => p.slave === s.name).length });
        for (let n of now) this.gone.delete(n);
        this.state = state;
        this.byIp = new Map();
        this.bySerial = new Map();
        let slaves = new Map(state.slaves.map(s => [s.name, s]));
        for (let p of state.phones) {
            let s = slaves.get(p.slave);
            if (!s) continue;
            p = Object.assign({}, p, placeOf(p.path), { server: '127.77.255.' + s.n, adb: s.info.adb || null });
            this.byIp.set(p.addr, p);
            this.bySerial.set(realSerial(p.serial) || p.serial, p);
        }
        let up = this.ports.run && slaves.get(this.ports.run.slave);
        this.ports.now(Array.from(this.byIp.values()), up ? up.since : 0);
        for (let fn of this.changed) fn();
    }
    // the plugged-in phone with this address, or this serial number; null = none
    at(ip) { return this.byIp.get(ip) || null; }
    find(serial) { return serial ? this.bySerial.get(realSerial(serial) || serial) || null : null; }
    // of a device in the list: usbSerial is what its USB port says, inv.serial what Android says
    of(w) { return this.on && w ? this.find(w.usbSerial) || this.find(w.inv && w.inv.serial) : null; }
    // for the page: the slave, the board and the port, with the port's number when the board has been numbered
    place(p) {
        let n = this.ports.numberOf(p.slave, p.board, p.port), boards = new Set();
        for (let o of this.byIp.values()) if (o.slave === p.slave) boards.add(o.board);
        return { slave: p.slave, board: p.board, port: p.port, no: n ? n.no : null, of: n ? n.of : null, only: boards.size < 2 };
    }
    // the tag that phones on a board get when they are added (usb.boards)
    boardTag(p) { let b = ((this.config.usb || {}).boards || {})[p.slave + '/' + p.board]; return (b && b.tag) || null; }

    // the slaves that should be there, for the dashboard
    slaves() {
        let known, error = null;
        try { known = readSlaves(this.config); } catch (e) { known = {}; error = e.message; }
        let up = new Map(this.state.slaves.map(s => [s.name, s]));
        let list = Object.keys(known).map(name => {
            let s = up.get(name), g = this.gone.get(name), mine = this.state.phones.filter(p => p.slave === name);
            return {
                name, added: known[name].added, connected: !!s, ip: s ? s.ip : null, since: s ? s.since : null, current: s ? s.current : null,
                lost: g || null, os: (s && s.info.os) || null, adb: (s && s.info.adb) || null, usb: (s && s.info.usb) || null,
                numbered: !!this.ports.maps['*'] || mine.some(p => { let q = this.byIp.get(p.addr); return q && this.ports.numberOf(name, q.board, q.port); }),
                phones: mine.length, ready: mine.filter(p => p.state === 'device').length
            };
        });
        return { on: this.on, port: slavePort(this.config), error, slaves: list.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })) };
    }
}

module.exports = { Usb, isCable, onlyMined, placeOf, readSlaves, addSlave, removeSlave, installCommand, adbPublicKey, ensureAdbKey, slavePort, usbDir };
