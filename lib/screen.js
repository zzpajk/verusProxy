// Screen of a phone in the dashboard: live video (lib/screen_live.js) or single pictures over ADB, and
// touches, keys and text sent back. Nothing runs on a phone unless a page is watching: when the page is
// closed, hidden or paused, the video stops and no pictures are taken. Works as the ADB shell user, without root.

const path = require('path');
const { isLan } = require('./registry.js');
const { LiveSession } = require('./screen_live.js');

const KEYS = {
    home: 'input keyevent 3',
    back: 'input keyevent 4',
    recents: 'input keyevent 187',
    enter: 'input keyevent 66',
    delete: 'input keyevent 67',
    // the farm's phones have no screen lock; dismiss-keyguard takes a swipe lock away where one is left
    wake: 'input keyevent 224; wm dismiss-keyguard',
    sleep: 'input keyevent 223'
};
const STATE_EVERY = 10000;       // how often to ask whether the screen is on, while someone is watching
const WATCHED = 15000;           // a phone counts as watched this long after its last picture
const MAX_QUEUE = 8;             // inputs waiting per phone

// one input from the page as a shell command for the phone, or { error }. Only whole numbers, known key names
// and quoted printable ASCII ever reach the phone's shell.
function inputCommand(b) {
    let num = (v, max) => typeof v === 'number' && isFinite(v) && v >= 0 && v <= max ? Math.round(v) : null;
    if (b.type === 'tap') {
        let x = num(b.x, 20000), y = num(b.y, 20000);
        return x === null || y === null ? { error: 'bad position' } : { cmd: `input tap ${x} ${y}` };
    }
    if (b.type === 'swipe') {
        // from = to with a long time is a long press
        let p = [num(b.x, 20000), num(b.y, 20000), num(b.x2, 20000), num(b.y2, 20000), num(b.ms, 5000)];
        return p.includes(null) ? { error: 'bad position' } : { cmd: `input swipe ${p.join(' ')}` };
    }
    if (b.type === 'key') return Object.prototype.hasOwnProperty.call(KEYS, b.key) ? { cmd: KEYS[b.key] } : { error: 'unknown key' };
    if (b.type === 'text') {
        let t = typeof b.text === 'string' ? b.text : '';
        if (!t || t.length > 500) return { error: 'Type between 1 and 500 characters.' };
        if (/[^\x20-\x7e]/.test(t)) return { error: 'Android\'s input command only takes plain English letters, digits and signs (no å, ä, ö or emoji).' };
        // `input text` reads %s as a space
        return { cmd: `input text '${t.replace(/ /g, '%s').replace(/'/g, `'\\''`)}'` };
    }
    return { error: 'unknown input' };
}

class Screen {
    constructor(config, stats, registry) {
        let c = config.screen || {};
        this.stats = stats;
        this.registry = registry;
        this.adb = registry.adb;
        this.maxPhones = Math.min(Math.max(Number(c.maxPhones) || 6, 1), 50);
        let num = (v, def, min, max) => Math.min(Math.max(Number(v) || def, min), max);
        this.live = {
            maxSize: Math.round(num(c.maxSize, 1280, 320, 2560) / 8) * 8, fps: num(c.fps, 15, 1, 60), kbps: num(c.kbps, 2000, 200, 20000),
            dataDir: path.resolve(__dirname, '..', (config.dashboard || {}).dataDir || 'data')
        };
        this.phones = new Map();      // device name -> { last, shot, on, onTs, queue, waiting, live }
        setInterval(() => this.checkOn(), STATE_EVERY).unref();
    }

    // the device's ADB address, or why its screen can't be shown
    target(name) {
        let reason = this.registry.adbDisabledReason();
        if (reason) return { error: reason };
        let w = this.stats.workers.get(name);
        if (!w) return { error: 'unknown device' };
        if (!w.ip) return { error: 'no address known for this device' };
        if (!isLan(w.ip)) return { error: w.ip + ' is not a local network address' };
        return { w, serial: this.adb.serial(w.ip) };
    }

    // run fn; when the ADB connection turns out to be gone, connect once and run it again
    async connected(t, fn) {
        let gone = (r) => /device .*not found|device offline|no devices|device still authorizing|closed/i.test(r.error || r.err || '');
        let r = await fn();
        if (!gone(r)) return r;
        let c = await this.adb.connect(t.w.ip);
        return c.ok ? fn() : { ok: false, error: c.msg };
    }

    phone(name) {
        let p = this.phones.get(name);
        if (!p) this.phones.set(name, p = { last: 0, shot: null, on: null, onTs: 0, queue: Promise.resolve(), waiting: 0, live: null });
        return p;
    }

    // the record of a phone that is about to be watched, or null when enough phones are watched already
    slot(name) {
        let now = Date.now();
        for (let [n, p] of this.phones) if (n !== name && now - p.last > WATCHED && !p.shot && !p.waiting && !p.live) this.phones.delete(n);
        return this.phones.has(name) || this.phones.size < this.maxPhones ? this.phone(name) : null;
    }
    full() { return { ok: false, busy: true, error: `${this.maxPhones} phones are being watched already. Close one of those screens first.` }; }

    // someone is using this phone's screen now; the start of it goes to the log
    seen(p, name, t, by) {
        if (Date.now() - p.last > WATCHED) console.log(`screen: ${by || '?'} opened the screen of ${name} (${t.w.ip})`);
        p.last = Date.now();
    }

    // one picture: { ok, png, width, height, on, ms }. Pages that watch the same phone share it.
    async shot(name, by) {
        let t = this.target(name);
        if (t.error) return { ok: false, error: t.error };
        let p = this.slot(name);
        if (!p) return this.full();
        this.seen(p, name, t, by);
        if (!p.shot) p.shot = this.take(t, p).finally(() => { p.shot = null; p.last = Date.now(); });
        return p.shot;
    }

    // is the phone's screen on? null = the phone doesn't say
    async readOn(t, p) {
        p.onTs = Date.now();
        let s = await this.connected(t, () => this.adb.exec(['-s', t.serial, 'shell', 'dumpsys power | grep -m 1 mWakefulness='], 8000));
        let m = /mWakefulness=(\w+)/.exec(s.out || '');
        p.on = m ? m[1] === 'Awake' : null;
        if (p.live) p.live.tell({ on: p.on });
    }

    // a screen that is off sends no video, so the pages have to be told
    checkOn() {
        for (let [name, p] of this.phones) {
            if (!p.live || !p.live.viewers.size) continue;
            let t = this.target(name);
            if (!t.error) this.readOn(t, p).catch(() => {});
        }
    }

    // the video of a phone, started when the first page asks. { ok, session }: session.watch(res) sends it
    async video(name, by) {
        let t = this.target(name);
        if (t.error) return { ok: false, error: t.error };
        let p = this.slot(name);
        if (!p) return this.full();
        this.seen(p, name, t, by);
        if (!p.live) {
            // makes sure that ADB is connected before the video starts
            let c = await this.connected(t, () => this.adb.exec(['-s', t.serial, 'get-state'], 8000));
            if (c.error || c.code !== 0) return { ok: false, error: c.error || (c.err || c.out).trim().slice(0, 200) || 'ADB not connected' };
            if (!p.live) p.live = new LiveSession(this.adb, t.serial, this.live, (s) => { if (p.live === s) p.live = null; p.last = Date.now(); });
        }
        let session = p.live;
        try { await session.ready; } catch (e) { return { ok: false, error: e.message }; }
        return { ok: true, session };
    }

    async take(t, p) {
        let from = Date.now();
        if (from - p.onTs > STATE_EVERY) await this.readOn(t, p);
        let r = await this.connected(t, () => this.adb.screenshot(t.serial));
        return r.ok ? Object.assign(r, { on: p.on, ms: Date.now() - from }) : r;
    }

    // send one input; inputs for the same phone go one after the other, in the order they came
    async input(name, body, by) {
        let t = this.target(name);
        if (t.error) return { ok: false, error: t.error };
        body = body || {};
        let live = (this.phones.get(name) || {}).live;
        if (live) {
            // through the video's own connection: at once, instead of a program started on the phone each time
            await live.ready.catch(() => {});
            let r = live.input(body);
            if (r && body.type === 'key' && body.key === 'sleep') setTimeout(() => { let p = this.phones.get(name); if (p && p.live) this.readOn(t, p).catch(() => {}); }, 700);
            if (r) return r;
        }
        let c = inputCommand(body);
        if (c.error) return { ok: false, error: c.error };
        let p = this.phone(name);
        if (p.waiting >= MAX_QUEUE) return { ok: false, error: 'The phone is still busy with the last inputs.' };
        p.waiting++;
        this.seen(p, name, t, by);
        let job = p.queue.then(async () => {
            let r = await this.connected(t, () => this.adb.exec(['-s', t.serial, 'shell', c.cmd], 15000));
            if (body.type === 'key') { p.onTs = 0; if (p.live) await this.readOn(t, p); }      // may have switched the screen on or off
            if (r.timedOut) return { ok: false, error: 'The phone did not answer in time.' };
            if (r.error || r.code !== 0) return { ok: false, error: r.error || (r.err || r.out || '').trim().slice(0, 200) || 'not sent' };
            return { ok: true };
        });
        p.queue = job.catch(() => {});
        try { return await job; } finally { p.waiting--; }
    }
}

module.exports = { Screen, inputCommand };
