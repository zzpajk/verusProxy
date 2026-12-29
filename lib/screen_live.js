// Live video of a phone's screen: scrcpy's server (github.com/Genymobile/scrcpy, Apache 2.0) runs on the
// phone as the ADB shell user, encodes the screen with the phone's video chip and takes touches back. It
// runs only while a page is watching. One session per phone, shared by all pages that watch it.
//
// The server file is downloaded once to data/scrcpy on the box, checked against the SHA-256 below, and
// copied to /data/local/tmp on a phone the first time its screen is opened. Nothing is installed.

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { parseConfig, initSegment, fragment } = require('./fmp4.js');

const VERSION = '5.0.1';
const SHA256 = '764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536';
const URL = `https://github.com/Genymobile/scrcpy/releases/download/v${VERSION}/scrcpy-server-v${VERSION}`;
const REMOTE = `/data/local/tmp/vp-scrcpy-${VERSION}.jar`;

const FRAME_MS = 20;              // how long a frame lasts in the video's own clock: shorter than the time to
                                  // the next one, so the browser always shows the newest frame and never lags
const LINGER = 3000;              // keep the session this long after the last page left (reload, other tab)
const MAX_BEHIND = 1024 * 1024;   // a page this many bytes behind skips to the next key frame
const MAX_PACKET = 8 * 1024 * 1024;

// message types of the control connection
const MSG = { KEY: 0, TEXT: 1, TOUCH: 2, SET_CLIPBOARD: 9, RESET_VIDEO: 17 };
const KEYCODES = { home: 3, back: 4, recents: 187, enter: 66, delete: 67, sleep: 223 };
const ACTIONS = { down: 0, up: 1, move: 2 };

let fetching = null;
function serverFile(dataDir) {
    let file = path.join(dataDir, 'scrcpy', `scrcpy-server-v${VERSION}`);
    let sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    if (fs.existsSync(file) && sha(fs.readFileSync(file)) === SHA256) return Promise.resolve(file);
    if (!fetching) fetching = (async () => {
        let res = await fetch(URL, { signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw new Error('could not download the scrcpy server: HTTP ' + res.status);
        let buf = Buffer.from(await res.arrayBuffer());
        if (sha(buf) !== SHA256) throw new Error('the downloaded scrcpy server does not match its known SHA-256, not used');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file + '.tmp', buf); fs.renameSync(file + '.tmp', file);
        return file;
    })().finally(() => { fetching = null; });
    return fetching;
}

// ---- messages to the phone ----
function touchMsg(action, x, y, w, h) {
    let b = Buffer.alloc(32);
    b[0] = MSG.TOUCH; b[1] = action;
    b.writeBigInt64BE(-2n, 2);                               // a finger, not a mouse
    b.writeInt32BE(Math.min(Math.max(Math.round(x * w), 0), w - 1), 10); b.writeInt32BE(Math.min(Math.max(Math.round(y * h), 0), h - 1), 14);
    b.writeUInt16BE(w, 18); b.writeUInt16BE(h, 20);
    b.writeUInt16BE(action === ACTIONS.up ? 0 : 0xffff, 22);  // pressure; the last 8 bytes are mouse buttons
    return b;
}
function keyMsg(code) {
    let one = (action) => { let b = Buffer.alloc(14); b[0] = MSG.KEY; b[1] = action; b.writeInt32BE(code, 2); return b; };
    return Buffer.concat([one(0), one(1)]);
}
// plain characters as key presses; anything else (å, ä, ö, emoji) through the phone's clipboard, pasted
function textMsg(text) {
    let data = Buffer.from(text);
    if (/^[\x20-\x7e]*$/.test(text)) {
        let out = [];
        for (let i = 0; i < data.length; i += 300) { let part = data.subarray(i, i + 300), h = Buffer.alloc(5); h[0] = MSG.TEXT; h.writeUInt32BE(part.length, 1); out.push(h, part); }
        return Buffer.concat(out);
    }
    let h = Buffer.alloc(14); h[0] = MSG.SET_CLIPBOARD; h[9] = 1; h.writeUInt32BE(data.length, 10);
    return Buffer.concat([h, data]);
}

// one message to a page: type (J = JSON, I = start of the video, F = frame, K = key frame), length, content
function pageMsg(type, data) {
    let h = Buffer.alloc(5); h[0] = type.charCodeAt(0); h.writeUInt32BE(data.length, 1);
    return Buffer.concat([h, data]);
}

class LiveSession {
    // opts: { maxSize, fps, kbps, dataDir }
    constructor(adb, serial, opts, onEnd) {
        this.adb = adb; this.serial = serial; this.opts = opts; this.onEnd = onEnd;
        this.viewers = new Set();
        this.scid = crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff;
        this.w = this.h = 0;
        this.cfg = null; this.init = null; this.seq = 0; this.lastReset = 0;
        this.log = '';
        this.ended = false;
        this.ready = this.start();
        this.ready.catch(() => {});
    }

    async start() {
        try {
            let jar = await serverFile(this.opts.dataDir);
            let size = fs.statSync(jar).size, s = this.serial;
            let have = await this.adb.exec(['-s', s, 'shell', `stat -c %s ${REMOTE} 2>/dev/null`], 8000);
            if (have.out.trim() !== String(size)) {
                let p = await this.adb.exec(['-s', s, 'push', jar, REMOTE], 30000);
                if (p.error || p.code !== 0) throw new Error('could not copy the scrcpy server to the phone: ' + (p.error || (p.out + p.err).trim().slice(0, 200)));
            }
            if (this.ended) throw new Error('closed');
            let id = this.scid.toString(16).padStart(8, '0');
            let args = [`scid=${id}`, 'log_level=info', 'audio=false', 'tunnel_forward=true', 'send_device_meta=false', 'cleanup=false', 'clipboard_autosync=false',
                `max_size=${this.opts.maxSize}`, `max_fps=${this.opts.fps}`, `video_bit_rate=${this.opts.kbps * 1000}`];
            this.child = spawn(this.adb.cfg.bin, this.adb.serverArgs(['-s', s, 'shell', `CLASSPATH=${REMOTE} app_process / com.genymobile.scrcpy.Server ${VERSION} ${args.join(' ')}`]), { stdio: ['ignore', 'pipe', 'pipe'] });
            for (let o of [this.child.stdout, this.child.stderr]) o.on('data', d => { this.log = (this.log + d).slice(-2000); });
            this.child.on('error', e => this.end(e.message));
            this.child.on('close', () => { this.childGone = true; this.end(this.why('The video stopped on the phone.')); });
            let f = await this.adb.exec(['-s', s, 'forward', 'tcp:0', 'localabstract:scrcpy_' + id], 8000);
            this.port = Number(f.out.trim());
            if (!(this.port > 0)) throw new Error('adb forward failed: ' + (f.error || (f.out + f.err).trim().slice(0, 200)));
            await this.connect();
        } catch (e) {
            this.end(e.message);
            throw new Error(this.reason || e.message);
        }
    }

    // what the server said when it failed, else the given text
    why(text) {
        let m = /ERROR: (.+)/.exec(this.log);
        return m ? 'scrcpy on the phone: ' + m[1].trim().slice(0, 200) : text;
    }

    open() {
        return new Promise((resolve, reject) => {
            let sock = net.connect(this.port, '127.0.0.1');
            sock.setNoDelay(true);
            sock.once('connect', () => resolve(sock)); sock.once('error', reject);
        });
    }

    // adb accepts the connection even before the server listens, then closes it: the video connection is up
    // once its first byte (always 0) arrives. Starting takes a few seconds on a phone that is mining.
    async connect() {
        let until = Date.now() + 25000;
        for (;;) {
            if (this.ended) throw new Error(this.reason || 'closed');
            if (Date.now() > until) throw new Error(this.why('The video did not start in time.'));
            let sock = await this.open().catch(() => null), timer = null;
            let first = sock && await new Promise(resolve => {
                timer = setTimeout(() => resolve(null), Math.max(until - Date.now(), 0));
                sock.once('readable', () => resolve(sock.read(1))); sock.once('close', () => resolve(null)); sock.once('error', () => resolve(null));
            });
            clearTimeout(timer);
            if (first) { this.video = sock; break; }
            if (sock) sock.destroy();
            await new Promise(r => setTimeout(r, 200));
        }
        this.control = await this.open();
        this.control.on('data', () => {});                    // clipboard receipts, not needed
        for (let sock of [this.video, this.control]) { sock.on('error', () => {}); sock.on('close', () => this.end(this.why('The connection to the phone was lost.'))); }
        // both connections are up; they stay up without the forward
        this.adb.exec(['-s', this.serial, 'forward', '--remove', 'tcp:' + this.port], 8000);
        this.read();
    }

    read() {
        let parts = [], have = 0, want = 4, state = 'codec', head = null;
        let take = (n) => { let b = parts.length === 1 ? parts[0] : Buffer.concat(parts); parts = b.length > n ? [b.subarray(n)] : []; have = b.length - n; return b.subarray(0, n); };
        let onData = (d) => {
            parts.push(d); have += d.length;
            while (have >= want && !this.ended) {
                let b = take(want);
                if (state === 'codec') {
                    if (b.toString('latin1') !== 'h264') return this.end(this.why('The phone did not send H.264 video.'));
                    state = 'head'; want = 12;
                } else if (state === 'head') {
                    if (b[0] & 0x80) { this.w = b.readUInt32BE(4); this.h = b.readUInt32BE(8); this.init = null; continue; }     // new size, e.g. turned
                    head = { config: !!(b[0] & 0x40), key: !!(b[0] & 0x20) };
                    want = b.readUInt32BE(8); state = 'body';
                    if (!want || want > MAX_PACKET) return this.end('The video from the phone is damaged.');
                } else {
                    this.packet(head, b);
                    state = 'head'; want = 12;
                }
            }
        };
        this.video.on('data', onData);
    }

    packet(head, data) {
        if (head.config) { this.cfg = parseConfig(data); this.init = null; return; }
        if (!this.cfg || !this.w) return;
        if (!this.init) this.init = { mp4: initSegment(this.cfg, this.w, this.h), info: { codec: this.cfg.codec, w: this.w, h: this.h } };
        let time = this.seq++ * FRAME_MS, msg = null;
        for (let v of this.viewers) {
            if (v.res.writableLength > MAX_BEHIND) { v.init = null; this.reset(); continue; }
            if (v.init !== this.init) {
                if (!head.key) { this.reset(); continue; }
                v.init = this.init;
                v.res.write(pageMsg('J', Buffer.from(JSON.stringify(Object.assign({ start: time / 1000 }, this.init.info)))));
                v.res.write(pageMsg('I', this.init.mp4));
            }
            if (!msg) msg = pageMsg(head.key ? 'K' : 'F', fragment(this.seq, time, FRAME_MS, head.key, data));
            v.res.write(msg);
        }
    }

    // ask the phone for a fresh start of the video, for a page that joined late or fell behind
    reset() {
        if (Date.now() - this.lastReset < 2000) return;
        this.lastReset = Date.now();
        this.write(Buffer.from([MSG.RESET_VIDEO]));
    }

    write(buf) {
        if (this.ended || !this.control || this.control.destroyed) return false;
        this.control.write(buf);
        return true;
    }

    // tell the pages something, e.g. { on: false } when the phone's screen went off
    tell(obj) { for (let v of this.viewers) v.res.write(pageMsg('J', Buffer.from(JSON.stringify(obj)))); }

    // send the video to a page until it leaves. res: the open HTTP response
    watch(res) {
        clearTimeout(this.linger);
        let v = { res, init: null };
        this.viewers.add(v);
        // the first page gets the video from its start; the screen may be still, so later ones have to ask
        if (this.seq) { this.lastReset = 0; this.reset(); }
        let left = () => {
            this.viewers.delete(v);
            if (!this.viewers.size && !this.ended) { clearTimeout(this.linger); this.linger = setTimeout(() => this.end('closed'), LINGER); }
        };
        if (this.ended) { this.viewers.delete(v); return res.end(pageMsg('J', Buffer.from(JSON.stringify({ end: this.reason })))); }
        if (res.destroyed) return left();         // gone while the video was starting
        res.on('close', left);
    }

    // an input from the page: touches: [{ a: 'down' | 'move' | 'up', x, y }] with x, y from 0 to 1. null = not one for here
    input(b) {
        if (b.type === 'touch') {
            let list = Array.isArray(b.touches) ? b.touches.slice(0, 200) : [], out = [];
            for (let t of list) {
                let ok = t && Object.prototype.hasOwnProperty.call(ACTIONS, t.a) && [t.x, t.y].every(v => typeof v === 'number' && v >= 0 && v <= 1);
                if (!ok || !this.w) return { ok: false, error: 'bad touch' };
                out.push(touchMsg(ACTIONS[t.a], t.x, t.y, this.w, this.h));
            }
            return this.sent(Buffer.concat(out));
        }
        if (b.type === 'key' && Object.prototype.hasOwnProperty.call(KEYCODES, b.key)) return this.sent(keyMsg(KEYCODES[b.key]));
        if (b.type === 'text' && typeof b.text === 'string' && b.text && b.text.length <= 500) return this.sent(textMsg(b.text));
        return null;
    }
    sent(buf) { return this.write(buf) ? { ok: true } : { ok: false, error: 'The connection to the phone was lost.' }; }

    end(reason) {
        if (this.ended) return;
        this.ended = true; this.reason = reason;
        clearTimeout(this.linger);
        this.tell({ end: reason });
        for (let v of this.viewers) v.res.end();
        this.viewers.clear();
        for (let s of [this.video, this.control]) if (s) s.destroy();
        let id = this.scid.toString(16).padStart(8, '0');
        if (this.child && !this.childGone) {
            // with a still screen the server may not notice that nobody listens any more, so stop it
            this.adb.exec(['-s', this.serial, 'shell', `pkill -f '[s]cid=${id}'`], 8000).then(() => { try { this.child.kill('SIGKILL'); } catch (e) {} });
        }
        if (this.port && !this.control) this.adb.exec(['-s', this.serial, 'forward', '--remove', 'tcp:' + this.port], 8000);
        this.onEnd(this);
    }
}

module.exports = { LiveSession, touchMsg, keyMsg, textMsg, VERSION, SHA256, URL };
