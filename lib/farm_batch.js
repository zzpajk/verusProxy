// "Set up all phones with this tag" (runs in the cluster master): applies the farm profile to every phone
// with a tag, also ones that are not set up yet, several at a time.
//
//   plan()   checks every phone with the tag and works out its fixes; changes nothing on the phones
//   start()  after the user confirmed that plan: sets the phones up
//   stop()   phones still waiting are left alone, running ones stop after the step they are at
//
// A fresh phone needs more than one round: opening Termux makes it unpack its base system, the next round
// installs openssh, and only then can the steps over SSH run. So each phone gets rounds of Farm.apply until
// it is in sync, only things for a person are left, or a step fails twice in a row with nothing else moving.
// One batch at a time, kept in memory: a restart of the proxy ends it (phones keep what they got).

const crypto = require('crypto');
const { identOf, samePhone } = require('./device_names.js');

const MINUTE = 60000;
const PLAN_VALID = 60 * MINUTE;       // a plan older than this is made again
const TIMES = { retry: 10000, poll: 5000, unpack: 3 * MINUTE, sshd: 30000 };
const OUTCOMES = { ready: 'Ready', manual: 'Needs you', failed: 'Failed', stopped: 'Stopped', skipped: 'Skipped' };

const wait = ms => new Promise(r => setTimeout(r, ms));
const short = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 300);

class FarmBatch {
    // times: shorter waits for the tests; rounds, phoneMs likewise
    constructor(farm, registry, tags, stats, times) {
        Object.assign(this, { farm, registry, tags, stats, job: null });
        this.times = Object.assign({}, TIMES, times);
        this.rounds = this.times.rounds || 6;
    }

    // farm.setupParallel (4), farm.setupPhoneMin (45): read again for every batch
    limits() {
        let f = this.farm.farmConfig().farm || {};
        return {
            parallel: Math.min(Math.max(Math.floor(Number(f.setupParallel)) || 4, 1), 32),
            phoneMs: this.times.phoneMs || Math.min(Math.max(Number(f.setupPhoneMin) || 45, 5), 240) * MINUTE
        };
    }

    active() { return !!this.job && (this.job.state === 'planning' || this.job.state === 'running'); }

    async each(phones, n, fn) {
        let i = 0;
        await Promise.all(Array.from({ length: Math.min(n, phones.length) }, async () => { while (i < phones.length) await fn(phones[i++]); }));
    }

    // ---- plan --------------------------------------------------------------------
    plan(tag, by) {
        if (this.active()) return { ok: false, error: 'A batch for "' + this.job.tag + '" is ' + this.job.state + ' already: wait for it, or stop it.' };
        tag = typeof tag === 'string' ? tag : '';
        let names = Array.from(this.stats.workers.keys()).filter(n => tag && this.tags.of(n).includes(tag)).sort();
        if (!names.length) return { ok: false, error: 'No phones with the tag "' + tag + '".' };
        let { parallel, phoneMs } = this.limits();
        let job = this.job = {
            id: crypto.randomBytes(6).toString('hex'), tag, by: by || null, state: 'planning', stopping: false, parallel, phoneMs,
            planned: null, started: null, ended: null,
            phones: names.map(name => ({ name, state: 'waiting', round: 0, step: null, plan: [], manual: [], result: null }))
        };
        this.each(job.phones, parallel, ph => this.planPhone(job, ph)).catch(e => console.log('batch: planning failed: ' + e.message)).then(() => {
            job.planned = Date.now();
            job.state = job.stopping ? 'stopped' : 'planned';
        });
        return { ok: true, id: job.id };
    }

    async planPhone(job, ph) {
        if (job.stopping) return this.end(ph, 'stopped', 'not checked');
        ph.state = 'checking';
        try {
            let held = this.farm.holds.why(ph.name, true);
            if (held) return this.end(ph, 'skipped', held);
            let bad = await this.prepare(ph.name);
            if (bad) return this.end(ph, 'skipped', bad);
            let p = await this.farm.apply(ph.name, true, job.by);
            ph.manual = (p.manual || []).map(m => m.what);
            ph.plan = (p.steps || []).map(s => s.what);
            ph.status = p.status || null;
            if (p.held) return this.end(ph, 'skipped', short(p.held));      // the check found a benchmark job
            if (!p.ok) return this.end(ph, 'skipped', short(p.error));
            if (p.status === 'in sync') return this.endInSync(ph, 'in sync already');
            if (!p.steps.length) return this.end(ph, 'manual', this.leftText(ph.name, p));
            ph.state = 'planned';
        } catch (e) { this.end(ph, 'skipped', short(e.message)); }
    }

    // the phone's own address, connection and device info, before anything is decided from them
    async prepare(name) {
        let w = this.stats.workers.get(name);
        if (!w || !w.ip) return 'no address known';
        let id = await this.registry.identify(w.ip);
        if (samePhone(identOf(w), id) === false) return 'another phone answers at ' + w.ip + ' now: scan again under "Add phones" to find this one';
        if (!w.inv || !(w.conn && w.conn.adb && w.conn.adb.state === 'device')) await this.registry.checkOne(name);
        else await this.registry.freshen(name, 10);
        return null;
    }

    // ---- run ---------------------------------------------------------------------
    start(id, by) {
        let job = this.job;
        if (!job || job.id !== id || job.state !== 'planned') return { ok: false, error: 'That plan is no longer current: make a new one.' };
        if (Date.now() - job.planned > PLAN_VALID) return { ok: false, error: 'That plan is over an hour old: make a new one.' };
        let todo = job.phones.filter(p => p.state === 'planned');
        if (!todo.length) return { ok: false, error: 'Nothing to set up.' };
        for (let p of todo) p.state = 'waiting';
        Object.assign(job, { state: 'running', started: Date.now(), by: by || job.by });
        console.log(`batch: setting up ${todo.length} phone(s) with tag "${job.tag}", ${job.parallel} at a time, by ${job.by || '?'}`);
        this.each(todo, job.parallel, ph => this.runPhone(job, ph)).catch(e => console.log('batch: ' + e.message)).then(() => {
            job.ended = Date.now();
            job.state = job.stopping ? 'stopped' : 'done';
            console.log('batch: ' + job.state + ': ' + Object.entries(this.counts(job)).map(([k, v]) => v + ' ' + k).join(', '));
        });
        return { ok: true, id: job.id };
    }

    stop(id, by) {
        if (!this.active() || this.job.id !== id) return { ok: false, error: 'No such batch is running.' };
        this.job.stopping = true;
        console.log('batch: stop asked by ' + (by || '?'));
        return { ok: true };
    }

    end(ph, state, text) {
        if (ph.result) return;          // given up on already (time limit): a late answer changes nothing
        ph.state = state; ph.step = null;
        ph.result = OUTCOMES[state] + (text ? ': ' + text : '');
        ph.ended = Date.now();
    }

    // one phone, start to end. Never throws, and never takes longer than the time limit: a phone that hangs
    // gives its place to the next one. Its lock stays until the step it hangs in has really ended.
    async runPhone(job, ph) {
        if (job.stopping) return this.end(ph, 'stopped', 'not started');
        let w = this.stats.workers.get(ph.name), owner = {};
        if (!w) return this.end(ph, 'failed', 'the device is gone from the dashboard');
        let held = this.farm.holds.why(ph.name, true);
        if (held) return this.end(ph, 'skipped', held);
        if (!this.farm.lockPhone(ph.name, w.ip, owner)) return this.end(ph, 'skipped', 'it is being set up already');
        ph.state = 'running'; ph.started = Date.now();
        let late = false, timer;
        let limit = new Promise(r => { timer = setTimeout(() => { late = true; r(); }, job.phoneMs); });
        let work = this.runRounds(job, ph, owner, () => late || job.stopping)
            .catch(e => this.end(ph, 'failed', short(e.message)))
            .then(() => this.farm.unlockPhone(owner));
        await Promise.race([work, limit]);
        clearTimeout(timer);
        if (late) this.end(ph, 'failed', 'not ready after ' + Math.round(job.phoneMs / MINUTE) + ' min' + (ph.step ? ', last step: ' + ph.step : ''));
        console.log(`batch: ${ph.name}: ${ph.result}`);
    }

    async runRounds(job, ph, owner, stop) {
        let name = ph.name, asked = () => this.end(ph, 'stopped', 'after round ' + ph.round);
        let noAnswer = 0, resolved = new Set(), failedBefore = new Set(), triedBefore = new Set();
        let bad = await this.prepare(name);
        if (bad) return this.end(ph, 'failed', bad);
        while (ph.round < this.rounds) {
            if (stop()) return asked();
            ph.round++;
            ph.step = 'checking';
            let r = await this.farm.apply(name, false, job.by, { owner, stop, onStep: (s, nr, n) => { ph.step = s.what + ' (' + nr + '/' + n + ')'; } });
            // someone put it in Testing meanwhile: leave it as it is now
            let held = this.farm.holds.why(name);
            if (r.held || held) return this.end(ph, 'skipped', short(held || r.error));
            if (r.stopped || stop()) return asked();
            let farm = () => (this.stats.workers.get(name) || {}).farm || {};
            // nothing ran: the check got no answer (ADB restarting, phone rebooting), or SSH can't work at all
            if (!r.ok && !(r.steps || []).some(s => s.result) || farm().status === 'error') {
                if (++noAnswer >= 2) return this.end(ph, 'failed', short(r.error || farm().error || 'the phone does not answer'));
                ph.step = 'no answer, trying again';
                await wait(this.times.retry);
                await this.registry.checkOne(name);       // connects ADB again
                continue;
            }
            noAnswer = 0;
            let unpacked = await this.settle(ph, r, stop);
            if (stop()) return asked();
            if (farm().status === 'error') continue;      // the next round finds out whether it comes back

            let next = this.farm.planNow(name);
            ph.manual = next.manual.map(m => m.what);
            if (farm().status === 'in sync') return this.endInSync(ph, '');
            // without Termux every step over SSH fails, however often it is tried
            if (!next.steps.length || next.manual.some(m => m.key === 'termux')) return this.end(ph, 'manual', this.leftText(name, next));

            // progress: something is right now that was not at the start of this round, for the first time
            // (an item that comes and goes, like the app in front, counts once)
            let ok = new Set((farm().items || []).filter(i => i.ok === true).map(i => i.key));
            let won = (r.before || []).filter(k => ok.has(k) && !resolved.has(k));
            won.forEach(k => resolved.add(k));
            let progress = won.length > 0 || unpacked;
            let id = s => s.key + '|' + s.what;
            let failed = r.steps.filter(s => s.ok === false && !s.skipped);
            let again = failed.filter(s => failedBefore.has(id(s)));
            let tried = new Set(r.steps.map(s => s.key));
            if (!progress && again.length) {
                let s = again[0];
                return this.end(ph, 'failed', short(s.what + ': ' + (s.result.err || s.result.out || (s.result.timedOut ? 'timed out' : 'exit ' + s.result.code))) + (ph.hint ? ' (' + ph.hint + ')' : ''));
            }
            // steps that run fine but don't settle it (e.g. a key someone has to add on GitHub): twice is enough
            if (!progress && !failed.length && next.steps.every(s => tried.has(s.key) && triedBefore.has(s.key))) return this.end(ph, 'manual', this.leftText(name, next));
            failedBefore = new Set(failed.map(id));
            triedBefore = tried;
        }
        this.end(ph, 'failed', 'not ready after ' + this.rounds + ' rounds. Left: ' + this.leftText(name, this.farm.planNow(name)));
    }

    // things that need a moment after a round: Termux unpacking its base system the first time it is opened,
    // and sshd starting. True when Termux finished unpacking meanwhile
    async settle(ph, r, stop) {
        let name = ph.name, t = Date.now(), opened = false;
        let ranSsh = r.steps.some(s => s.ok && (s.key === 'sshd' || s.key === 'termuxPackages'));
        for (;;) {
            let w = this.stats.workers.get(name), f = (w && w.farm) || {}, item = k => (f.items || []).find(i => i.key === k) || {};
            let packing = f.root && item('termux').ok === true && item('termuxPackages').ok === null;
            let sshWait = ranSsh && item('sshd').ok === false;
            if (!packing && !sshWait) return opened;
            if (stop()) return false;
            if (Date.now() - t > (packing ? this.times.unpack : this.times.sshd)) {
                if (packing) ph.hint = 'Termux has not unpacked its base system: open Termux on the phone and look';
                return false;
            }
            if (packing && !opened) {
                opened = true;
                await this.registry.adb.shell(this.registry.adb.serial(w.ip), 'input keyevent 224; am start -n com.termux/com.termux.HomeActivity', { timeoutMs: 15000 });
            }
            ph.step = packing ? 'waiting for Termux to unpack' : 'waiting for sshd';
            await wait(this.times.poll);
            await this.farm.checkOne(name);
        }
    }

    // what is left for a person, in one line
    leftText(name, plan) {
        let items = (((this.stats.workers.get(name) || {}).farm || {}).items || []).filter(i => i.ok === false);
        let listed = new Set(plan.manual.map(m => m.key));
        return plan.manual.map(m => m.what).concat(items.filter(i => !listed.has(i.key)).map(i => i.label + ': ' + (i.have || '?'))).join(' · ');
    }
    // in sync = ready, unless the phone would not say whether it stays awake: that can't be called ready
    endInSync(ph, text) {
        let lock = this.item(ph.name, 'wakeLock');
        if (lock && lock.ok !== true) return this.end(ph, 'manual', 'could not read whether Termux holds its wake lock: look for "wake lock held" in Termux\'s notification');
        this.end(ph, 'ready', [text, this.notes(ph.name)].filter(Boolean).join(' · '));
    }
    item(name, key) { return (((this.stats.workers.get(name) || {}).farm || {}).items || []).find(x => x.key === key); }
    notes(name) {
        let i = this.item(name, 'autoboot');
        return [i && /next reboot/.test(i.have || '') ? 'reboot it once to switch magisk-autoboot on' : ''].concat(this.farm.warnings(name)).filter(Boolean).join(' · ');
    }

    // ---- for the dashboard -------------------------------------------------------
    counts(job) { let c = {}; for (let p of job.phones) c[p.state] = (c[p.state] || 0) + 1; return c; }
    brief() {
        let j = this.job;
        return j ? { id: j.id, tag: j.tag, state: j.state, stopping: j.stopping, total: j.phones.length, counts: this.counts(j) } : null;
    }
    info() {
        let j = this.job;
        return j ? Object.assign(this.brief(), { by: j.by, parallel: j.parallel, phoneMin: Math.round(j.phoneMs / MINUTE), rounds: this.rounds, started: j.started, ended: j.ended,
            phones: j.phones.map(({ name, status, state, round, step, plan, manual, result }) => ({ name, status, state, round, step, plan, manual, result })) }) : null;
    }
}

module.exports = { FarmBatch };
