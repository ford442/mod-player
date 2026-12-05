/**
 * Byte-exact fixtures for the edge-case smoke (#564): the files a user can throw at the player that a
 * well-formed song never is. Everything is generated, so nothing binary is committed and a failure can
 * be reproduced from the numbers alone.
 */

/** A file with no bytes in it. */
export const zeroByte = () => new Uint8Array(0);

/** The first `fraction` of a module — a download that stopped, a disk that filled. */
export const truncated = (bytes, fraction) => bytes.slice(0, Math.max(1, Math.floor(bytes.length * fraction)));

/** Deterministic noise (xorshift32): not a module in any format. */
export function noise(length, seed = 0x2545f491) {
  const out = new Uint8Array(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

/** A real file in a format the player does not play: the 8-byte PNG signature, an IHDR and noise. */
export function pngLike(length = 4096) {
  const out = noise(length, 0x1234567);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  return out;
}

/** Plain text — what happens when someone drops their notes file on the player. */
export const textFile = () => new TextEncoder().encode('This is not a tracker module.\nIt is a text file.\n'.repeat(64));

/** `module` followed by zeros up to `total` bytes: a valid song inside a very large file. */
export function padded(module, total) {
  if (total < module.length) throw new RangeError('padded: total is smaller than the module');
  const out = new Uint8Array(total);
  out.set(module);
  return out;
}

/**
 * An Impulse Tracker module that really uses `channels` channels (default 64, IT's maximum): one
 * looping 8-bit sample, one 64-row pattern in which every channel plays a note on rows 0, 16, 32 and 48.
 * Every channel is enabled in the header, so libopenmpt reports `channels` channels.
 */
export function itWithChannels(channels = 64, title = '64 channel stress') {
  if (channels < 1 || channels > 64) throw new RangeError('IT has 1..64 channels');
  const enc = new TextEncoder();
  const ordNum = 2;
  const smpNum = 1;
  const patNum = 1;
  const ordersOff = 0xc0;
  const smpPtrOff = ordersOff + ordNum;
  const patPtrOff = smpPtrOff + smpNum * 4;
  const smpHeaderOff = patPtrOff + patNum * 4;
  const sampleLen = 256;
  const smpDataOff = smpHeaderOff + 0x50;
  const patOff = smpDataOff + sampleLen;

  // Pattern data: on a "note row" every channel carries note + instrument + a volume; other rows are empty.
  const packed = [];
  for (let row = 0; row < 64; row++) {
    if (row % 16 === 0) {
      for (let ch = 0; ch < channels; ch++) {
        packed.push((ch + 1) | 0x80, 0x03 | 0x04, 48 + (ch % 24), 1, 32 + (ch % 16)); // channel+mask follow, note, sample 1, volume
      }
    }
    packed.push(0); // end of row
  }

  const total = patOff + 8 + packed.length;
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  const str = (off, s, n) => buf.set(enc.encode(s).subarray(0, n), off);

  str(0x00, 'IMPM', 4);
  str(0x04, title, 26);
  dv.setUint16(0x1e, 0x1004, true);
  dv.setUint16(0x20, ordNum, true);
  dv.setUint16(0x22, 0, true);
  dv.setUint16(0x24, smpNum, true);
  dv.setUint16(0x26, patNum, true);
  dv.setUint16(0x28, 0x0214, true); // Cwt/v: Impulse Tracker 2.14
  dv.setUint16(0x2a, 0x0214, true); // Cmwt
  dv.setUint16(0x2c, 0x0009, true); // stereo + linear slides
  buf[0x30] = 128;
  buf[0x31] = 48;
  buf[0x32] = 6;
  buf[0x33] = 125;
  buf[0x34] = 128;
  for (let ch = 0; ch < 64; ch++) {
    buf[0x40 + ch] = 32; // centre, enabled
    buf[0x80 + ch] = 64;
  }
  buf[ordersOff] = 0;
  buf[ordersOff + 1] = 255;
  dv.setUint32(smpPtrOff, smpHeaderOff, true);
  dv.setUint32(patPtrOff, patOff, true);

  str(smpHeaderOff, 'IMPS', 4);
  str(smpHeaderOff + 0x04, 'square.raw', 12);
  buf[smpHeaderOff + 0x11] = 64;
  buf[smpHeaderOff + 0x12] = 0x01 | 0x10; // present, looped
  buf[smpHeaderOff + 0x13] = 64;
  str(smpHeaderOff + 0x14, 'square', 26);
  buf[smpHeaderOff + 0x2e] = 0x01; // signed PCM
  buf[smpHeaderOff + 0x2f] = 32;
  dv.setUint32(smpHeaderOff + 0x30, sampleLen, true);
  dv.setUint32(smpHeaderOff + 0x34, 0, true); // loop start
  dv.setUint32(smpHeaderOff + 0x38, sampleLen, true); // loop end
  dv.setUint32(smpHeaderOff + 0x3c, 8363, true);
  dv.setUint32(smpHeaderOff + 0x48, smpDataOff, true);
  for (let i = 0; i < sampleLen; i++) buf[smpDataOff + i] = i < sampleLen / 2 ? 0x40 : 0xc0;

  dv.setUint16(patOff, packed.length, true);
  dv.setUint16(patOff + 2, 64, true);
  buf.set(packed, patOff + 8);
  return buf;
}
