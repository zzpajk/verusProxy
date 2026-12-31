// The numbers printed next to the ports of a phone board. Linux names a socket by its way through the board's hub
// chips ("2.3" = socket 3 of the chip on socket 2), which is always the same but follows the wiring, not the print.
// So the ports are numbered once: phones are plugged in one after the other, from port 1 on, and the order in which
// they show up is kept. Boards of one type are wired the same, so one numbering serves all boards (key "*") that
// have none of their own (key "<slave>/<board>"). Kept in data/usb/ports.json: { key: ["1.1", "1.3", null, ...] },
// null = a port that was left out.

const fs = require('fs');
const path = require('path');

const AGAIN_MS = 4000;       // a phone that comes back sooner had a hiccup, nobody plugged it in
const MAX = 64;

class Ports {
    constructor(dir) {
        this.file = path.join(dir, 'ports.json');
        this.maps = {};
        this.run = null;                // the numbering that is going on
        try { this.maps = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
        catch (e) { if (e.code !== 'ENOENT') console.log(`usb: ${this.file} can't be read: ${e.message}. The ports have no numbers`); }
    }
    save() {
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.maps, null, 1) + '\n');
        fs.renameSync(this.file + '.tmp', this.file);
    }

    // { no, of }: port 15 of 20; null = not numbered
    numberOf(slave, board, port) {
        let own = slave + '/' + board, map = Object.prototype.hasOwnProperty.call(this.maps, own) ? this.maps[own] : this.maps['*'];
        let i = Array.isArray(map) && port ? map.indexOf(port) : -1;
        return i < 0 ? null : { no: i + 1, of: map.length };
    }

    // what is plugged into the slaves now, at every change: [{ slave, board, port }], and since when the slave is connected
    now(phones, connectedSince) {
        let r = this.run, t = Date.now();
        if (!r) return;
        let here = phones.filter(p => p.slave === r.slave && p.port), was = r.here;
        r.here = new Set(here.map(p => p.board + '.' + p.port));
        for (let k of was) if (!r.here.has(k)) r.left.set(k, t);
        // after a break in the connection all phones show up again
        if (!connectedSince || t - connectedSince < 8000) return;
        for (let p of here) {
            let k = p.board + '.' + p.port;
            if (was.has(k) || t - (r.left.get(k) || 0) < AGAIN_MS) continue;
            if (r.board && p.board !== r.board) { r.note = `Something was plugged into another board (${p.board}). It does not count.`; continue; }
            if (r.list.includes(p.port)) { r.note = `That was port ${r.list.indexOf(p.port) + 1} again.`; continue; }
            if (r.list.length >= MAX) continue;
            r.board = p.board;
            r.list.push(p.port);
            r.note = null;
        }
    }

    start(slave, phones) {
        this.run = { slave, board: null, list: [], here: new Set(phones.filter(p => p.slave === slave && p.port).map(p => p.board + '.' + p.port)), left: new Map(), note: null };
        return { ok: true };
    }
    skip() { if (this.run && this.run.list.length < MAX) this.run.list.push(null); return { ok: !!this.run }; }
    undo() {
        let r = this.run;
        if (!r) return { ok: false };
        r.list.pop();
        r.note = null;
        if (!r.list.some(Boolean)) r.board = null;
        return { ok: true };
    }
    cancel() { this.run = null; return { ok: true }; }
    // all: for every board, else only for the one that was numbered
    finish(all) {
        let r = this.run;
        if (!r || !r.board) return { ok: false, error: 'No port has a number yet.' };
        let own = r.slave + '/' + r.board;
        if (all) delete this.maps[own];
        this.maps[all ? '*' : own] = r.list;
        this.save();
        this.run = null;
        console.log(`usb: ${r.list.length} ports numbered on ${own}${all ? ', for all boards' : ''}`);
        return { ok: true, ports: r.list.length };
    }
    info() { let r = this.run; return r ? { slave: r.slave, board: r.board, list: r.list, note: r.note } : null; }
}

module.exports = { Ports };
