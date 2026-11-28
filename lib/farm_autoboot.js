// magisk-autoboot (github.com/anasfanani/magisk-autoboot): the phone boots by itself when power
// comes back. Two builds per release: "-simple" works on the Galaxy S8 (SM-G950*); every other
// model, the S8+ (SM-G955) included until confirmed, gets the standard one. Farm profile: magiskAutoboot = "auto" (by model, the default),
// "simple", "standard" or "none" (not managed); magiskAutobootVersion picks the release.
//
// The release zips are downloaded once to data/modules on the box and checked against the
// SHA-256 below before anything is sent to a phone. Installing goes through `magisk
// --install-module`; it takes effect at the next reboot, which the farm never does by itself.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RELEASES = {
    'v2.0.0': {
        simple: { file: 'Magisk-Autoboot-v2.0.0-simple.zip', sha256: 'bb46c64828e721bc32ff91ec60eec4f999ee136aa01745867634dae683a01601' },
        standard: { file: 'Magisk-Autoboot-v2.0.0.zip', sha256: 'e0a08598fa124423ad99e8bb4b0f6d3f928780127f9650648a81a6b1c11c4a48' }
    }
};
const URL = (ver, file) => 'https://github.com/anasfanani/magisk-autoboot/releases/download/' + ver + '/' + file;

// which build a phone should have
function wantVariant(profile, model) {
    let v = String(profile.magiskAutoboot || 'auto').toLowerCase();
    if (v === 'none' || v === 'off' || v === 'false') return null;
    if (v === 'simple' || v === 'standard') return v;
    return /^SM-G950/i.test(String(model || '')) ? 'simple' : 'standard';   // S8 only; the S8+ (G955) gets standard until confirmed
}

// read-only, as root: id, version, build (simple sets sys.powerctl itself, standard runs autoboot.sh) and state
const CHECK = String.raw`
for d in /data/adb/modules/*autoboot* /data/adb/modules_update/*autoboot*; do [ -d $d ] || continue; f=$d/scripts/files/init.autoboot.rc; k=unknown; grep -q sys.powerctl $f 2>/dev/null && k=simple; grep -q autoboot.sh $f 2>/dev/null && k=standard; s=enabled; [ -f $d/disable ] && s=disabled; [ -f $d/remove ] && s=removing; case $d in *modules_update*) s=pending;; esac; echo "ab=$(sed -n 's/^version=//p' $d/module.prop),$k,$s"; done
`;

function evaluate(kv, want, version) {
    let raw = kv.ab;   // parseKv keeps the last line; a pending update comes after the installed one
    if (!raw) return { ok: false, have: 'not installed' };
    let [ver, kind, state] = raw.split(',');
    let have = ver + ' ' + kind + (state !== 'enabled' ? ' (' + (state === 'pending' ? 'installed, takes effect at the next reboot' : state) + ')' : '');
    let ok = kind === want && ver === version && (state === 'enabled' || state === 'pending');
    return { ok, have, pending: state === 'pending' };
}

// the verified zip on the box (downloaded the first time)
async function ensureZip(dataDir, version, variant) {
    let rel = RELEASES[version] && RELEASES[version][variant];
    if (!rel) throw new Error('no known ' + variant + ' build for ' + version);
    let dir = path.join(dataDir, 'modules'), file = path.join(dir, rel.file);
    let sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    if (fs.existsSync(file) && sha(file) === rel.sha256) return file;
    fs.mkdirSync(dir, { recursive: true });
    let res = await fetch(URL(version, rel.file));
    if (!res.ok) throw new Error('download failed: HTTP ' + res.status);
    let buf = Buffer.from(await res.arrayBuffer());
    let got = crypto.createHash('sha256').update(buf).digest('hex');
    if (got !== rel.sha256) throw new Error('downloaded ' + rel.file + ' does not match its known SHA-256, not used');
    fs.writeFileSync(file + '.tmp', buf); fs.renameSync(file + '.tmp', file);
    return file;
}

module.exports = { RELEASES, wantVariant, evaluate, ensureZip, CHECK, URL };
