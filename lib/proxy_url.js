// The address phones reach this proxy at: farm.proxyUrl, else this machine's first LAN address and the
// dashboard port. It is written into every phone's boot script and miner settings, so a value that moved by
// itself would make the whole farm look drifted: an address found once is kept for as long as this machine
// has it, and also while the network is down.

const os = require('os');

let found = null, seen = [], ts = 0;

function lanAddresses() {
    if (Date.now() - ts > 10000) {
        let { isLan } = require('./registry.js');
        seen = Object.values(os.networkInterfaces()).flat().filter(a => a && (a.family === 'IPv4' || a.family === 4) && !a.internal && isLan(a.address)).map(a => a.address);
        ts = Date.now();
    }
    return seen;
}

function proxyUrl(config) {
    let f = (config && config.farm) || {}, d = (config && config.dashboard) || {};
    if (f.proxyUrl) return String(f.proxyUrl);
    let list = lanAddresses();
    if (list.length && !list.includes(found)) found = list[0];
    return found ? 'http://' + found + ':' + (d.port || 8080) : '';
}

// host part of proxyUrl, or null
function proxyHost(config) { return (proxyUrl(config).match(/^https?:\/\/([^:/]+)/) || [])[1] || null; }

module.exports = { proxyUrl, proxyHost, lanAddresses };
