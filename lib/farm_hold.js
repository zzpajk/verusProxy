// Testing: phones that are left alone for a while, for benchmarks and experiments. They are still checked,
// but get no repairs, setup changes or miner updates from the proxy, and on the phone the watchdog leaves
// the miner, the CPU cores and the app in front alone. (ADB, SSH and the wake lock are kept up, always.)
//
// A phone is in Testing when
//   phone    someone put it there, with a reason and an end; it ends by itself (w.hold, kept in stats.json)
//   tag      one of its tags is switched to Testing, until that is switched off (data/tags.json)
//   setting  its farm profile says "testing": true (config.local.json)
//   job      a benchmark job from verus-phone-jobs runs on it now (seen by the setup check)
//
// The phone is told with the file ~/.verusproxy/hold ("UNTIL=<seconds since 1970>", 0 = until it is removed).
// A phone that does not answer is told when it does; an end time also works while the proxy is away.

const { isLan } = require('./registry.js');
const { handOver } = require('./farm_boot.js');

const MINUTE = 60000;
const MAX_MIN = 30 * 24 * 60;
const RETRY = [1, 2, 5, 10];        // minutes between tries to tell a phone
const HOME = '/data/data/com.termux/files/home';

function cleanReason(s) { return String(s || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120); }

class Holds {
    constructor(farm) {
        this.farm = farm;
        this.stats = farm.stats;
        this.tags = farm.tags;
        this.busy = new Set();       // phones being told right now
        this.tries = new Map();      // name -> { n, next }
    }

    // why a phone is in Testing, or null. The one a person set comes first, then what lasts longest
    of(name) {
        let w = this.stats.workers.get(name);
        if (!w) return null;
        if (w.hold && w.hold.until > Date.now()) return Object.assign({ kind: 'phone', tag: null }, w.hold);
        return this.lasting(name) || (w.farm && w.farm.job ? { kind: 'job', tag: null, since: w.farm.ts, until: null, by: null, reason: 'benchmark job' } : null);
    }
    // the ones without an end
    lasting(name) {
        for (let t of this.tags && this.tags.testing ? this.tags.of(name) : []) {
            let x = this.tags.testing[t];
            if (x) return { kind: 'tag', tag: t, since: x.since, until: null, by: x.by || null, reason: x.reason || '' };
        }
        if (this.farm.profileFor(name).profile.testing === true) return { kind: 'setting', tag: null, since: null, until: null, by: null, reason: 'farm settings' };
        return null;
    }
    // for messages; null when the phone is not in Testing. set: only what somebody set, not a benchmark job (the
    // last check may be an hour old, and the caller looks again)
    why(name, set) {
        let h = this.of(name);
        if (!h || (set && h.kind === 'job')) return null;
        return h.kind === 'job' ? 'a benchmark job is running on it' : 'in Testing' + (h.kind === 'tag' ? ' (tag "' + h.tag + '")' : h.kind === 'setting' ? ' (farm settings)' : '') + (h.reason && h.kind !== 'setting' ? ': ' + h.reason : '');
    }

    // the same, with a fresh look whether a benchmark job is running
    async whyNow(name) {
        let w = this.stats.workers.get(name);
        if (w && !this.why(name, true) && w.conn && w.conn.adb && w.conn.adb.state === 'device' && !(w.farm && Date.now() - w.farm.ts < 2 * MINUTE)) await this.farm.checkOne(name).catch(() => {});
        return this.why(name);
    }

    // ---- switching it on and off ---------------------------------------------------
    start(names, opts, by) {
        let min = Math.round(Number(opts && opts.minutes));
        if (!(min >= 1 && min <= MAX_MIN)) return { ok: false, error: 'give an end: 1 minute to 30 days' };
        let known = names.filter(n => this.stats.workers.has(n));
        if (!known.length) return { ok: false, error: 'no devices given' };
        let t = Date.now(), until = t + min * MINUTE, reason = cleanReason(opts.reason);
        for (let n of known) {
            let w = this.stats.workers.get(n);
            // a new end or reason for a phone that is in Testing already: still the same test
            w.hold = { since: w.hold && w.hold.until > t ? w.hold.since : t, until, by: by || null, reason };
        }
        console.log(`farm: testing until ${new Date(until).toLocaleString('sv-SE')} for ${known.join(', ').slice(0, 300)} by ${by || '?'}${reason ? ': ' + reason : ''}`);
        this.changed(known, by);
        return { ok: true, phones: known.length, until };
    }
    end(names, by) {
        let done = names.filter(n => (this.stats.workers.get(n) || {}).hold), tagged = [];
        for (let n of done) delete this.stats.workers.get(n).hold;
        for (let n of names) { let h = this.stats.workers.has(n) && this.lasting(n); if (h) tagged.push({ name: n, kind: h.kind, tag: h.tag }); }
        if (!done.length && !tagged.length) return { ok: false, error: 'not in Testing' };
        if (done.length) console.log(`farm: testing ended for ${done.join(', ').slice(0, 300)} by ${by || '?'}`);
        this.changed(done, by);
        // still: phones that stay in Testing because of a tag or the settings
        return { ok: true, phones: done.length, still: tagged };
    }
    setTag(tag, on, opts, by) {
        let r = this.tags.setTesting(tag, on, { by: by || null, reason: cleanReason(opts && opts.reason) });
        if (!r.ok) return r;
        let names = Array.from(this.stats.workers.keys()).filter(n => this.tags.of(n).includes(r.tag));
        console.log(`farm: testing ${on ? 'ON' : 'off'} for the tag "${r.tag}" (${names.length} devices) by ${by || '?'}`);
        this.changed(names, by);
        return Object.assign(r, { phones: names.length });
    }

    // ---- once a minute, and after every change ---------------------------------------
    changed(names, by) {
        for (let n of names) this.tries.delete(n);
        this.note(by);
        this.stats.save();
        this.tellAll().catch(e => console.log('farm: testing: ' + e.message));
    }
    // ends what is over and writes starts and ends to the phone's history
    note(by) {
        let t = Date.now(), log = this.farm.log;
        for (let [n, w] of this.stats.workers) {
            if (w.hold && w.hold.until <= t) { delete w.hold; console.log('farm: testing is over for ' + n); }
            let h = this.of(n), was = log.of(n).testing;
            if (h && !was) log.add(n, { e: 'testing', kind: h.kind, tag: h.tag, by: h.by, until: h.until, reason: h.reason });
            else if (!h && was) log.add(n, { e: 'tested', since: was.since, by: by || null });
        }
    }
    async cycle() { this.note(); await this.tellAll(); }

    // ---- telling the phone -------------------------------------------------------------
    // what its hold file should say: seconds, 0 = no end, null = no file. (A benchmark job needs none: the
    // watchdog sees it by itself)
    wanted(name) {
        let w = this.stats.workers.get(name) || {};
        if (this.lasting(name)) return 0;
        return w.hold && w.hold.until > Date.now() ? Math.ceil(w.hold.until / 1000) : null;
    }
    // the setup check read the file (or found none)
    seen(name, value) {
        let w = this.stats.workers.get(name);
        if (w && value !== undefined && !this.busy.has(name)) w.holdFile = value;
    }
    async tellAll() {
        let t = Date.now(), due = [];
        for (let [n, w] of this.stats.workers) {
            if (!w.ip || !isLan(w.ip) || this.busy.has(n)) continue;
            if (this.wanted(n) === (w.holdFile === undefined ? null : w.holdFile)) continue;
            let s = this.tries.get(n);
            if (!s || s.next <= t) due.push(n);
        }
        let i = 0;
        await Promise.all(Array.from({ length: Math.min(6, due.length) }, async () => { while (i < due.length) await this.tell(due[i++]); }));
    }
    async tell(name) {
        let w = this.stats.workers.get(name);
        if (!w || this.busy.has(name)) return;
        this.busy.add(name);
        let want = this.wanted(name), f = this.farm, ok = false, err = '';
        // written whole or not at all; a phone without ~/.verusproxy has no watchdog to tell
        let F = HOME + '/.verusproxy/hold';
        let cmd = want === null ? 'rm -f ' + F + ' && [ ! -e ' + F + ' ] && echo hold_ok'
            : 'if [ -d ' + HOME + '/.verusproxy ]; then echo UNTIL=' + want + ' > ' + F + '.tmp && chmod 644 ' + F + '.tmp && { [ "$(id -u)" != 0 ] || { ' + handOver(F + '.tmp') + '; }; } && mv -f ' + F + '.tmp ' + F + ' && echo hold_ok; elif [ -d ' + HOME + ' ]; then echo hold_ok; fi';
        try {
            if (f.ssh && !f.ssh.disabledReason('ssh')) {
                let r = await f.ssh.sshRaw(name, w.ip, (f.config.ssh || {}).port || 8022, cmd, { timeoutMs: 20000 });
                ok = /hold_ok/.test(r.out || ''); err = r.error || r.err || r.note;
            }
            if (!ok && !f.registry.adbDisabledReason() && w.conn && w.conn.adb && w.conn.adb.state === 'device') {
                let r = await f.registry.adb.shell(f.registry.adb.serial(w.ip), cmd, { root: true, timeoutMs: 20000 });
                ok = /hold_ok/.test(r.out || ''); err = r.error || r.err || err;
            }
        } catch (e) { err = e.message; } finally { this.busy.delete(name); }
        if (ok) {
            w.holdFile = want; this.tries.delete(name);
            if (this.wanted(name) !== want) return this.tell(name);      // changed while it was being told
            if (want === null) this.farm.checkOne(name).catch(() => {});
            return;
        }
        let n = ((this.tries.get(name) || {}).n || 0) + 1;
        this.tries.set(name, { n, next: Date.now() + RETRY[Math.min(n, RETRY.length) - 1] * MINUTE - 5000 });
        if (n === 1) console.log(`farm: could not tell ${name} that testing ${want === null ? 'is over' : 'has started'}, trying again: ${String(err || 'no answer').replace(/\s+/g, ' ').trim().slice(0, 160)}`);
    }

    // for the dashboard's table; phone: 'told' | 'waiting' (it does not answer yet) | 'old' (its boot script does
    // not know Testing: its watchdog goes on as always) | 'none' (no boot script of ours)
    row(name) {
        let h = this.of(name);
        if (!h) return null;
        let w = this.stats.workers.get(name), f = w.farm || {}, item = (f.items || []).find(i => i.key === 'bootScript');
        let phone = h.kind === 'job' ? 'told' : this.wanted(name) !== (w.holdFile === undefined ? null : w.holdFile) ? 'waiting' : item && item.ok === false ? 'none' : item && item.ok && !(f.bootV >= 12) ? 'old' : 'told';
        return { kind: h.kind, tag: h.tag, since: h.since, until: h.until, by: h.by, reason: h.reason, phone };
    }
}

module.exports = { Holds, cleanReason };
