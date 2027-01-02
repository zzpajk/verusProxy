// A new phone that shows up by itself gets into the device list. Today that is a phone plugged into a USB slave;
// the function knows nothing about the cable, so other ways for a phone to report itself can use it too.
//
// enroll({ serial, ip, model, via, slave, board, port, tag, name }) -> { ok, name, added } or { ok: false, error }
//   serial, ip: how ADB reaches it. name and tag: only when someone chose them, else they are found here

const { samePhone, identOf, cleanName, nameProblem } = require('./device_names.js');
const { onlyMined } = require('./usb.js');

module.exports = function ({ stats, registry, tags }) {
    return async function enroll(phone) {
        let ids = await registry.readIds(registry.adb.serial(phone.ip));
        if (!ids.serial && !ids.androidId) return { ok: false, error: 'the phone does not say who it is, trying again in a minute' };
        let id = { serial: ids.serial || phone.serial, androidId: ids.androidId, model: ids.model || phone.model, marketName: ids.marketName, ip: phone.ip };

        // (from here to the end nothing waits, so two phones at the same time can't get the same name)
        // the list may have it already, found on WiFi before. Or its miner has just logged in from this address: then
        // it goes on under the miner's name
        let have = null, isNew = true;
        for (let [n, w] of stats.workers) {
            let same = samePhone(identOf(w), id);
            if (same === true || (same === null && w.ip === phone.ip)) { have = n; isNew = onlyMined(w); if (same) break; }
        }
        let name = have || cleanName(phone.name) || registry.nameFor(id);
        if (!have) {
            let bad = nameProblem(stats, name, phone.ip, id);
            if (bad) return { ok: false, error: bad };
            stats.addManual(name, phone.ip);
        }
        if (isNew) {
            let tag = phone.tag && tags.change([name], phone.tag, true);
            if (tag && !tag.ok) console.log(`enroll: ${name} got no tag: ${tag.error}`);
            console.log(`enroll: new phone ${name} (${id.model || '?'}, ${phone.serial}) on ${phone.via === 'usb' ? `USB: ${phone.slave}, port ${phone.path || '?'}` : phone.ip}`);
        }
        let w = stats.workers.get(name);
        if (phone.via === 'usb') { w.usbSerial = phone.serial; stats.setIp(w, phone.ip); }
        if (id.androidId) w.androidId = id.androidId;
        if (id.serial) w.serial = id.serial;
        registry.checkOne(name).catch(() => {});
        return { ok: true, name, added: isNew };
    };
};
