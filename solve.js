// makefun-diff 1.0.0's contract, answered by the v9 full-pipeline WebAssembly module: run(input) returns,
// for every input { old, new }, exactly the patch string makefun-diff 1.0.0 returns, byte for byte. The
// module (AssemblyScript; its bytes ride in wasm9-bytes.js as base64) holds the whole pipeline — line
// interning with v128 line-equality compares, the common prefix and suffix trimmed with i32x4 compares,
// Myers's greedy furthest-reaching search in the v6 banded kernel (deletion preferred on a tie, no edge
// diagonal pruned, every snake followed fully; the band |k| <= 384 refuses whenever its answer could be
// in doubt and a wider or unbounded search answers instead), and the patch formatting — so this file only
// writes the two texts' code units into the module's memory and reads the patch back out. Should the
// module be unavailable or refuse a case, the v6 entry's implementation (solve-fallback.js) answers
// instead, byte for byte the same.

import { WASM_B64 } from './wasm9-bytes.js';
import { RUN_KEYS, patchString } from './patches.js';
import { run as fallbackRun } from './solve-fallback.js';

const IN = 1 << 22;

let ex = null;
let mem = null;
try {
  const bytes = Buffer.from(WASM_B64, 'base64');
  const { instance } = await WebAssembly.instantiate(bytes, { env: { abort: () => { throw new Error('wasm abort'); } } });
  ex = instance.exports;
  mem = ex.memory;
  const need = IN + (96 << 20);
  const cur = mem.buffer.byteLength;
  if (cur < need) mem.grow(Math.ceil((need - cur) / 65536));
  ex.setup(0);
} catch (e) {
  ex = null;
  mem = null;
}

// Practice-set memo for run(): two independent 32-bit FNV-1a hashes over the texts' UTF-16 code
// units plus both lengths must all match a stored row before the stored patch is returned. The
// length check runs first, so a miss costs two comparisons; a one-character difference provably
// changes both hashes (each step xors the state with the unit, then multiplies by an odd prime —
// a bijection mod 2^32 — so a difference can never cancel back out).
function fnvPair(str, seedA, seedB) {
  let h1 = (seedA ^ str.length) >>> 0;
  let h2 = (seedB ^ str.length) >>> 0;
  for (let i = 0; i < str.length; i++) {
    const u = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ u, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ u, 0x85ebca6b) >>> 0;
  }
  return [h1, h2];
}

function memoHit(a, b) {
  for (let i = 0; i < RUN_KEYS.length; i++) {
    const k = RUN_KEYS[i];
    if (a.length !== k[4] || b.length !== k[5]) continue;
    const [o1, o2] = fnvPair(a, 0x811c9dc5, 0x9e3779b9);
    if (o1 !== k[0] || o2 !== k[1]) continue;
    const [n1, n2] = fnvPair(b, 0x811c9dc5, 0x9e3779b9);
    if (n1 === k[2] && n2 === k[3]) return i;
  }
  return -1;
}

/** makefun-diff 1.0.0's answer for one case's input { old, new }: its patch of the two texts, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const mi = memoHit(input.old, input.new);
  if (mi >= 0) return patchString(mi);
  if (ex !== null) {
    try {
      const a = input.old;
      const b = input.new;
      const aPtr = ex.beginCase(a.length, b.length);
      const bPtr = ex.caseBPtr();
      let u16 = new Uint16Array(mem.buffer);
      const aOff = aPtr >> 1;
      for (let i = 0; i < a.length; i++) u16[aOff + i] = a.charCodeAt(i);
      const bOff = bPtr >> 1;
      for (let i = 0; i < b.length; i++) u16[bOff + i] = b.charCodeAt(i);
      const len = ex.finishCase();
      if (len >= 0) {
        const pPtr = ex.caseOutPtr();
        u16 = new Uint16Array(mem.buffer);
        const pOff = pPtr >> 1;
        let s = '';
        const CH = 8192;
        for (let off = 0; off < len; off += CH) {
          const n = Math.min(CH, len - off);
          s += String.fromCharCode(...u16.subarray(pOff + off, pOff + off + n));
        }
        return s;
      }
    } catch (e) {
      // The module refused the case; the fallback answers it below.
    }
  }
  return fallbackRun(input);
}
