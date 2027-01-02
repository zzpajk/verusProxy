// Names for new phones, and whether two records are the same phone.
//
// A name is the key everything about a phone hangs on (address, tags, farm settings), so a new phone never
// takes the name of another one. The suggested name is the pool worker name the farm profile gives the phone
// ("s8-361b02"), so its mining data ends up on the same device.

const { workerName, shortModel, MODELS } = require('./farm_setup.js');

function cleanName(s) {
    return String(s || '').replace(/[^a-zA-Z0-9._@-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

// serial numbers that say nothing: some cheap phones all carry the same one
function realSerial(s) {
    s = String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return s.length >= 6 && !/^(.)\1*$/.test(s) && !/^(unknown|0?123456789(abcdef)?)$/.test(s) ? s : null;
}
function realAid(s) { s = String(s || '').toLowerCase(); return /^[0-9a-f]{8,16}$/.test(s) ? s : null; }

// what identifies a device record in stats
// (serialShared: two phones were seen with this serial number at the same time, so it says nothing)
function identOf(w) { return { serial: w && w.serialShared ? null : realSerial(w && (w.serial || (w.inv && w.inv.serial))), androidId: realAid(w && (w.androidId || (w.inv && w.inv.androidId))) }; }

// true / false / null (can't tell). The serial number decides: the Android ID changes when a phone is wiped
function samePhone(a, b) {
    let sa = realSerial(a.serial), sb = realSerial(b.serial);
    if (sa && sb) return sa === sb;
    let ia = realAid(a.androidId), ib = realAid(b.androidId);
    if (ia && ib) return ia === ib;
    return null;
}

// the devices that are this phone ({ serial, androidId }), as [name, record]
function findPhone(workers, id) { return Array.from(workers).filter(([, w]) => samePhone(identOf(w), id) === true); }

// devices that are one phone under several names: name -> the other names
function duplicates(workers) {
    let by = new Map(), out = new Map();
    for (let [n, w] of workers) {
        let id = identOf(w);
        for (let k of [id.serial && 's' + id.serial, id.androidId && 'a' + id.androidId]) if (k) { if (!by.has(k)) by.set(k, []); by.get(k).push(n); }
    }
    for (let names of by.values()) {
        if (names.length < 2) continue;
        for (let n of names) for (let o of names) {
            if (n === o || samePhone(identOf(workers.get(n)), identOf(workers.get(o))) !== true) continue;
            if (!out.has(n)) out.set(n, []);
            if (!out.get(n).includes(o)) out.get(n).push(o);
        }
    }
    return out;
}

// which of two devices that are one phone gives it its name: the farm's own name for it first, a name made up from
// its address last, else the one that was there first
function betterName(a, b, pattern) {
    let rank = ([n, w]) => {
        let inv = w.inv || {};
        let own = inv.model && realSerial(inv.serial) && !w.serialShared ? workerName(pattern, inv, []) : null, sn = realSerial(inv.serial) || '';
        if (own && (n === own || n === own.replace(sn.slice(-6), sn.slice(-8)))) return 0;
        return n.includes('@') || /^\d+\.\d+\.\d+\.\d+$/.test(n) || /^phone-/.test(n) ? 2 : 1;
    };
    let d = rank(a) - rank(b) || (a[1].firstSeen || 0) - (b[1].firstSeen || 0);
    return d <= 0 ? a[0] : b[0];
}

// why `name` can't be given to the phone `id` ({ serial, androidId }) at address `ip`; null = it can.
// opts.typed: an address typed by hand of a phone that can't be read. It may then take over a name whose
// device does not answer any more (that is how a phone without ADB gets its new address).
function nameProblem(stats, name, ip, id, opts) {
    let w = stats.workers.get(name);
    if (!w) return null;
    let same = samePhone(identOf(w), id || {});
    if (same === true) return null;
    if (same === null && (!w.ip || w.ip === ip)) return null;
    if (same === null && opts && opts.typed && !stats.reachable(w, Date.now())) return null;
    return `"${name}" is already ${same === null ? 'a device at ' + w.ip : 'another phone'}: pick another name`;
}

// a name no other phone has. list: the other phones ({ name, serial }), the ones found in the same scan too;
// taken(name): is the name in use? pattern: farm.defaults.workerName
function suggestName(phone, list, taken, pattern) {
    let model = String(phone.model || '').toUpperCase().replace(/[ _]/g, '-');
    let own = cleanName(phone.marketName);
    if (own && !Object.keys(MODELS).some(k => model.startsWith(k)) && !taken(own)) return own;
    let inv = { model, marketName: phone.marketName, serial: realSerial(phone.serial) };
    // a pattern without {serial} gives every phone the same name
    let p = /\{serial\}/.test(String(pattern || '')) ? pattern : '{model}-{serial}';
    let wn = inv.serial ? cleanName(workerName(p, inv, list)) : null;
    if (wn && !taken(wn)) return wn;
    let known = !!(phone.model || phone.marketName), aid = realAid(phone.androidId);
    let base = known ? shortModel(inv) : 'phone';
    let options = [inv.serial && base + '-' + inv.serial, aid && base + '-' + aid.slice(-8), aid && base + '-' + aid, base + '-' + String(phone.ip || '').split('.').pop()].filter(Boolean);
    for (let n of options) if (!taken(n)) return n;
    for (let i = 2; ; i++) if (!taken(options[options.length - 1] + '-' + i)) return options[options.length - 1] + '-' + i;
}

module.exports = { cleanName, realSerial, samePhone, identOf, findPhone, duplicates, betterName, nameProblem, suggestName };
