// Device registry (runs in the cluster master): keeps track of every phone's connections
// (ADB over WiFi, Termux SSH, UserLAnd SSH), reads its inventory over ADB, finds phones
// on the network and onboards USB-connected ones. Device facts are stored on the device
// records in stats (data/stats.json), so they survive restarts.

const net = require('net');
const os = require('os');
const { Adb, foldLive, foldCounter, foldPower, parseKv } = require('./adb.js');
const { cleanName, realSerial, samePhone, identOf, findPhone, betterName, nameProblem, suggestName } = require('./device_names.js');
const { isCable, onlyMined } = require('./usb.js');

const MINUTE = 60000;

// 'open', 'refused' (something is there, but not listening) or 'silent' (no answer, or no such host)
function tcpProbe(host, port, timeoutMs) {
    return new Promise(resolve => {
        let sock = net.createConnection({ host, port });
        let done = false;
        let finish = (r) => { if (done) return; done = true; try { sock.destroy(); } catch (e) {} resolve(r); };
        sock.setTimeout(timeoutMs || 2500);
        sock.on('connect', () => finish('open'));
        sock.on('timeout', () => finish('silent'));
        sock.on('error', (e) => finish(e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET' ? 'refused' : 'silent'));
    });
}
async function tcpOpen(host, port, timeoutMs) {
    if (!isCable(host)) return await tcpProbe(host, port, timeoutMs) === 'open';
    // a phone on a USB slave: this machine always accepts and hangs up when nothing listens on the phone. So it is
    // open when it says something (SSH does at once) or is still there after the time
    return new Promise(resolve => {
        let sock = net.createConnection({ host, port }), finish = (r) => { sock.destroy(); resolve(r); };
        sock.setTimeout(timeoutMs || 2500, () => finish(!sock.connecting));
        sock.on('data', () => finish(true));
        sock.on('error', () => finish(false));
        sock.on('close', () => finish(false));
    });
}

// run fn over items with at most n at a time
async function pool(items, n, fn) {
    let i = 0;
    let worker = async () => { while (i < items.length) { let it = items[i++]; try { await fn(it); } catch (e) {} } };
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

// only local network addresses are ever probed or connected to (a miner could connect from anywhere)
function isLan(ip) {
    let m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip || '');
    if (!m) return false;
    let [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

class Registry {
    // usb: lib/usb.js, for the phones on slave computers
    constructor(config, stats, usb) {
        this.stats = stats;
        this.config = config;
        this.adb = new Adb(config);
        this.cables = stats.usb = this.adb.usb = usb && usb.on ? usb : null;
        if (this.cables) this.cables.changed.push(() => this.cableChanged());
        this.authConfigured = !!(config.dashboard || {}).auth;
        let ssh = config.ssh || {};
        // the SSH ports to check per device: Termux (ssh.port) plus ssh.ports (e.g. UserLAnd 2022)
        let ports = [{ port: Number(ssh.port) || 8022, name: 'Termux' }];
        for (let e of Array.isArray(ssh.ports) ? ssh.ports : []) {
            let o = typeof e === 'object' && e ? e : { port: e };
            let p = Number(o.port);
            if (!(p > 0 && p < 65536)) continue;
            let have = ports.find(x => x.port === p);
            if (have) { if (o.name) have.name = String(o.name).slice(0, 30); }
            else ports.push({ port: p, name: o.name ? String(o.name).slice(0, 30) : 'SSH ' + p });
        }
        this.sshPorts = ports;
        this.usb = [];
        this.lastScan = null;
        this.busy = new Set();     // device names with an inventory read in progress
        if (this.adb.cfg.enabled) {
            this.adb.checkVersion().then(v => console.log(v ? `registry: adb ${v}` : 'registry: adb not found - install it on the proxy machine (sudo apt install adb)'));
        }
        setTimeout(() => this.cycle(), 10000).unref();
        setInterval(() => this.cycle(), MINUTE).unref();
        this.cableChanged();
    }

    // phones on USB slaves: a known one gets its address over the cable, and its address in the network back when
    // the cable is gone. A new one goes to onNewPhone (lib/enroll.js), once each time it is plugged in
    cableChanged() {
        let known = new Set(), moved = false, offered = this.offered = this.offered || new Map();
        for (let [, w] of this.stats.workers) {
            let p = this.cables && this.cables.of(w);
            if (p && !onlyMined(w)) known.add(p.serial);
            let ip = p && (p.state === 'device' || !w.lanIp && !w.ip) ? p.addr : isCable(w.ip) ? w.lanIp : null;
            if (!ip || w.ip === ip) continue;
            this.stats.setIp(w, ip);
            moved = true;
        }
        if (!this.cables) return;
        for (let p of this.cables.byIp.values()) {
            if (known.has(p.serial) || p.state !== 'device' || !this.onNewPhone || this.adbDisabledReason()) continue;
            let o = offered.get(p.serial);
            if (o && (o.busy || o.done === p.since || Date.now() - o.t < MINUTE)) continue;
            // its miner needs a few seconds to log in, and a phone that mines keeps the name it has there
            let wait = p.since + 20000 - Date.now();
            if (wait > 0) { if (!this.later) this.later = setTimeout(() => { this.later = null; this.cableChanged(); }, wait + 200); continue; }
            o = { busy: true, t: Date.now(), done: o ? o.done : 0 };
            offered.set(p.serial, o);
            this.onNewPhone(p).then(r => { o.error = r.ok ? null : r.error; if (r.ok) o.done = p.since; }, e => { o.error = e.message; }).then(() => { o.busy = false; });
        }
        // look at the phones that came or went soon, not only with the next minute
        if (moved && !this.soon) this.soon = setTimeout(() => { this.soon = null; this.cycle(); }, 5000);
    }

    // why ADB features can't be used right now (null = they can)
    adbDisabledReason() {
        if (!this.adb.cfg.enabled) return 'ADB is off. Set "adb": { "enabled": true } in config.local.json and restart.';
        if (!this.authConfigured) return 'ADB needs a dashboard login: set dashboard.auth ("user:password") in config.local.json and restart.';
        if (this.adb.missing) return 'The `adb` tool is not installed on the proxy machine (Debian/Raspberry Pi OS: sudo apt install adb), then restart the proxy.';
        return null;
    }

    info() {
        return {
            adb: { enabled: !this.adbDisabledReason(), reason: this.adbDisabledReason(), version: this.adb.version, port: this.adb.cfg.port, liveEveryMin: this.adb.cfg.liveEveryMin, inventoryEveryMin: this.adb.cfg.inventoryEveryMin },
            sshPorts: this.sshPorts,
            // USB phones; "registered" when the same phone is already in the list (by serial number)
            usb: this.usb.map(u => Object.assign({}, u, { registered: this.registeredAs(u.serial), suggestedName: this.nameFor(u, this.usb.filter(o => o !== u)) })),
            lastScan: this.lastScan,
            scanning: this.scanning ? this.progress : null,
            // phones on USB slaves that are not in the list: their key is missing, or they were removed from it
            cable: this.cables ? this.newOnCable().map(p => ({
                ...this.cables.place(p), serial: p.serial, ip: p.addr, state: p.state, model: p.model,
                msg: this.adb.cableState(p.addr).msg || ((this.offered.get(p.serial) || {}).error || null), suggestedName: this.nameFor(p)
            })) : []
        };
    }

    // phones plugged into USB slaves that are no device in the list
    newOnCable() {
        let known = new Set();
        for (let [, w] of this.stats.workers) known.add(this.cables.of(w));
        return Array.from(this.cables.byIp.values()).filter(p => !known.has(p));
    }

    registeredAs(serial) {
        let have = findPhone(this.stats.workers, { serial })[0];
        return have ? have[0] : null;
    }

    // a name for a new phone that no known phone has, nor any of `others` (found at the same time)
    nameFor(phone, others) {
        let list = Array.from(this.stats.workers).map(([name, w]) => ({ name, serial: w.serial || (w.inv && w.inv.serial) })).concat((others || []).map(o => ({ name: o.suggestedName || null, serial: o.serial })));
        let used = new Set((others || []).map(o => o.suggestedName).filter(Boolean));
        return suggestName(phone, list, n => used.has(n) || this.stats.workers.has(n), ((this.config.farm || {}).defaults || {}).workerName);
    }

    // who is the phone at this address? Asked over ADB; {} when it doesn't say
    async identify(ip) {
        if (this.adbDisabledReason() || !await tcpOpen(ip, this.adb.cfg.port, 2000)) return {};
        let c = await this.adb.connect(ip);
        return c.ok ? this.readIds(c.serial) : {};
    }
    async readIds(adbSerial) {
        let r = await this.adb.shell(adbSerial, 'echo "aid=$(settings get secure android_id)"; echo "sn=$(getprop ro.serialno)"; echo "make=$(getprop ro.product.manufacturer)"; echo "model=$(getprop ro.product.model)"; echo "mkt=$(getprop ro.product.marketname)"; echo "kind=$(getprop ro.build.characteristics)"', { timeoutMs: 10000 });
        let kv = parseKv(r.out);
        return { androidId: kv.aid || null, serial: kv.sn || null, make: kv.make || null, model: kv.model || null, marketName: kv.mkt || null, kind: (/\b(tv|watch|automotive)\b/.exec(kv.kind || '') || [null])[0] };
    }

    // the identity a phone gave, without a serial number that is known to be on several phones
    identity(ids) {
        let sn = realSerial(ids.serial);
        let shared = sn && Array.from(this.stats.workers.values()).some(w => w.serialShared && realSerial(w.serial || (w.inv && w.inv.serial)) === sn);
        return { serial: shared ? null : sn, androidId: ids.androidId || null };
    }

    // The phone at `ip` has said who it is, while its address belonged to the device `name`. Returns the device it
    // really is: the same one, the one it was merged into, or null when another phone is there now.
    settle(name, ip, ids) {
        let w = this.stats.workers.get(name);
        if (!w || w.ip !== ip || !(realSerial(ids.serial) || ids.androidId)) return w || null;
        let id = this.identity(ids), cable = isCable(ip);
        if (samePhone(identOf(w), id) === false) {
            if (cable) return null;
            return this.otherPhone(name, w, ip, ids, id);
        }
        if (ids.serial) w.serial = ids.serial;
        if (ids.androidId) w.androidId = ids.androidId;
        if (!id.serial && realSerial(ids.serial)) w.serialShared = true;
        w.idIp = ip; w.idTs = Date.now();
        for (let [n, o] of findPhone(this.stats.workers, id)) {
            if (o === w) continue;
            let [a, b] = [identOf(o).androidId, identOf(w).androidId];
            // both here at the same moment, at two addresses and with two Android IDs: two phones with one serial number
            let here = o.ip && o.ip !== ip && o.idIp === o.ip && o.conn && o.conn.adb && o.conn.adb.state === 'device' && Date.now() - o.conn.adb.ts < 3 * MINUTE;
            if (here && a && b && a !== b) { o.serialShared = w.serialShared = true; console.log(`registry: ${n} and ${w.name} have the same serial number but are two phones`); continue; }
            if (this.mayMerge && !(this.mayMerge(n) && this.mayMerge(w.name))) { w.idIp = null; continue; }      // being set up: again in a minute
            let keep = betterName([n, o], [w.name, w], ((this.config.farm || {}).defaults || {}).workerName);
            this.stats.merge(keep === n ? w.name : n, keep);
            w = this.stats.workers.get(keep);
        }
        return w;
    }

    // another phone has the address of the device `name`. That device keeps its identity and loses the address; a miner
    // that logs in from there belongs to the phone that is there
    otherPhone(name, w, ip, ids, id) {
        let conns = this.stats.liveConns ? this.stats.liveConns().filter(c => c.rec === name) : [];
        let here = Array.from(new Set(conns.filter(c => c.ip === ip).map(c => c.worker))), else_ = conns.find(c => c.ip !== ip);
        let have = findPhone(this.stats.workers, id)[0];
        console.log(`registry: ${ip} is not ${name} any more but ${have ? have[0] : 'another phone'}`);
        Object.assign(w, { ip: else_ ? else_.ip : null, idIp: null, conn: null, live: null, reach: null, adbTemp: null, powerWarn: null, apiErr: null });
        if (w.manualIp === ip) w.manualIp = null;
        if (w.lanIp === ip) w.lanIp = null;
        if (w.logins) w.logins = w.logins.filter(n => !here.includes(n));
        let now = have && have[1];
        // it mines but is not in the list: it gets a device of its own, as every miner does
        if (!now && here.length) now = this.stats.worker(this.nameFor(Object.assign({ ip }, ids)));
        if (now) {
            this.stats.setIp(now, ip);
            if (now.manual) now.manualIp = ip;
            if (ids.serial) now.serial = ids.serial;
            if (ids.androidId) now.androidId = ids.androidId;
            now.idIp = now.ip; now.idTs = Date.now();
            let logins = Array.from(new Set((now.logins || []).concat(here))).filter(n => n !== now.name).slice(-5);
            if (logins.length) now.logins = logins;
        }
        if (conns.length) this.stats.liveConns();
        this.stats.save();
        return null;
    }

    // devices worth checking: anything with an address that was seen in the last 7 days, or added by hand
    candidates() {
        let out = [];
        let t = Date.now();
        for (let [name, w] of this.stats.workers) {
            if (!w.ip || !isLan(w.ip)) continue;
            let seen = Math.max(w.lastSeen || 0, w.reach && w.reach.ok ? w.reach.ts : 0, w.invTs || 0, w.live ? w.live.ts : 0);
            if (w.manual || t - seen < 7 * 24 * 60 * MINUTE) out.push([name, w]);
        }
        return out;
    }

    // every minute: which ports answer, keep ADB connected, the light reading, device info when it is time
    async cycle() {
        if (this.cycling) return;
        this.cycling = true;
        try {
            this.cableChanged();      // also tries phones again that could not be added
            let list = this.candidates();
            let adbOn = !this.adbDisabledReason();
            await pool(list, 24, ([, w]) => this.probePorts(w, false));
            if (adbOn) {
                // one `adb devices` per server tells which phones are still connected: only the others
                // need `adb connect` (at hundreds of phones that saves hundreds of adb runs a minute)
                let d = await this.adb.devices();
                let up = new Set(d.ok ? d.list.filter(x => !x.usb && x.state === 'device').map(x => x.serial) : []);
                if (d.ok) this.usb = d.list.filter(x => x.usb);
                let { liveEveryMin, tempEveryMin, powerEveryMin } = this.adb.cfg;
                let infoLeft = 12;      // device info is the heavy one: after a power cut not all phones at once
                await pool(list.filter(([, w]) => w.conn && w.conn.adbPort), this.adb.cfg.parallel, async ([name, w]) => {
                    let serial = this.adb.serial(w.ip);
                    let c = up.has(serial) ? { ok: true, state: 'device', msg: null, serial } : await this.adb.connect(w.ip);
                    w.conn.adb = { state: c.state, msg: c.msg || null, ts: Date.now() };
                    if (!c.ok) return;
                    // a new address or a new connection: is it still the same phone?
                    if (w.idIp !== w.ip || (!isCable(w.ip) && !up.has(serial))) {
                        let ip = w.ip, is = this.settle(name, ip, await this.readIds(serial));
                        if (is !== w) return;       // merged, or another phone: its own turn comes with the next check
                        name = w.name;
                    }
                    // cycles are a minute apart, give or take: half a minute early is on time
                    let due = (min, ok, err) => min > 0 && Date.now() - Math.max(ok ? ok.ts : 0, err ? err.ts : 0) >= (min - 0.5) * MINUTE;
                    if (due(liveEveryMin, w.live, w.liveErr)) await this.readLive(w);
                    if (infoLeft > 0 && this.infoDue(w)) { infoLeft--; await this.readInventory(name); }
                    // the older, heavier reads, only for what the light reading does not find on this phone
                    let has = liveEveryMin && w.live && Date.now() - w.live.ts < 30 * MINUTE ? w.live : {};
                    if (has.temp == null && due(tempEveryMin, w.adbTemp, w.adbTempErr)) await this.readTemp(w);
                    if (!has.counter && due(powerEveryMin, w.powerWarn, w.powerWarnErr)) await this.readPower(w);
                });
            }
        } catch (e) {
            console.log('registry: check failed', e.message);
        }
        this.cycling = false;
        this.lookForMissing();
    }

    // a known phone that does not answer at its address may have a new one: every autoScanMin, look for it on the
    // network and take the new address over. Phones that are not in the list are not added
    async lookForMissing() {
        let every = this.adb.cfg.autoScanMin, t = Date.now();
        if (!every || this.scanning || this.adbDisabledReason() || t - Math.max(this.autoScanAt || 0, this.lastScan ? this.lastScan.t : 0) < every * MINUTE) return;
        let missing = Array.from(this.stats.workers.values()).some(w => { let id = identOf(w); return (id.serial || id.androidId) && !(w.conn && w.conn.adb && w.conn.adb.state === 'device'); });
        if (!missing) return;
        this.autoScanAt = t;
        try {
            await this.scan();
            for (let f of this.lastScan.found) if (f.moved) await this.checkOne(f.knownAs);
        } catch (e) { console.log('registry: looking for missing phones failed', e.message); }
    }

    // is it time to read the device info again?
    infoDue(w) {
        let t = Date.now(), age = t - (w.invTs || 0);
        if (w.invErrTs && t - w.invErrTs < 10 * MINUTE) return false;
        if (age > this.adb.cfg.inventoryEveryMin * MINUTE) return true;
        // restarted since then: things may have changed. Once it has been up for 5 minutes, so that root answers
        let boot = w.live ? w.live.bootAt : 0;
        if (boot > w.invTs && t - boot > 5 * MINUTE) return true;
        // still being set up (no Termux, or Shell not allowed root): every hour
        let inv = w.inv || {};
        return age > 60 * MINUTE && !(inv.termux && inv.root && inv.root.adbGranted);
    }

    // which of the device's SSH ports and its ADB port answer. The phone's sshd starts a program for every
    // SSH check, so while ADB is up the SSH ports are checked every sshEveryMin only (all: check them now)
    async probePorts(w, all) {
        let c = w.conn || {}, cable = isCable(w.ip), plugged = cable && !!(this.cables && this.cables.at(w.ip));
        let sshDue = all || !c.ports || !(c.adb && c.adb.state === 'device') || Date.now() - (c.portsTs || 0) >= (this.adb.cfg.sshEveryMin - 0.5) * MINUTE;
        let probeSsh = async () => {
            let ports = {};
            await Promise.all(this.sshPorts.map(async p => { ports[p.port] = await tcpOpen(w.ip, p.port, 2000); }));
            return { ports, portsTs: Date.now() };
        };
        let [adbOpen, ssh] = await Promise.all([cable ? plugged : tcpOpen(w.ip, this.adb.cfg.port, 2000), sshDue ? probeSsh() : null]);
        if (!adbOpen && !ssh) ssh = await probeSsh();
        w.conn = Object.assign({}, w.conn, ssh, { adbPort: adbOpen, ts: Date.now() });
        if (!adbOpen) w.conn.adb = { state: 'closed', msg: cable ? 'Not plugged into a USB slave' : 'ADB port ' + this.adb.cfg.port + ' not open', ts: Date.now() };
        if (w.manual) w.reach = { ok: adbOpen || Object.values(w.conn.ports).some(Boolean), ts: Date.now() };
    }

    // full check of one device right away (e.g. just added): ports, ADB, device info
    async checkOne(name) {
        let w = this.stats.workers.get(name);
        if (!w || !w.ip || !isLan(w.ip)) return;
        await this.probePorts(w, true);
        if (this.adbDisabledReason() || !w.conn.adbPort) return;
        let c = await this.adb.connect(w.ip);
        w.conn.adb = { state: c.state, msg: c.msg || null, ts: Date.now() };
        let r = c.ok ? await this.readInventory(name) : null;
        if (r && r.ok) w = this.stats.workers.get(r.name) || w;
        if (r && w.ip && this.adb.cfg.liveEveryMin) await this.readLive(w);
        this.stats.save();
    }

    // the light reading: temperature, low-voltage counter, charger, battery, heat limit, clocks, uptime
    async readLive(w) {
        let r = await this.adb.live(this.adb.serial(w.ip)), t = Date.now();
        if (!r.ok) { w.liveErr = { ts: t, error: r.error }; return; }
        w.live = foldLive(w.live, r, t);
        w.liveErr = null;
        if (w.live.temp !== null) { w.adbTemp = { ts: t, temp: w.live.temp, source: 'thermal zone ' + w.live.zone }; w.adbTempErr = null; }
        if (w.live.counter) { w.powerWarn = foldCounter(w.powerWarn, r, t); w.powerWarnErr = null; }
    }

    // CPU temperature over ADB (as the shell user; through su if that finds nothing and ADB has root)
    async readTemp(w) {
        let serial = this.adb.serial(w.ip);
        let r = await this.adb.cpuTemp(serial, false);
        if (!r.ok && w.inv && w.inv.root && w.inv.root.adbGranted) r = await this.adb.cpuTemp(serial, true);
        if (r.ok) w.adbTemp = { ts: Date.now(), temp: r.temp, source: r.source };
        else w.adbTempErr = { ts: Date.now(), error: r.error || 'no CPU sensor readable' + (w.inv && w.inv.root && w.inv.root.su && !w.inv.root.adbGranted ? ' (grant root to Shell in Magisk to read it)' : '') };
    }

    // power warnings (SMPL_WARN: supply voltage sagging) from the kernel log; root where ADB has it
    async readPower(w) {
        let serial = this.adb.serial(w.ip);
        let root = !!(w.inv && w.inv.root && w.inv.root.adbGranted);
        let r = await this.adb.powerWarnings(serial, root);
        if (r.ok) { w.powerWarn = foldPower(w.powerWarn, r, Date.now()); w.powerWarnErr = null; }
        else w.powerWarnErr = { ts: Date.now(), error: r.error + (!root ? ' (needs root over ADB)' : '') };
    }

    async readInventory(name) {
        let w = this.stats.workers.get(name);
        if (!w || !w.ip || this.busy.has(name)) return { ok: false, error: 'busy or unknown device' };
        this.busy.add(name);
        try {
            let ip = w.ip, r = await this.adb.inventory(this.adb.serial(ip));
            if (!r.ok) { w.invError = r.error; w.invErrTs = Date.now(); return r; }
            if (w.ip !== ip) return { ok: false, error: 'its address changed meanwhile: try again' };
            w = this.settle(w.name || name, ip, r.facts);
            if (!w) return { ok: false, error: 'another phone is at ' + ip + ' now' };
            w.inv = r.facts;
            w.invTs = Date.now();
            w.invError = w.invErrTs = null;
            return { ok: true, name: w.name };
        } finally {
            this.busy.delete(name);
        }
    }

    // ---- actions --------------------------------------------------------------
    async refresh(names) {
        let reason = this.adbDisabledReason();
        if (reason) return { ok: false, error: reason };
        let results = [];
        await pool(names, this.adb.cfg.parallel, async (name) => {
            let w = this.stats.workers.get(name);
            if (!w || !w.ip) return results.push({ name, ok: false, error: 'no address known for this device' });
            if (!isLan(w.ip)) return results.push({ name, ok: false, error: w.ip + ' is not a local network address' });
            await this.probePorts(w, true);
            let c = await this.adb.connect(w.ip);
            w.conn.adb = { state: c.state, msg: c.msg || null, ts: Date.now() };
            if (!c.ok) return results.push({ name, ok: false, error: c.msg });
            let r = await this.readInventory(name);
            if (r.ok) w = this.stats.workers.get(r.name) || w;
            if (w.ip && this.adb.cfg.liveEveryMin) await this.readLive(w);
            results.push(Object.assign({}, r, { name }));
        });
        this.stats.save();
        return { ok: results.some(r => r.ok), results };
    }

    // device info at most `min` minutes old, for a plan that is made from it (only while ADB is up)
    async freshen(name, min) {
        let w = this.stats.workers.get(name);
        if (w && w.conn && w.conn.adb && w.conn.adb.state === 'device' && Date.now() - (w.invTs || 0) > min * MINUTE) await this.refresh([name]);
    }

    async reconnect(name) {
        let reason = this.adbDisabledReason();
        if (reason) return { ok: false, error: reason };
        let w = this.stats.workers.get(name);
        if (!w || !w.ip) return { ok: false, error: 'no address known for this device' };
        if (!isLan(w.ip)) return { ok: false, error: w.ip + ' is not a local network address' };
        let serial = this.adb.serial(w.ip);
        await this.adb.disconnect(serial);
        let c = await this.adb.connect(w.ip);
        w.conn = Object.assign({}, w.conn, { adb: { state: c.state, msg: c.msg || null, ts: Date.now() } });
        return { ok: c.ok, state: c.state, error: c.ok ? null : c.msg };
    }

    async reboot(name, by) {
        let reason = this.adbDisabledReason();
        if (reason) return { ok: false, error: reason };
        let w = this.stats.workers.get(name);
        if (!w || !w.ip) return { ok: false, error: 'no address known for this device' };
        if (!isLan(w.ip)) return { ok: false, error: w.ip + ' is not a local network address' };
        let c = await this.adb.connect(w.ip);
        if (!c.ok) return { ok: false, error: c.msg };
        let r = await this.adb.reboot(this.adb.serial(w.ip));
        console.log(`registry: reboot ${name} (${w.ip}) by ${by || '?'}: ${r.ok ? 'sent' : r.error}`);
        return r;
    }

    setNotes(name, notes) {
        let w = this.stats.workers.get(name);
        if (!w) return { ok: false, error: 'unknown device' };
        w.notes = String(notes || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, 500);
        this.stats.save();
        return { ok: true };
    }

    // a display name for the dashboard only: the miner keeps logging in under its worker name
    setLabel(name, label) {
        let w = this.stats.workers.get(name);
        if (!w) return { ok: false, error: 'unknown device' };
        label = String(label || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
        if (label && label !== name) {
            for (let [n, o] of this.stats.workers) if (n !== name && (o.label === label || (n === label && !o.label))) return { ok: false, error: '"' + label + '" is already the name of ' + n };
        }
        if (label && label !== name) w.label = label; else delete w.label;
        this.stats.save();
        return { ok: true, label: w.label || null };
    }

    // ---- finding phones -------------------------------------------------------
    // the proxy machine's own LAN /24 networks (or adb.scan from the settings)
    scanRanges() {
        if (this.adb.cfg.scan.length) return this.adb.cfg.scan;
        let out = [];
        for (let addrs of Object.values(os.networkInterfaces())) {
            for (let a of addrs || []) {
                if (a.family !== 'IPv4' && a.family !== 4) continue;
                if (a.internal) continue;
                let o = a.address.split('.').map(Number);
                let lan = o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168);
                if (lan) out.push(o.slice(0, 3).join('.') + '.0/24');
            }
        }
        return Array.from(new Set(out));
    }

    // look for phones with ADB open on the network; known ones get their address updated.
    // opts.keepAddresses: leave the addresses alone and only say which changed (pending), for updateAddresses().
    // A second click while a scan runs waits for that one
    async scan(opts) {
        let reason = this.adbDisabledReason();
        if (reason) return { ok: false, error: reason };
        if (!this.scanning) {
            this.progress = { phase: 'looking', pass: 1, passes: 1, done: 0, total: 0, open: 0 };
            this.scanning = this.scanNow().finally(() => { this.scanning = null; });
        }
        let r = await this.scanning;
        if (r.ok && !(opts && opts.keepAddresses)) this.updateAddresses();
        return r;
    }

    // known phones that the last scan found at a new address: take it over (ips: only these)
    updateAddresses(ips) {
        let results = [];
        for (let f of (this.lastScan && this.lastScan.found) || []) {
            if (!f.pending || (ips && !ips.includes(f.ip))) continue;
            let w = this.stats.workers.get(f.knownAs);
            let old = w && (isCable(w.ip) ? w.lanIp : w.ip);
            if (!w || samePhone(identOf(w), f) === false) { results.push({ ip: f.ip, name: f.knownAs, ok: false, error: 'not in the list any more: scan again' }); continue; }
            console.log(`registry: ${f.knownAs} moved ${old} -> ${f.ip}`);
            this.stats.setIp(w, f.ip); if (w.manual) w.manualIp = f.ip;
            w.reach = { ok: true, ts: Date.now() };       // the scan just talked to it: check it again from now on
            f.pending = false; f.moved = true;
            results.push({ ip: f.ip, name: f.knownAs, ok: true });
        }
        if (results.some(r => r.ok)) this.stats.save();
        return { ok: results.some(r => r.ok), updated: results.filter(r => r.ok).length, results };
    }

    // a phone was added or got this address some other way: the last scan's list knows it from now on
    noteAdded(name, ip) {
        let f = ((this.lastScan && this.lastScan.found) || []).find(x => x.ip === ip);
        if (f) Object.assign(f, { knownAs: name, pending: false });
    }

    // which of the hosts have the ADB port open. A phone whose screen is off lets its WiFi sleep and may need
    // seconds for its first answer: silent addresses are tried again after all have had their turn. One that
    // refused is awake and has no ADB there: not tried again
    async findOpen(hosts) {
        let { port, scanTimeoutSec, scanRetries } = this.adb.cfg;
        let open = [], refused = 0, left = hosts;
        for (let pass = 0; pass <= scanRetries && left.length; pass++) {
            let silent = [], at = this.progress = { phase: 'looking', pass: pass + 1, passes: scanRetries + 1, done: 0, total: left.length, open: open.length };
            await pool(left, 64, async (h) => {
                let r = await tcpProbe(h, port, scanTimeoutSec * 1000);
                if (r === 'open') open.push(h); else if (r === 'refused') refused++; else silent.push(h);
                at.done++; at.open = open.length;
            });
            left = silent;
        }
        return { open, refused };
    }

    async scanNow() {
        let started = Date.now();
        let hosts = [];
        for (let r of this.scanRanges()) {
            let m = /^(\d+)\.(\d+)\.(\d+)\.0\/24$/.exec(r.trim());
            if (!m) continue;
            for (let i = 1; i < 255; i++) hosts.push(`${m[1]}.${m[2]}.${m[3]}.${i}`);
        }
        if (!hosts.length) return { ok: false, error: 'No local network to scan; set adb.scan, e.g. ["192.168.1.0/24"]' };
        // phones on USB are otherwise looked for once a minute only
        let [{ open, refused }, d] = await Promise.all([this.findOpen(hosts), this.adb.devices()]);
        if (d.ok) this.usb = d.list.filter(x => x.usb);
        let found = [];
        let byIp = new Map();
        for (let [n, w] of this.stats.workers) {
            let ip = isCable(w.ip) ? w.lanIp : w.ip;      // a phone on a USB slave may also be found on WiFi
            if (ip) byIp.set(ip, n);
        }
        let at = this.progress = { phase: 'reading', done: 0, total: open.length, open: open.length };
        await pool(open, this.adb.cfg.parallel, async (ip) => {
            let c = await this.adb.connect(ip);
            let e = { ip, state: c.state, msg: c.msg || null, knownAs: null, moved: false };
            if (c.ok) {
                Object.assign(e, await this.readIds(c.serial));
                let known = this.knownAs(e, ip);
                if (known) {
                    let w = this.stats.workers.get(known), old = isCable(w.ip) ? w.lanIp : w.ip;
                    if (old !== ip) { e.pending = true; e.oldIp = old || null; }
                    e.knownAs = known;
                }
            }
            // a new phone may have got the old address of one that is away: then it is not that one
            if (!e.knownAs && byIp.has(ip) && samePhone(identOf(this.stats.workers.get(byIp.get(ip))), e) !== false) e.knownAs = byIp.get(ip);
            found.push(e);
            at.done++;
        });
        found.sort((a, b) => a.ip.split('.').map(Number).reduce((x, y) => x * 256 + y) - b.ip.split('.').map(Number).reduce((x, y) => x * 256 + y));
        for (let e of found) e.suggestedName = e.knownAs || this.nameFor(e, found.filter(o => o !== e));
        this.lastScan = { t: Date.now(), ranges: this.scanRanges(), scanned: hosts.length, found };
        console.log(`registry: scan ${this.lastScan.ranges.join(', ')}: ${open.length + refused} of ${hosts.length} addresses answered, ${found.length} with ADB open (${found.filter(f => !f.knownAs).length} new), ${((Date.now() - started) / 1000).toFixed(1)} s`);
        return Object.assign({ ok: true }, this.lastScan);
    }

    // the device that is the phone `ids`, or null. Listed twice: the one that has this address already
    knownAs(ids, ip) {
        let have = findPhone(this.stats.workers, this.identity(ids));
        let d = have.find(([, w]) => w.ip === ip || w.lanIp === ip) || have[0];
        return d ? d[0] : null;
    }

    // the phone at `ip` is already in the list, as `name`: it gets this address instead of a second device
    takeAddress(name, ip, ids) {
        let w = this.stats.workers.get(name);
        this.stats.setIp(w, ip);
        if (w.manual) w.manualIp = ip;
        if (ids.serial && !w.serial) w.serial = ids.serial;
        w.reach = { ok: true, ts: Date.now() };
        this.noteAdded(name, ip);
        this.stats.save();
    }

    // USB phone -> WiFi ADB, then add it to the registry under `name`
    async usbEnable(serial, name) {
        let reason = this.adbDisabledReason();
        if (reason) return { ok: false, error: reason };
        if (!this.usb.some(u => u.serial === serial)) {
            let d = await this.adb.devices();
            if (d.ok) this.usb = d.list.filter(x => x.usb);
            if (!this.usb.some(u => u.serial === serial)) return { ok: false, error: 'That USB device is not connected any more.' };
        }
        let u = this.usb.find(x => x.serial === serial);
        if (u.state !== 'device') return { ok: false, error: u.state === 'unauthorized' ? 'Accept "Allow USB debugging" on the phone first.' : 'USB device is ' + u.state };
        // before anything changes on the phone
        name = this.registeredAs(serial) || cleanName(name) || this.nameFor(u, this.usb.filter(o => o !== u));
        let taken = nameProblem(this.stats, name, null, { serial });
        if (taken) return { ok: false, error: taken };
        let r = await this.adb.enableTcp(serial);
        if (!r.ok) return { ok: false, error: r.msg || r.error };
        this.stats.addManual(name, r.ip);
        this.noteAdded(name, r.ip);
        await this.checkOne(name);
        return { ok: true, name, ip: r.ip };
    }

    // ADB public key of this proxy, for installing on rooted phones
    adbPublicKey() {
        let f = require('path').join(os.homedir(), '.android', 'adbkey.pub');
        try { return require('fs').readFileSync(f, 'utf8').trim(); } catch (e) { return null; }
    }
}

module.exports = { Registry, tcpOpen, isLan };
