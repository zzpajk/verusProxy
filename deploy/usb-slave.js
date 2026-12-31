#!/usr/bin/env node
// The slave computers with the USB phones, from the command line. Run in the verusProxy folder:
//   node deploy/usb-slave.js add tiny-1       prints the command to run on that computer
//   node deploy/usb-slave.js list
//   node deploy/usb-slave.js remove tiny-1    it can't connect any more
const config = require('../lib/config.js').load();
const usb = require('../lib/usb.js');

let [what, name] = process.argv.slice(2);
if (what === 'list') {
    let s = Object.entries(usb.readSlaves(config));
    console.log(s.length ? s.map(([n, x]) => `${n}  (added ${new Date(x.added).toISOString().slice(0, 10)})`).join('\n') : 'no slaves yet');
} else if ((what === 'add' || what === 'remove') && name) {
    let r = usb[what + 'Slave'](config, name);
    if (!r.ok) { console.error(r.error); process.exit(1); }
    if (what === 'remove') console.log('removed ' + name);
    else console.log(`Run this on ${r.name} (it holds that slave's key, so keep it to yourself):\n\n${r.command}\n`);
    if (what === 'add' && !(config.usb || {}).enabled) console.log('USB is still off: set "usb": { "enabled": true } in config.local.json and restart the proxy.');
} else {
    console.error('usage: node deploy/usb-slave.js add NAME | list | remove NAME');
    process.exit(1);
}
