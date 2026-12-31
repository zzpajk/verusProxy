// What the hub on the proxy machine (lib/usb_hub.js) and the helper on a slave (slave/helper.js) share.
//
// A slave opens every connection itself, over TLS with a key only it and the proxy have (a pre-shared key: it
// encrypts and proves who is on either side, without certificates). The first line of a connection is JSON and
// says what it is for. One connection per slave stays open and carries JSON lines both ways; every stream to or
// from a phone gets a connection of its own and carries raw bytes after that first line.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TLS = {
    // ChaCha20 first: fast also on machines without AES in hardware
    ciphers: 'ECDHE-PSK-CHACHA20-POLY1305:ECDHE-PSK-AES256-CBC-SHA384',
    minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
    // no resuming: that would skip the check whether the key is still wanted
    secureOptions: crypto.constants.SSL_OP_NO_TICKET,
    allowHalfOpen: true
};
const FILES = ['helper.js', 'wire.js'];

// connect two sockets: what comes in on one goes out on the other. What was received before an orderly close
// is still delivered; when one side breaks off, so does the other
function join(a, b) {
    for (let [x, y] of [[a, b], [b, a]]) {
        x.on('error', () => {});
        x.on('close', () => {
            if (!x.readableEnded || y.destroyed) return y.destroy();
            y.end(); y.resume();
            setTimeout(() => y.destroy(), 10000).unref();
        });
        if (x.destroyed) y.destroy();
    }
    a.pipe(b); b.pipe(a);
}

// JSON lines until onLine returns true; whatever follows stays in the socket for its next reader
function lines(sock, onLine) {
    let buf = Buffer.alloc(0);
    let on = () => {
        let d;
        while ((d = sock.read()) !== null) {
            buf = Buffer.concat([buf, d]);
            let i;
            while ((i = buf.indexOf(10)) >= 0) {
                let m;
                try { m = JSON.parse(buf.subarray(0, i)); } catch (e) { return sock.destroy(); }
                buf = buf.subarray(i + 1);
                if (!m || typeof m !== 'object') return sock.destroy();
                if (onLine(m)) {
                    sock.off('readable', on);
                    if (buf.length) sock.unshift(buf);
                    return;
                }
            }
            if (buf.length > 4 << 20) return sock.destroy();
        }
    };
    sock.on('readable', on);
}
function say(sock, m) { if (sock && !sock.destroyed && sock.writable) sock.write(JSON.stringify(m) + '\n'); }

// the helper's own files and a short stamp of them: the proxy sends a slave the files when its stamp differs
function readFiles(dir) {
    let files = {};
    for (let f of FILES) files[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    return files;
}
function stampOf(files) {
    let h = crypto.createHash('sha256');
    for (let f of FILES) h.update(f + '\0' + files[f] + '\0');
    return h.digest('hex').slice(0, 12);
}

module.exports = { TLS, FILES, join, lines, say, readFiles, stampOf };
