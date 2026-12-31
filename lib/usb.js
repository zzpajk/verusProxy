// Phones on USB (settings "usb"): this proxy's side of the slave computers they are plugged into.
// The work is done by the hub, a process of its own (lib/usb_hub.js); this starts it, keeps the list of slaves
// and knows where every USB phone is.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fork, execFileSync } = require('child_process');
const { proxyHost } = require('./proxy_url.js');

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/i;

function usbDir(config) { return path.join(path.resolve(__dirname, '..', (config.dashboard || {}).dataDir || 'data'), 'usb'); }
function slavePort(config) { return Number((config.usb || {}).port) || 8001; }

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
        this.state = { slaves: [], phones: [] };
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
        this.hub.on('message', m => { if (m && m.type === 'usb') this.state = m.state; });
        this.hub.on('error', e => console.log('usb: hub', e.message));
        this.hub.on('exit', code => {
            this.state = { slaves: [], phones: [] };
            console.log(`usb: the hub stopped (exit code ${code}), starting it again: USB phones reconnect`);
            setTimeout(() => this.startHub(), 2000);
        });
    }
}

module.exports = { Usb, readSlaves, addSlave, removeSlave, installCommand, adbPublicKey, ensureAdbKey, slavePort, usbDir };
