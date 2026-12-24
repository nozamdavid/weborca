const SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const SINES = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);

/** The MD5 checksum in uppercase hexadecimal, as sliced packages carry it. The browser's own crypto leaves MD5 out. */
export function md5(bytes: Uint8Array): string {
  const whole = bytes.length - (bytes.length % 64);
  const tail = new Uint8Array(bytes.length - whole < 56 ? 64 : 128);
  tail.set(bytes.subarray(whole));
  tail[bytes.length - whole] = 0x80;
  const end = new DataView(tail.buffer);
  end.setUint32(tail.length - 8, bytes.length * 8, true);
  end.setUint32(tail.length - 4, Math.floor(bytes.length / 2 ** 29), true);

  const state = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
  const words = new Int32Array(16);
  const digest = (source: Uint8Array, length: number) => {
    for (let at = 0; at < length; at += 64) {
      for (let i = 0; i < 16; i++) {
        const byte = at + i * 4;
        words[i] = source[byte] | source[byte + 1] << 8 | source[byte + 2] << 16 | source[byte + 3] << 24;
      }
      let [a, b, c, d] = state;
      for (let i = 0; i < 64; i++) {
        const round = i >> 4;
        const mixed = round === 0 ? (b & c) | (~b & d) : round === 1 ? (d & b) | (~d & c) : round === 2 ? b ^ c ^ d : c ^ (b | ~d);
        const word = words[(round === 0 ? i : round === 1 ? 5 * i + 1 : round === 2 ? 3 * i + 5 : 7 * i) & 15];
        const sum = (a + mixed + SINES[i] + word) | 0;
        const shift = SHIFTS[round * 4 + (i & 3)];
        a = d; d = c; c = b;
        b = (b + (sum << shift | sum >>> (32 - shift))) | 0;
      }
      state[0] += a; state[1] += b; state[2] += c; state[3] += d;
    }
  };
  digest(bytes, whole);
  digest(tail, tail.length);
  return [...new Uint8Array(state.buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
}
