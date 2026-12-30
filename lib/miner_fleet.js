// Which miner builds the phones run, per phone model, next to what the box's library holds. A build made on
// a phone does not go into the library by itself, so the library can be behind the phones it is meant to serve.
//
// A build's age is the earliest time it was seen: built on a phone, or added to the library. A copy made
// later is not a newer build.

const archOf = (w) => /^arm64|aarch64/.test(String((w && w.inv && w.inv.abi) || 'arm64')) ? 'aarch64' : 'arm';
const fits = (library, w) => (library || []).filter(b => b.sha256 && (!b.arch || b.arch === archOf(w)));
const nameOf = (b) => b && b.commit ? (b.branch ? b.branch + ' ' : '') + b.commit.slice(0, 7) : b ? (b.sha256 || b.sha || '?').slice(0, 12) : '?';

function ages(library, workers) {
    let age = new Map();
    let seen = (sha, t) => { if (sha && t > 0 && !(age.get(sha) <= t)) age.set(sha, t); };
    for (let b of library || []) { seen(b.sha256, b.built); seen(b.sha256, b.added); }
    for (let w of workers) if (w.minerBin && w.minerBin.build) seen(w.minerBin.sha, w.minerBin.build.built);
    return age;
}

// the builds phones of one model run, most used first. The last known build counts, also when the phone does
// not answer now; `device` is a phone that did answer, to copy the build from
function buildsOf(model, workers, age) {
    let m = new Map();
    for (let w of workers) {
        let b = w.minerBin;
        if (!b || !b.sha || !w.inv || w.inv.model !== model) continue;
        let e = m.get(b.sha) || { sha: b.sha, phones: 0, device: null, commit: null, branch: null, age: age.get(b.sha) || null };
        e.phones++;
        if (!b.error && !e.device) e.device = w.name;
        if (!e.commit && b.build && b.build.commit) Object.assign(e, { commit: b.build.commit, branch: b.build.branch || null });
        m.set(b.sha, e);
    }
    return Array.from(m.values()).sort((a, b) => b.phones - a.phones || (b.age || 0) - (a.age || 0));
}

// models whose most used build is newer than everything the library has for them. One phone alone (someone
// trying a build out) is not a fleet, and a build of unknown age can't be called newer
function libraryBehind(library, workers) {
    workers = Array.from(workers);
    let age = ages(library, workers), out = [];
    for (let model of new Set(workers.map(w => w.inv && w.inv.model).filter(Boolean))) {
        let list = buildsOf(model, workers, age), top = list[0];
        if (!top || top.phones < 2 || !top.age) continue;
        let lib = fits(library, workers.find(w => w.inv && w.inv.model === model)).sort((a, b) => (age.get(b.sha256) || 0) - (age.get(a.sha256) || 0));
        if (lib.some(b => b.sha256 === top.sha) || (lib[0] && (age.get(lib[0].sha256) || 0) >= top.age)) continue;
        out.push({ model, build: nameOf(top), sha: top.sha, phones: top.phones, of: list.reduce((n, e) => n + e.phones, 0), device: top.device, newest: lib[0] ? nameOf(lib[0]) : null });
    }
    return out;
}

// is `build` (from the library) older than something phones of this model run? null = no, else what to say
function olderThanFleet(build, w, library, workers) {
    let model = w && w.inv && w.inv.model;
    if (!build || !model) return null;
    workers = Array.from(workers);
    let age = ages(library, workers), own = age.get(build.sha256);
    let newer = buildsOf(model, workers, age).filter(e => e.sha !== build.sha256 && own && e.age > own);
    if (!newer.length) return null;
    let e = newer[0], inLib = (library || []).some(b => b.sha256 === e.sha);
    return 'not the fleet\'s newest: ' + e.phones + ' ' + model + (e.phones === 1 ? ' phone runs ' : ' phones run ') + nameOf(e) +
        (inLib ? ', also in the library' : ', which is not in the library (Miner versions: "Copy from device"' + (e.device ? ', e.g. ' + e.device : '') + ')');
}

module.exports = { libraryBehind, olderThanFleet };
