// H.264 from a phone's encoder, repackaged as fragmented MP4: the one form of video every browser plays
// from a script on a plain http:// page (WebCodecs needs https). No re-encoding, only new wrapping.

const box = (type, ...parts) => {
    let body = Buffer.concat(parts), head = Buffer.alloc(8);
    head.writeUInt32BE(body.length + 8, 0); head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
};
const full = (type, version, flags, ...parts) => box(type, u32((version << 24 | flags) >>> 0), ...parts);
const u32 = (...v) => { let b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4)); return b; };
const u16 = (...v) => { let b = Buffer.alloc(2 * v.length); v.forEach((x, i) => b.writeUInt16BE(x & 0xffff, i * 2)); return b; };
const u64 = (v) => { let b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(v)); return b; };
const zero = (n) => Buffer.alloc(n);
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

const TIMESCALE = 1000;

// the NAL units in a piece of Annex B stream (start codes 00 00 01 or 00 00 00 01)
function nals(buf) {
    let out = [], start = -1, i = 0;
    for (;;) {
        let at = buf.indexOf('\0\0\x01', i, 'latin1');
        let end = at < 0 ? buf.length : at;
        if (start >= 0) {
            while (end > start && buf[end - 1] === 0) end--;      // zeros before a start code are padding
            if (end > start) out.push(buf.subarray(start, end));
        }
        if (at < 0) return out;
        start = i = at + 3;
    }
}

// SPS and PPS from the encoder's config packet: { sps, pps, codec }, or null
function parseConfig(buf) {
    let list = nals(buf), sps = list.find(n => (n[0] & 31) === 7), pps = list.find(n => (n[0] & 31) === 8);
    if (!sps || !pps || sps.length < 4) return null;
    return { sps: Buffer.from(sps), pps: Buffer.from(pps), codec: 'avc1.' + sps.subarray(1, 4).toString('hex') };
}

// the start of the stream: what the video is, without a length, which tells the browser it is live
function initSegment(cfg, width, height) {
    let avcC = box('avcC', Buffer.from([1, cfg.sps[1], cfg.sps[2], cfg.sps[3], 0xff, 0xe1]), u16(cfg.sps.length), cfg.sps, Buffer.from([1]), u16(cfg.pps.length), cfg.pps);
    let avc1 = box('avc1', zero(6), u16(1), zero(16), u16(width, height), u32(0x480000, 0x480000), zero(4), u16(1), zero(32), u16(0x18, 0xffff), avcC);
    let stbl = box('stbl', full('stsd', 0, 0, u32(1), avc1), full('stts', 0, 0, u32(0)), full('stsc', 0, 0, u32(0)), full('stsz', 0, 0, u32(0, 0)), full('stco', 0, 0, u32(0)));
    let minf = box('minf', full('vmhd', 0, 1, zero(8)), box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))), stbl);
    let mdia = box('mdia', full('mdhd', 0, 0, u32(0, 0, TIMESCALE, 0), u16(0x55c4, 0)), full('hdlr', 0, 0, u32(0), Buffer.from('vide'), zero(12), Buffer.from('screen\0')), minf);
    let tkhd = full('tkhd', 0, 3, u32(0, 0, 1, 0, 0), zero(8), u16(0, 0, 0, 0), MATRIX, u32(width * 65536, height * 65536));
    let mvhd = full('mvhd', 0, 0, u32(0, 0, TIMESCALE, 0, 0x10000), u16(0x0100, 0), zero(8), MATRIX, zero(24), u32(2));
    return Buffer.concat([
        box('ftyp', Buffer.from('isom'), u32(0x200), Buffer.from('isomiso6avc1mp41')),
        box('moov', mvhd, box('trak', tkhd, mdia), box('mvex', full('trex', 0, 0, u32(1, 1, 0, 0, 0))))
    ]);
}

// one frame as a fragment of its own. time and duration in milliseconds of the video's own clock
function fragment(seq, time, duration, key, annexB) {
    let data = Buffer.concat(nals(annexB).filter(n => { let t = n[0] & 31; return t !== 7 && t !== 8 && t !== 9; }).flatMap(n => [u32(n.length), n]));
    let flags = key ? 0x02000000 : 0x01010000;
    let moof = (offset) => box('moof', full('mfhd', 0, 0, u32(seq)), box('traf',
        full('tfhd', 0, 0x020000, u32(1)),                            // offsets count from this moof
        full('tfdt', 1, 0, u64(time)),
        full('trun', 0, 0x000701, u32(1, offset, duration, data.length, flags))));
    return Buffer.concat([moof(moof(0).length + 8), box('mdat', data)]);
}

module.exports = { nals, parseConfig, initSegment, fragment };
