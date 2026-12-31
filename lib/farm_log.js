// What happened to each phone's setup: which items drifted and when, when they were right again, what Apply
// did, and when a phone was in Testing. One JSON line per event in data/farm-log.jsonl (then .1), so it
// survives restarts; the last ones of every phone are also kept in memory for the dashboard.
//
//   { t, n: phone, e: 'drift', items: [{ key, label, have }] }      items that were right, or never seen, before
//   { t, n, e: 'ok', items: [{ key, label, since }], left }          right again; left: items still drifted
//   { t, n, e: 'apply', by, auto, ok, steps: [{ key, what, ok, err }] }      auto: the automatic repair
//   { t, n, e: 'would', items, steps }   it would have repaired this   { t, n, e: 'gaveup', key, items, tries, err }
//   { t, n, e: 'testing', kind, tag, by, until, reason }  { t, n, e: 'tested', by, since }
//   { t, n, e: 'renamed', from }   { t, n, e: 'state', open, testing }   (state: carried over into a new file)

const fs = require('fs');
const path = require('path');

const KEEP = 100;                    // events per phone in memory
const MAX_BYTES = 10 * 1024 * 1024;  // then the file becomes farm-log.jsonl.1 and a new one starts

const cut = (s, n) => { s = String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

class FarmLog {
    constructor(dir, opts) {
        this.file = path.join(dir, 'farm-log.jsonl');
        this.max = (opts && opts.maxBytes) || MAX_BYTES;
        this.phones = new Map();     // name -> { events, open: { key: since }, testing: null | { since, kind, tag } }
        this.size = 0;
        this.load();
    }

    of(name) {
        if (!this.phones.has(name)) this.phones.set(name, { events: [], open: {}, testing: null });
        return this.phones.get(name);
    }

    add(name, ev) {
        ev = Object.assign({ t: Date.now(), n: name }, ev);
        this.take(ev);
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            if (this.size > this.max) this.rotate();
            this.write([ev]);
        } catch (e) { if (this.failed !== e.message) console.log('farm: could not write ' + this.file + ': ' + (this.failed = e.message)); }
        return ev;
    }
    write(list) {
        let text = list.map(e => JSON.stringify(e) + '\n').join('');
        fs.appendFileSync(this.file, text);
        this.size += Buffer.byteLength(text);
    }
    rotate() {
        fs.renameSync(this.file, this.file + '.1');
        this.size = 0;
        let t = Date.now(), list = [];
        for (let [n, p] of this.phones) if (Object.keys(p.open).length || p.testing) list.push({ t, n, e: 'state', open: p.open, testing: p.testing });
        this.write(list);
    }

    // one event into what is known about the phone
    take(ev) {
        if (ev.e === 'renamed') {
            let old = this.phones.get(ev.from);
            if (old) { this.phones.delete(ev.from); let to = this.of(ev.n); this.phones.set(ev.n, { events: old.events.concat(to.events).sort((a, b) => a.t - b.t).slice(-KEEP), open: Object.assign({}, to.open, old.open), testing: old.testing || to.testing }); }
        }
        let p = this.of(ev.n);
        if (ev.e === 'state') { p.open = Object.assign({}, ev.open); p.testing = ev.testing || null; return; }
        if (ev.e === 'drift') for (let i of ev.items) if (!p.open[i.key]) p.open[i.key] = ev.t;
        if (ev.e === 'ok') for (let i of ev.items) delete p.open[i.key];
        if (ev.e === 'testing') p.testing = { since: ev.t, kind: ev.kind, tag: ev.tag || null };
        if (ev.e === 'tested') p.testing = null;
        p.events.push(ev);
        if (p.events.length > KEEP) p.events.shift();
    }

    // the result of a setup check. Items it could not tell stay as they were. Returns the new events
    checked(name, farm) {
        if (!farm || !Array.isArray(farm.items) || farm.status === 'error') return [];
        let p = this.of(name), out = [], state = new Map(farm.items.map(i => [i.key, i]));
        let bad = farm.items.filter(i => i.ok === false && !p.open[i.key]);
        let good = Object.keys(p.open).filter(k => state.has(k) && state.get(k).ok === true);
        // a check that was switched off in the profile is neither: forget it
        if (farm.complete) for (let k of Object.keys(p.open)) if (!state.has(k)) delete p.open[k];
        if (good.length) out.push(this.add(name, { e: 'ok', items: good.map(k => ({ key: k, label: state.get(k).label, since: p.open[k] })), left: farm.items.filter(i => i.ok === false).length }));
        if (bad.length) out.push(this.add(name, { e: 'drift', items: bad.map(i => ({ key: i.key, label: i.label, have: cut(i.have, 160) })) }));
        return out;
    }

    applied(name, by, out, auto) {
        let steps = (out.steps || []).filter(s => s.result);
        if (!steps.length) return;
        this.add(name, { e: 'apply', by: by || null, auto: auto || undefined, ok: steps.every(s => s.ok), steps: steps.map(s => Object.assign({ key: s.key, what: cut(s.what, 120), ok: !!s.ok }, s.ok ? {} : { err: cut(s.result.timedOut ? 'timed out' : s.result.err || s.result.out || 'exit ' + s.result.code, 200) })) });
    }

    // for the dashboard: newest first
    info(name) {
        let p = this.phones.get(name) || { events: [], open: {} };
        return { ok: true, name, open: Object.assign({}, p.open), events: p.events.slice().reverse() };
    }

    load() {
        for (let f of [this.file + '.1', this.file]) {
            let text;
            try { text = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
            if (f === this.file) this.size = Buffer.byteLength(text);
            for (let line of text.split('\n')) {
                if (!line) continue;
                // (the last line can be cut off when the power went)
                try { let ev = JSON.parse(line); if (ev && ev.n && ev.t && ev.e) this.take(ev); } catch (e) {}
            }
            if (f === this.file && text && !text.endsWith('\n')) try { fs.appendFileSync(this.file, '\n'); } catch (e) {}
        }
    }
}

module.exports = { FarmLog, cut };
