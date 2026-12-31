// Is the miner's settings file on a phone (~/ccminer/verus.conf) right? Compares what the file means to
// ccminer, not its text: order, spacing, pool names and extra settings do not matter.
//
// want (Farm.minerConfFor): { pools: ["host:port", ...], wallet, walletSure, worker, threads, own: [addresses
// of this proxy] }. names (optional): { taken(worker): true when that name belongs to another phone }

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const MAX = 3000;           // what the check script reads of the file

// "stratum+tcp://user:pass@host:port" -> "host:port"
function hostPort(url) { return String(url || '').trim().replace(/^[a-z0-9+]+:\/\//i, '').replace(/^.*@/, '').replace(/\/.*$/, '').toLowerCase(); }

// what ccminer makes of the text: { pools: ["host:port"], wallet, worker, threads (null: one per core) }, or
// null when it is no JSON object (ccminer then stops at once). A url outside "pools" comes first, as there
function readConf(text) {
    let c;
    try { c = JSON.parse(text); } catch (e) { return null; }
    if (!isObj(c)) return null;
    let list = (Array.isArray(c.pools) ? c.pools : []).filter(p => isObj(p) && p.url && p.disabled !== true && String(p.disabled) !== '1');
    if (c.url) list.unshift({ url: c.url });
    let first = list[0] || {}, login = x => x.user || (x.userpass ? String(x.userpass).split(':')[0] : '');
    let user = String(login(first) || login(c) || ''), dot = user.indexOf('.');
    return {
        pools: list.map(p => hostPort(p.url)),
        wallet: dot < 0 ? user : user.slice(0, dot), worker: dot < 0 ? '' : user.slice(dot + 1),
        threads: Number(c.threads) > 0 ? Number(c.threads) : null
    };
}

function samePool(a, b, own) {
    if (a === b) return true;
    let [ha, pa] = a.split(':'), [hb, pb] = b.split(':');
    // this proxy under another of its own addresses is still this proxy
    return pa === pb && own.includes(ha) && own.includes(hb);
}

// { ok: true | false | null, have, worker, wallet } worker: the name in the file when the phone may keep it;
// wallet: the one in the file when it is a valid one
function compareConf(text, len, want, names) {
    if (text === undefined) return { ok: null, have: 'unreadable' };
    if (Number(len) > MAX) return { ok: null, have: 'too long to compare (' + len + ' bytes)' };
    if (!want || want.missing) return { ok: null, have: 'present, not compared: unknown ' + String((want && want.missing) || 'settings').replace(/^unknown /, '') };
    let c = readConf(text);
    if (!c) return { ok: false, have: 'damaged: ccminer cannot read it' };
    let bad = [], own = want.own || [];
    // extra pools after the expected ones are fine: ccminer only uses them when those are down
    if (!want.pools.every((p, i) => c.pools[i] !== undefined && samePool(c.pools[i], p, own)))
        bad.push('pool ' + (c.pools.slice(0, want.pools.length).join(', then ') || 'missing'));
    let R = /^R[1-9A-HJ-NP-Za-km-z]{33}$/;
    if (!c.wallet) bad.push('no wallet');
    else if (want.walletSure && c.wallet !== want.wallet) bad.push(R.test(c.wallet) ? 'another wallet (…' + c.wallet.slice(-6) + ')' : 'no valid wallet');
    // the worker name is what the dashboard knows the phone by: any name of its own is right
    let workerOk = !!c.worker && /^[A-Za-z0-9._@-]{1,64}$/.test(c.worker) && !(names && names.taken && names.taken(c.worker));
    if (!c.worker) bad.push('no worker name');
    else if (!workerOk) bad.push('worker name ' + c.worker.slice(0, 40).replace(/[^A-Za-z0-9._@-]/g, '?') + ' belongs to another phone');
    if (want.threads && c.threads !== null && c.threads !== want.threads) bad.push(c.threads + ' threads');
    return { ok: bad.length === 0, have: bad.length ? bad.join(', ') : 'as expected', worker: workerOk ? c.worker : null, wallet: R.test(c.wallet) ? c.wallet : null };
}

module.exports = { readConf, compareConf, MAX };
