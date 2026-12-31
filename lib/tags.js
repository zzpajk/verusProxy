// Persistent device tags (runs in the cluster master).
// A device (worker name) can have any number of tags, so totals per tag can overlap.
// Stored in data/tags.json so tags survive restarts and are the same in every browser. The first start
// takes over data/groups.json from before tags (one group per device) and leaves that file as it is.

const fs = require('fs');
const path = require('path');

const MAX_TAGS = 100;
const MAX_PER_DEVICE = 20;

function cleanName(v) {
    if (typeof v !== 'string') return null;
    let s = v.replace(/[\u0000-\u001f<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return s.length ? s : null;
}

class Tags {
    constructor(config) {
        let d = config.dashboard || {};
        let dir = path.resolve(__dirname, '..', d.dataDir || 'data');
        this.file = path.join(dir, 'tags.json');
        this.oldFile = path.join(dir, 'groups.json');
        this.names = [];            // ordered list of tag names (unused tags are kept)
        this.members = new Map();   // worker -> [tag names]
        this.testing = Object.create(null);   // tag -> { since, by, reason }: its phones are left alone (lib/farm_hold.js)
        this.load();
    }

    of(worker) { return (this.members.get(worker) || []).slice(); }

    list() {
        let counts = new Map(this.names.map(n => [n, 0]));
        for (let tags of this.members.values()) for (let t of tags) counts.set(t, (counts.get(t) || 0) + 1);
        return this.names.map(name => ({ name, members: counts.get(name) || 0, testing: this.testing[name] || null }));
    }

    create(name) {
        name = cleanName(name);
        if (!name) return { ok: false, error: 'invalid tag name' };
        if (this.names.includes(name)) return { ok: true, name };
        if (this.names.length >= MAX_TAGS) return { ok: false, error: 'too many tags' };
        this.names.push(name);
        this.save();
        return { ok: true, name };
    }

    // a device's tags in the order of the tag list, each once
    set(worker, tags) {
        let list = this.names.filter(n => tags.includes(n));
        if (list.length) this.members.set(worker, list); else this.members.delete(worker);
    }

    // add (on = true) or remove one tag on devices; their other tags stay
    change(workers, tag, on) {
        if (!Array.isArray(workers) || workers.length === 0 || workers.length > 5000) return { ok: false, error: 'no devices given' };
        workers = workers.filter(w => typeof w === 'string' && w && w.length <= 64);
        let name = cleanName(tag);
        if (on) {
            let full = workers.filter(w => { let has = this.of(w); return !has.includes(name) && has.length >= MAX_PER_DEVICE; });
            if (full.length) return { ok: false, error: `at most ${MAX_PER_DEVICE} tags per device: ${full.slice(0, 5).join(', ')}` };
            let c = this.create(tag);
            if (!c.ok) return c;
        } else if (!this.names.includes(name)) return { ok: false, error: 'unknown tag' };
        let n = 0;
        for (let w of workers) {
            let has = this.of(w);
            if (has.includes(name) === on) continue;
            this.set(w, on ? has.concat(name) : has.filter(t => t !== name));
            n++;
        }
        if (n) this.save();
        return { ok: true, tag: name, changed: n };
    }

    // Testing for every phone with this tag, also ones that get it later, until it is switched off
    setTesting(name, on, info) {
        if (!this.names.includes(name)) return { ok: false, error: 'unknown tag' };
        if (on) this.testing[name] = Object.assign({ since: (this.testing[name] || {}).since || Date.now() }, info); else delete this.testing[name];
        this.save();
        return { ok: true, tag: name, testing: !!on };
    }

    // a renamed device keeps its tags
    copy(from, to) {
        let tags = this.of(from);
        if (!tags.length) return;
        this.set(to, this.of(to).concat(tags));
        this.save();
    }

    rename(from, to) {
        to = cleanName(to);
        if (!this.names.includes(from)) return { ok: false, error: 'unknown tag' };
        if (!to) return { ok: false, error: 'invalid tag name' };
        if (to === from) return { ok: true, name: to };
        // renaming onto an existing tag merges them
        if (this.names.includes(to)) this.names = this.names.filter(n => n !== from);
        else this.names = this.names.map(n => (n === from ? to : n));
        for (let [w, tags] of this.members) if (tags.includes(from)) this.set(w, tags.concat(to));
        // merged into a tag that is not in Testing: rather leave phones alone too long than change one under test
        if (this.testing[from] && !this.testing[to]) this.testing[to] = this.testing[from];
        delete this.testing[from];
        this.save();
        return { ok: true, name: to };
    }

    remove(name) {
        if (!this.names.includes(name)) return { ok: false, error: 'unknown tag' };
        this.names = this.names.filter(n => n !== name);
        delete this.testing[name];
        for (let [w, tags] of this.members) if (tags.includes(name)) this.set(w, tags);
        this.save();
        return { ok: true };
    }

    save() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            fs.writeFileSync(this.file + '.tmp', JSON.stringify({ v: 1, tags: this.names, members: Object.fromEntries(this.members), testing: this.testing }, null, 1));
            fs.renameSync(this.file + '.tmp', this.file);
        } catch (e) {
            console.log('tags: unable to save', e.message);
        }
    }

    load() {
        let old = !fs.existsSync(this.file), file = old ? this.oldFile : this.file;
        try {
            if (!fs.existsSync(file)) return;
            let d = JSON.parse(fs.readFileSync(file, 'utf8'));
            let list = old ? d.groups : d.tags;
            this.names = Array.from(new Set((Array.isArray(list) ? list : []).map(cleanName).filter(Boolean))).slice(0, MAX_TAGS);
            for (let [w, tags] of Object.entries(d.members || {})) {
                tags = (Array.isArray(tags) ? tags : [tags]).map(cleanName).filter(Boolean);
                for (let t of tags) if (!this.names.includes(t)) this.names.push(t);
                this.set(w, tags);
            }
            for (let [t, x] of Object.entries((!old && d.testing) || {})) if (this.names.includes(t) && x) this.testing[t] = { since: Number(x.since) || Date.now(), by: x.by || null, reason: String(x.reason || '') };
            if (old) this.save();
        } catch (e) {
            console.log('tags: unable to load', path.basename(file) + ':', e.message);
        }
    }
}

exports.Tags = Tags;
