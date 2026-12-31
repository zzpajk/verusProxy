// Repairs drifted phones by itself (runs in the cluster master). Off until someone switches it on:
//   off     does nothing by itself
//   watch   writes down what it would repair, in each phone's history, and changes nothing
//   on      repairs, a few phones at a time
//
// It runs the same steps as "Apply profile" (Farm.apply), but only the ones in ALONE. Everything else, and
// everything it had to give up, is in one list for a person: needs().
//
// Left out: phones in Testing or with a benchmark job, "autoFix": false in the farm profile, and phones nobody
// has set up yet (w.trusted: here when this was switched on, or set up by a person since). Anything in the
// network can put a name on the dashboard, and that must not be enough to be set up.
//
// Brakes: a phone has to be up for 10 minutes (its own boot script comes first); an item it repaired 3 times
// in 24 hours is left to a person; and it pauses until someone looks when more than 1 in 5 phones drift on
// the same item (then the cause is hardly the phones), or when miners stop after a repair.

const fs = require('fs');
const path = require('path');
const { isLan } = require('./registry.js');

const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const MODES = ['off', 'watch', 'on'];
const TRIES = 3;
// settle: an item has to be wrong for this long (the watchdog repairs some things itself); up: since the
// phone's start; again: between tries; ask: between looks whether GitHub accepts a key by now
const TIMES = { settle: 5 * MINUTE, up: 10 * MINUTE, again: [10 * MINUTE, HOUR], ask: 6 * HOUR, late: 10 * MINUTE, recheck: 3 * MINUTE };

// Apply's steps it runs without asking. Not in here, so a person has to: "autoboot" (changes how the phone
// starts) and "adbWifiPort" (restarts ADB): when those go wrong, someone has to walk to the phone
const ALONE = new Set(['homeOwner', 'keys', 'sshd', 'batteryOptimisation', 'bootScript', 'cronWatchdog', 'kluster', 'statusLed', 'foreground', 'lockScreen',
    'wakeLock', 'runner', 'termuxPackages', 'userland', 'magiskGrant', 'cpuset', 'batterySpoof', 'minerProgram', 'minerConf', 'ccminer']);
const HEAVY = new Set(['termuxPackages', 'minerProgram']);      // downloads: two phones at a time
// items that a step with another name repairs
const STEP_OF = { bootStamp: 'bootScript', bootRetire: 'bootScript' };
const stepKey = k => STEP_OF[k] || k;
const waitsForKey = i => i.key === 'runner' && /waiting for its deploy key/.test(i.have || '');
const short = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 200);

class Fixer {
    constructor(farm, registry, stats, times) {
        Object.assign(this, { farm, registry, stats });
        this.times = Object.assign({}, TIMES, times);
        this.running = new Map();        // name -> { since, step, by, heavy }
        this.queue = [];                 // asked for by a person: { name, keys, by }
        this.answers = [];               // and what became of it: { t, name, key, ok, err }
        this.plans = new Map();          // name -> { id, plan }: what Apply would do, from the last check
        this.file = path.join(path.resolve(__dirname, '..', (farm.config.dashboard || {}).dataDir || 'data'), 'repairs.json');
        this.state = { mode: 'off', since: null, by: null, paused: null, ack: {}, harm: [] };
        try {
            let s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (MODES.includes(s.mode)) Object.assign(this.state, s, { ack: Object.assign({}, s.ack), harm: Array.isArray(s.harm) ? s.harm : [] });
        } catch (e) { if (e.code !== 'ENOENT') console.log('repairs: could not read ' + this.file + ', so they are off: ' + e.message); }
    }

    save() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.state, null, 1));
            fs.renameSync(this.file + '.tmp', this.file);
        } catch (e) { console.log('repairs: could not write ' + this.file + ': ' + e.message); }
        this.stats.save();
    }

    // ---- the switch ----------------------------------------------------------------
    setMode(mode, by) {
        if (!MODES.includes(mode)) return { ok: false, error: 'unknown mode' };
        let s = this.state;
        if (mode === s.mode) return { ok: true, mode };
        let t = Date.now(), added = 0;
        // whoever switches it on means the phones that are on the dashboard now
        if (s.mode === 'off') for (let w of this.stats.workers.values()) if (!w.trusted && w.inv) { w.trusted = t; added++; }
        Object.assign(s, { mode, since: t, by: by || null, paused: null });
        console.log(`repairs: ${mode === 'on' ? 'ON' : mode === 'watch' ? 'only written down' : 'off'}, by ${by || '?'}${added ? ', for the ' + added + ' phones known now' : ''}`);
        this.save();
        this.cycle();
        return { ok: true, mode };
    }
    pause(why, key) {
        this.state.paused = { ts: Date.now(), why, key: key || null };
        console.log('repairs: PAUSED: ' + why);
        this.save();
    }
    // a person has looked: go on, also with the item that so many phones share
    resume(by) {
        let p = this.state.paused;
        if (!p) return { ok: false, error: 'not paused' };
        if (p.key) this.state.ack[p.key] = Date.now(); else this.state.harm = [];
        this.state.paused = null;
        console.log('repairs: going on, by ' + (by || '?'));
        this.save();
        this.cycle();
        return { ok: true };
    }

    // farm.fixParallel (4), read again every time
    parallel() { return Math.min(Math.max(Math.floor(Number((this.farm.farmConfig().farm || {}).fixParallel)) || 4, 1), 32); }

    // ---- one phone -----------------------------------------------------------------
    // why a phone is left out: offline | testing | setting | new, or null
    leftOut(name, w) {
        if (!w.ip || !isLan(w.ip) || !w.conn || !w.conn.adb || w.conn.adb.state !== 'device' || !w.farm || !Array.isArray(w.farm.items) || w.farm.status === 'error') return 'offline';
        if (this.farm.holds.of(name)) return 'testing';
        if (this.farm.profileFor(name).profile.autoFix === false) return 'setting';
        // (switching it on trusts the phones known by then)
        return w.trusted || this.state.mode === 'off' ? null : 'new';
    }
    planOf(name, w) {
        let prof = this.farm.profileFor(name), id = [w.farm.ts, prof.stamp, prof.settings].join(), p = this.plans.get(name);
        if (!p || p.id !== id) this.plans.set(name, p = { id, plan: this.farm.planNow(name) });
        return p.plan;
    }
    // the drifted items it could repair, by step: key -> { key, items, steps, since }
    repairs(name, w) {
        let plan = this.planOf(name, w), open = this.farm.log.of(name).open, out = new Map();
        for (let i of w.farm.items) {
            let key = stepKey(i.key);
            if (i.ok !== false || !ALONE.has(key)) continue;
            let of = k => plan.steps.filter(s => s.key === k && !s.blocked), steps = of(key);
            // (the crontab and the boot script steps clean up the old Kluster setup as well)
            if (key === 'kluster' && !steps.length) steps = of(key = plan.steps.some(s => s.key === 'cronWatchdog') ? 'cronWatchdog' : 'bootScript');
            if (!steps.length) continue;
            let r = out.get(key) || { key, items: [], steps, since: Infinity };
            r.items.push(i);
            r.since = Math.min(r.since, open[i.key] || w.farm.ts);
            out.set(key, r);
        }
        return out;
    }
    tries(rec, t) { return rec ? rec.t.filter(x => t - x < DAY) : []; }

    // the ones whose turn it is now
    due(name, w, t) {
        if (this.running.has(name) || this.farm.applying.has(name) || (w.fixWait || 0) > t) return [];
        if (t - w.farm.ts > 2 * this.farm.everyMin * MINUTE) return [];
        let live = w.live;
        if (this.times.up && (this.registry.adb.cfg.liveEveryMin === undefined || this.registry.adb.cfg.liveEveryMin > 0) && !(live && t - live.ts < 10 * MINUTE && t - live.bootAt >= this.times.up)) return [];
        let out = [];
        for (let r of this.repairs(name, w).values()) {
            let rec = (w.fix || {})[r.key], n = this.tries(rec, t).length;
            if (rec && rec.stopped || t - r.since < this.times.settle) continue;
            if (r.items.some(waitsForKey)) { if (rec && t - (rec.asked || 0) < this.times.ask) continue; }
            else if (n >= TRIES) { this.giveUp(name, w, r, rec, t); continue; }
            else if (n && t - rec.t[rec.t.length - 1] < this.times.again[Math.min(n, this.times.again.length) - 1]) continue;
            out.push(r);
        }
        return out;
    }
    giveUp(name, w, r, rec, t) {
        rec.stopped = t;
        rec.err = rec.err || 'it came back every time';
        this.farm.log.add(name, { e: 'gaveup', key: r.key, items: r.items.map(i => ({ key: i.key, label: i.label })), tries: TRIES, err: rec.err });
        console.log(`repairs: ${name}: giving up on ${r.key} after ${TRIES} tries: ${rec.err}`);
    }
    // items that are right again: forget what was written down; a given-up one after a day of being right
    tidy(name, w, t) {
        if (!w.fix || !w.farm || !Array.isArray(w.farm.items)) return;
        let bad = new Set(w.farm.items.filter(i => i.ok === false).map(i => stepKey(i.key)));
        for (let [k, rec] of Object.entries(w.fix)) {
            if (bad.has(k)) { rec.bad = t; continue; }
            delete rec.would;
            if (rec.stopped ? t - (rec.bad || rec.stopped) > DAY : !this.tries(rec, t).length) delete w.fix[k];
        }
        if (!Object.keys(w.fix).length) delete w.fix;
    }

    // ---- once a minute ---------------------------------------------------------------
    cycle() {
        try { this.step(); } catch (e) { console.log('repairs: ' + (e.stack || e.message)); }
    }
    step() {
        if (this.registry.adbDisabledReason()) return;
        let t = Date.now(), mode = this.state.mode, phones = [];
        for (let [name, w] of this.stats.workers) { this.tidy(name, w, t); if (mode !== 'off' && !this.leftOut(name, w)) phones.push([name, w]); }
        if (mode === 'watch') this.writeDown(phones, t);
        if (mode === 'on' && !this.state.paused) {
            let b = this.crowd(phones);
            if (b) this.pause(b.why, b.key);
        }
        this.pump(phones, t);
    }
    // more than 1 in 5 phones (and more than 3) with the same item: { key, label, n, of, why }
    crowd(phones) {
        let count = new Map(), of = phones.length, ack = this.state.ack, worst = null;
        for (let [name, w] of phones) if (w.farm.status === 'drifted') for (let r of this.repairs(name, w).values()) {
            if (r.items.some(waitsForKey) || (w.fix && w.fix[r.key] && w.fix[r.key].stopped)) continue;
            let c = count.get(r.key) || { key: r.key, label: r.items[0].label, n: 0 };
            c.n++; count.set(r.key, c);
        }
        let many = c => c && c.n > Math.max(3, of / 5);
        for (let k of Object.keys(ack)) if (!many(count.get(k))) delete ack[k];
        for (let c of count.values()) if (many(c) && !ack[c.key] && (!worst || c.n > worst.n)) worst = c;
        return worst && Object.assign(worst, { of, why: worst.n + ' of ' + of + ' phones drift on "' + worst.label + '" at once. That is rarely the phones: look at what they have in common first' });
    }
    writeDown(phones, t) {
        for (let [name, w] of phones) {
            if (w.farm.status !== 'drifted') continue;
            let news = this.due(name, w, t).filter(r => !(w.fix && w.fix[r.key] && w.fix[r.key].would));
            if (!news.length) continue;
            for (let r of news) this.rec(w, r.key).would = t;
            this.farm.log.add(name, { e: 'would', items: news.flatMap(r => r.items.map(i => ({ key: i.key, label: i.label, have: short(i.have) }))), steps: news.flatMap(r => r.steps.map(s => short(s.what))) });
            console.log(`repairs: ${name}: would repair ${news.map(r => r.key).join(', ')}`);
            this.stats.save();
        }
    }
    rec(w, key) { w.fix = w.fix || {}; return w.fix[key] = w.fix[key] || { t: [] }; }

    // starts as many as there is room for: first what a person asked for, then the ones that wait longest
    pump(phones, t) {
        let max = this.parallel(), heavy = () => [...this.running.values()].filter(r => r.heavy).length;
        let start = (name, keys, by, person) => {
            let big = keys.some(k => HEAVY.has(k));
            if (this.running.size >= max || (big && heavy() >= 2)) return false;
            this.run(name, keys, by, person, big).catch(e => console.log('repairs: ' + name + ': ' + (e.stack || e.message)));
            return true;
        };
        this.queue = this.queue.filter(q => this.running.has(q.name) || !start(q.name, q.keys, q.by, true));
        if (this.state.mode !== 'on' || this.state.paused) return;
        let todo = [];
        for (let [name, w] of phones) if (w.farm.status === 'drifted') { let d = this.due(name, w, t); if (d.length) todo.push({ name, keys: d.map(r => r.key), since: Math.min(...d.map(r => r.since)) }); }
        for (let x of todo.sort((a, b) => a.since - b.since)) start(x.name, x.keys, null, false);
    }

    async run(name, keys, by, person, heavy) {
        let w = this.stats.workers.get(name), job = { since: Date.now(), step: 'checking', by: by || null, heavy };
        this.running.set(name, job);
        try {
            let stop = () => !person && (this.state.mode !== 'on' || !!this.state.paused);
            let r = await this.farm.apply(name, false, person ? by : 'automatic repair', { auto: !person, only: new Set(keys), stop, onStep: (s, nr, n) => { job.step = s.what + ' (' + nr + '/' + n + ')'; } });
            let t = Date.now(), ran = (r.steps || []).filter(s => s.result && !s.skipped);
            // nothing ran (the phone does not answer, SSH is down, Testing started, someone else is at it): later
            if (person) {
                let bad = ran.find(s => !s.ok), err = bad ? this.why(bad) : r.held || r.locked || !r.ok ? r.error : ran.length ? null : 'nothing to do: it was right already, or it needs SSH and SSH does not work';
                this.answers = this.answers.concat({ t, name, key: keys[0], ok: !err, err: short(err) || null }).slice(-50);
                return;
            }
            if (!ran.length) { w.fixWait = t + this.times.late; return; }
            let after = new Map(((w.farm && w.farm.items) || []).map(i => [i.key, i])), left = w.farm && w.farm.status !== 'error' ? this.repairs(name, w) : new Map();
            for (let key of new Set(ran.map(s => s.key))) {
                let rec = this.rec(w, key), bad = ran.find(s => s.key === key && !s.ok), still = left.get(key);
                if ((after.get('runner') || {}).ok !== true && key === 'runner' && waitsForKey(after.get('runner') || {})) { rec.asked = t; continue; }
                rec.t = this.tries(rec, t).concat(t);
                rec.err = bad ? this.why(bad) : still ? short(still.items.map(i => i.label + ': ' + i.have).join('; ')) : null;
                if (still && rec.t.length >= TRIES) this.giveUp(name, w, still, rec, t);
            }
            // a repair must not cost a miner
            if (r.miners > 0 && w.farm && w.farm.miners === 0) setTimeout(() => this.lostMiner(name).catch(() => {}), this.times.recheck).unref();
        } finally {
            this.running.delete(name);
            this.stats.save();
            this.cycle();       // the next one, without waiting for the minute
        }
    }
    why(s) { return short(s.result.timedOut ? 'timed out' : s.result.err || s.result.out || 'exit ' + s.result.code); }
    async lostMiner(name) {
        let w = this.stats.workers.get(name);
        if (!w || !(await this.farm.checkOne(name)).ok || w.farm.miners !== 0 || this.farm.holds.of(name)) return;
        let t = Date.now(), harm = this.state.harm = this.state.harm.filter(h => t - h.t < DAY && h.name !== name).concat({ t, name });
        console.log('repairs: the miner of ' + name + ' does not run any more after a repair');
        if (harm.length >= 2 && this.state.mode === 'on' && !this.state.paused) this.pause('The miner stopped on ' + harm.map(h => h.name).join(' and ') + ' after a repair');
        else this.save();
    }

    // ---- asked for by a person: once, on these phones, only this step ------------------
    request(names, key, by) {
        let known = names.filter(n => this.stats.workers.has(n) && !this.queue.some(q => q.name === n && q.keys.includes(key)));
        if (!known.length || typeof key !== 'string' || !key) return { ok: false, error: 'nothing to do' };
        let held = known.filter(n => this.farm.holds.why(n));
        for (let n of known) if (!held.includes(n)) this.queue.push({ name: n, keys: [key], by: by || null });
        console.log(`repairs: ${key} on ${known.length - held.length} phone(s), asked by ${by || '?'}`);
        this.cycle();
        return { ok: held.length < known.length, phones: known.length - held.length, held, error: held.length < known.length ? undefined : 'in Testing: end that first' };
    }

    // ---- for the dashboard -------------------------------------------------------------
    // what a person has to do, grouped. kind: stopped (tried 3 times: try again?), ask (it may only do this when
    // told), key (GitHub), new (nobody set it up yet), manual, look (no item of the profile, but worth a look)
    needs() {
        let groups = new Map();
        let add = (kind, key, label, name, what) => {
            let id = kind + '|' + key, g = groups.get(id) || { kind, key, label, phones: [] };
            if (!g.phones.some(p => p.name === name)) g.phones.push({ name, what: short(what) });
            groups.set(id, g);
        };
        for (let [name, w] of this.stats.workers) {
            let out = this.leftOut(name, w);
            if (out === 'offline' || out === 'testing' || out === 'setting') continue;
            for (let t of this.farm.warnings(name)) add('look', 'battery', 'The battery does not charge', name, t);
            if (w.farm.status !== 'drifted') continue;
            if (out === 'new') { add('new', 'new', 'New phones: set them up once, then they are looked after', name, (w.farm.drift || []).length + ' differences'); continue; }
            let plan = this.planOf(name, w), can = [...this.repairs(name, w).values()];
            for (let i of w.farm.items) {
                if (i.ok !== false) continue;
                let r = can.find(x => x.items.includes(i)), key = r ? r.key : stepKey(i.key), rec = (w.fix || {})[key], man = plan.manual.find(m => m.key === key), step = plan.steps.find(s => s.key === key);
                if (waitsForKey(i)) add('key', key, 'Deploy key not on GitHub yet', name, i.have);
                else if (rec && rec.stopped) add('stopped', key, i.label, name, 'tried ' + TRIES + ' times: ' + rec.err);
                else if (r) continue;
                else if (step && !step.blocked) add('ask', key, i.label, name, step.what);
                else add('manual', key, i.label, name, step ? step.blocked : man ? man.what : i.have);
            }
        }
        let order = ['stopped', 'ask', 'key', 'manual', 'look', 'new'];
        return [...groups.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.phones.length - a.phones.length);
    }
    // what it would do, or is going to: items per phone
    waiting() {
        let groups = new Map();
        for (let [name, w] of this.stats.workers) {
            if (this.leftOut(name, w) || w.farm.status !== 'drifted') continue;
            for (let r of this.repairs(name, w).values()) {
                if (r.items.some(waitsForKey) || (w.fix && w.fix[r.key] && w.fix[r.key].stopped)) continue;
                let g = groups.get(r.key) || { key: r.key, label: r.items[0].label, phones: [] };
                g.phones.push(name); groups.set(r.key, g);
            }
        }
        return [...groups.values()].sort((a, b) => b.phones.length - a.phones.length);
    }
    recent(n) {
        let out = [];
        for (let [name, p] of this.farm.log.phones) for (let e of p.events) if (e.e === 'would' || e.e === 'gaveup' || (e.e === 'apply' && e.auto)) out.push(Object.assign({}, e, { n: name }));
        return out.sort((a, b) => b.t - a.t).slice(0, n);
    }
    // in every /api/stats answer, so worked out at most every 10 seconds
    brief() {
        let t = Date.now();
        if (!this.counted || t - this.counted.t > 10000) {
            let names = new Set();
            try { for (let g of this.needs()) for (let p of g.phones) names.add(p.name); } catch (e) { console.log('repairs: ' + e.message); }
            this.counted = { t, needs: names.size };
        }
        return { mode: this.state.mode, paused: !!this.state.paused, running: this.running.size, needs: this.counted.needs };
    }
    info() {
        let s = this.state, out = { offline: 0, testing: 0, setting: 0, new: 0 }, included = [];
        for (let [name, w] of this.stats.workers) { let why = this.leftOut(name, w); if (why) out[why]++; else included.push([name, w]); }
        let crowd = s.mode === 'watch' ? this.crowd(included) : null;
        this.counted = null;
        return {
            ok: true, mode: s.mode, since: s.since, by: s.by, paused: s.paused, wouldPause: crowd ? crowd.why : null, parallel: this.parallel(), phones: included.length, leftOut: out,
            running: [...this.running].map(([name, r]) => ({ name, step: r.step, since: r.since, by: r.by })), queued: this.queue.map(q => q.name), answers: this.answers.slice().reverse(),
            needs: this.needs(), waiting: this.waiting(), recent: this.recent(40)
        };
    }
}

module.exports = { Fixer, ALONE };
