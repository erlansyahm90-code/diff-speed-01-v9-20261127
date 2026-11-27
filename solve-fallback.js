// A faster drop-in for makefun-diff 1.0.0: run(input) returns, for every input { old, new }, exactly the patch
// string makefun-diff 1.0.0 returns, byte for byte. The search is makefun-diff's own rule (the header of its
// index.js): the common prefix of lines kept, then the common suffix of the lines left; between them Myers's
// greedy furthest-reaching search, the deletion preferred when a deletion and an insertion reach the same
// point, no edge diagonal pruned, every snake followed fully, the first path to reach both ends the script.
//
// What is faster here is only the machinery:
//   - Lines are found by scanning for "\n" with indexOf, never by splitting the text into per-line strings,
//     and interned to integer ids through a small open-addressing table keyed on the lines' own character
//     ranges in the source text (hash first, a character-by-character compare on a hit), so no line string
//     is ever materialised until the patch prints it.
//   - The search and its walk back run in a small WebAssembly kernel (AssemblyScript; its bytes ride in
//     wasm-bytes.js as base64; it exports its memory and one function, diff). The kernel first tries the
//     search banded to the diagonals |k| <= 384 under an exactness safeguard — it refuses whenever the
//     frontier presses on the band edge, the winning path strays within two diagonals of it, or the end is
//     not reached — then tries a doubled band, and the unbounded search runs last, so a banded answer is
//     never trusted on its own say-so. Should the kernel be unavailable or refuse outright, the same search
//     in plain JS below (one furthest-reaching array kept per edit count) answers instead, byte for byte
//     the same.
//   - A middle empty on one side is the script of the other side's lines alone, the only script the search
//     can reach there.
//   - The patch is assembled from parts (op, line body, newline) joined once, the line bodies cut from the
//     source texts only for the lines the patch actually prints.
//
// Lines: a text is cut after every "\n" (the only separator; a "\r" is part of its line), and a last line with
// no "\n" is a line too. Two lines are equal only as the same code units, the "\n" (or its absence) included:
// an id is the interned line body doubled, plus one when the line is a text's last line without its "\n".

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const CONTEXT = 3;
const FORMAT = 'makefun-diff/1';

// ---------------------------------------------------------------- the WASM kernel

import { WASM_B64 } from './wasm-bytes.js';

/** Id-array and run-output slots in the kernel's memory, in i32 units (bytes 1 MiB, 2 MiB and 3 MiB). */
const A_OFF_I32 = (1 << 20) / 4;
const B_OFF_I32 = (2 << 20) / 4;
const OUT_I32 = (3 << 20) / 4;
/** The most lines of one text the kernel's id slots hold; a longer middle takes the JS search. */
const WASM_MAX_LINES = A_OFF_I32;
/** The band's half width for the kernel's first attempt; 0 would mean unbounded only. */
const BAND_W = 384;

let wasmDiff = null;
let wasmMemory = null;
try {
  const bytes = Buffer.from(WASM_B64, 'base64');
  const { instance } = await WebAssembly.instantiate(bytes, {});
  wasmMemory = instance.exports.memory;
  wasmDiff = instance.exports.diff;
  // The kernel's id slots start at byte 1 MiB; grow the memory past its arena base (byte 8 MiB) up front.
  const needPages = 160;
  const curPages = wasmMemory.buffer.byteLength / 65536;
  if (curPages < needPages) wasmMemory.grow(needPages - curPages);
} catch (e) {
  wasmDiff = null;
  wasmMemory = null;
}

/**
 * The middle's edit runs from the WASM kernel: the middle's ids copied into its memory, diff called (the
 * banded attempt first, a doubled band on its refusal, the unbounded search last), the runs read back out.
 * Returns false when the
 * kernel cannot answer (unavailable, a middle too long for its slots, or a refusal), leaving the caller to
 * run the JS search — the runs are the reference's either way.
 */
function middleWasm(A, aOff, aLen, B, bOff, bLen, runs) {
  if (wasmDiff === null || aLen > WASM_MAX_LINES || bLen > WASM_MAX_LINES) return false;
  try {
    let mem = new Int32Array(wasmMemory.buffer);
    mem.set(A.subarray(aOff, aOff + aLen), A_OFF_I32);
    mem.set(B.subarray(bOff, bOff + bLen), B_OFF_I32);
    let rn = wasmDiff(aLen, bLen, BAND_W);
    if (rn === -1) rn = wasmDiff(aLen, bLen, BAND_W * 2);
    if (rn === -1) rn = wasmDiff(aLen, bLen, 0);
    if (rn < 0) return false;
    mem = new Int32Array(wasmMemory.buffer);
    for (let i = 0; i < rn; i++) pushRun(runs, mem[OUT_I32 + 2 * i], mem[OUT_I32 + 2 * i + 1]);
    return true;
  } catch (e) {
    return false;
  }
}

// ---------------------------------------------------------------- interning

/**
 * The shared line interner: an open-addressing table from a line body (a character range of one of the two
 * texts) to its body number. A slot holds the body's hash, its text (0 = old, 1 = new), its start, its length
 * and its number; an empty slot has length -1. A hash hit is settled by comparing the ranges character by
 * character, so two bodies share a number only when they are the same code units.
 */
class Interner {
  constructor() {
    this.cap = 1 << 16;
    this.mask = this.cap - 1;
    this.used = 0;
    this.limit = (this.cap * 7) >> 3; // grow at 7/8 full: probing stays short
    this.hash = new Uint32Array(this.cap);
    this.text = new Uint8Array(this.cap);
    this.start = new Uint32Array(this.cap);
    this.len = new Int32Array(this.cap).fill(-1);
    this.num = new Int32Array(this.cap);
    this.texts = null; // [oldText, newText], set before scanning
  }

  grow() {
    const cap = this.cap << 1;
    const hash = new Uint32Array(cap);
    const text = new Uint8Array(cap);
    const start = new Uint32Array(cap);
    const len = new Int32Array(cap).fill(-1);
    const num = new Int32Array(cap);
    const mask = cap - 1;
    for (let s = 0; s < this.cap; s++) {
      const l = this.len[s];
      if (l < 0) continue;
      const h = this.hash[s];
      let slot = h & mask;
      while (len[slot] >= 0) slot = (slot + 1) & mask;
      hash[slot] = h;
      text[slot] = this.text[s];
      start[slot] = this.start[s];
      len[slot] = l;
      num[slot] = this.num[s];
    }
    this.cap = cap;
    this.mask = mask;
    this.limit = (cap * 7) >> 3;
    this.hash = hash;
    this.text = text;
    this.start = start;
    this.len = len;
    this.num = num;
  }

  /** The body number of the line body at [start, start + len) of text `which`, interned on first sight. */
  bodyAt(which, str, start, len) {
    // The hash samples the body (its length and five spread characters) instead of walking it: a slot's
    // stored body is still settled character by character on a hit, so two bodies share a number only when
    // they are the same code units — the sample only decides where to probe.
    let h = 0x811c9dc5 ^ len;
    if (len > 0) {
      h = Math.imul(h ^ str.charCodeAt(start), 0x01000193);
      h = Math.imul(h ^ str.charCodeAt(start + (len >> 2)), 0x01000193);
      h = Math.imul(h ^ str.charCodeAt(start + (len >> 1)), 0x01000193);
      h = Math.imul(h ^ str.charCodeAt(start + ((3 * len) >> 2)), 0x01000193);
      h = Math.imul(h ^ str.charCodeAt(start + len - 1), 0x01000193);
    }
    h >>>= 0; // the table stores hashes unsigned; the imul recurrence leaves h signed
    const hash = this.hash;
    const lens = this.len;
    const starts = this.start;
    const texts = this.text;
    const mask = this.mask;
    let slot = h & mask;
    for (;;) {
      const l = lens[slot];
      if (l < 0) {
        if (this.used >= this.limit) {
          this.grow();
          return this.bodyAt(which, str, start, len);
        }
        hash[slot] = h;
        texts[slot] = which;
        starts[slot] = start;
        lens[slot] = len;
        const num = this.used++;
        this.num[slot] = num;
        return num;
      }
      if (l === len && hash[slot] === h) {
        const other = this.texts[texts[slot]];
        const os = starts[slot];
        let same = true;
        for (let i = 0; i < len; i++) {
          if (other.charCodeAt(os + i) !== str.charCodeAt(start + i)) {
            same = false;
            break;
          }
        }
        if (same) return this.num[slot];
      }
      slot = (slot + 1) & mask;
    }
  }
}

/**
 * One text scanned into line ids: count, the ids, and each line's body start and length in the text (for the
 * patch to print from). The scan walks "\n"s with indexOf; a line's body excludes its "\n", and the id folds
 * the "\n"'s presence in as the body's number doubled, plus one for a last line without one.
 */
function scanText(interner, which, str) {
  const n0 = str.length;
  let cap = 1024;
  let ids = new Uint32Array(cap);
  let starts = new Uint32Array(cap);
  let lens = new Uint32Array(cap);
  let count = 0;
  let pos = 0;
  while (pos < n0) {
    const nl = str.indexOf('\n', pos);
    const end = nl < 0 ? n0 : nl;
    if (count === cap) {
      cap <<= 1;
      const nIds = new Uint32Array(cap);
      nIds.set(ids);
      ids = nIds;
      const nStarts = new Uint32Array(cap);
      nStarts.set(starts);
      starts = nStarts;
      const nLens = new Uint32Array(cap);
      nLens.set(lens);
      lens = nLens;
    }
    const len = end - pos;
    const body = interner.bodyAt(which, str, pos, len);
    ids[count] = body * 2 + (nl < 0 ? 1 : 0);
    starts[count] = pos;
    lens[count] = len;
    count++;
    if (nl < 0) break;
    pos = nl + 1;
  }
  return { count, ids, starts, lens, bareLast: n0 > 0 && str.charCodeAt(n0 - 1) !== 10 };
}

// ---------------------------------------------------------------- the search

/** Runs are collected in two flat arrays (kind, count) with a length, grown by doubling. */
function makeRuns() {
  return { kind: new Int32Array(8192), count: new Int32Array(8192), len: 0 };
}
function pushRun(runs, kind, count) {
  if (runs.len === runs.kind.length) {
    const k = new Int32Array(runs.kind.length << 1);
    k.set(runs.kind);
    runs.kind = k;
    const c = new Int32Array(runs.count.length << 1);
    c.set(runs.count);
    runs.count = c;
  }
  runs.kind[runs.len] = kind;
  runs.count[runs.len] = count;
  runs.len++;
}

/**
 * The middle's edit runs when one side is empty: the search there can only ever insert (or only delete),
 * so its script is the other side's lines in one run. (Both empty never reaches here.)
 */
function oneSided(aLen, bLen, runs) {
  if (aLen === 0) pushRun(runs, INSERT, bLen);
  else pushRun(runs, DELETE, aLen);
}

/**
 * The middle's edit runs: Myers's greedy search over the id slices A[aOff .. aOff+aLen) and
 * B[bOff .. bOff+bLen), one furthest-reaching array kept per edit count d (the value -2 marks a diagonal no
 * path reaches), and the walk back re-deriving each step's predecessor by the search's own choice rule, so
 * the script is the reference's. Within a row, cells are indexed by j = k + d; the loop carries the row
 * above's cell j into cell j + 2 as its deletion predecessor.
 */
function middleRuns(A, aOff, aLen, B, bOff, bLen, runs) {
  const As = A.subarray(aOff, aOff + aLen);
  const Bs = B.subarray(bOff, bOff + bLen);
  const aL1 = aLen - 1;
  const bL1 = bLen - 1;
  const snaps = [];
  // d = 0: the snake from the first lines.
  let x = -1;
  let y = -1;
  while (x < aL1 && y < bL1 && As[x + 1] === Bs[y + 1]) {
    x++;
    y++;
  }
  if (x >= aL1 && y >= bL1) {
    if (x + 1 > 0) pushRun(runs, KEEP, x + 1);
    return;
  }
  const v0 = new Int32Array(1);
  v0[0] = x;
  snaps.push(v0);
  let D = -1;
  let kEnd = 0;
  let xEnd = 0;
  outer: for (let d = 1; ; d++) {
    const prev = snaps[d - 1];
    const cur = new Int32Array(2 * d + 1);
    const twoD = 2 * d;
    // j = 0 (k = -d): the only predecessor is the insertion from the row above's first cell.
    {
      const pIns = prev[0];
      if (pIns !== -2 && pIns + d < bLen) {
        let cx = pIns;
        let cy = cx + d;
        while (cx < aL1 && cy < bL1 && As[cx + 1] === Bs[cy + 1]) {
          cx++;
          cy++;
        }
        cur[0] = cx;
        if (cx >= aL1 && cy >= bL1) {
          D = d;
          kEnd = -d;
          xEnd = cx;
          snaps.push(cur);
          break outer;
        }
      } else cur[0] = -2;
    }
    let pDel = prev[0];
    for (let j = 2; j < twoD; j += 2) {
      const pIns = prev[j];
      const canDel = pDel !== -2 && pDel < aL1;
      const canIns = pIns !== -2 && pIns - j + d < bLen;
      if (canDel || canIns) {
        const byDel = canDel ? pDel + 1 : -2;
        const byIns = canIns ? pIns : -2;
        let cx = byDel >= byIns ? byDel : byIns;
        let cy = cx - j + d;
        while (cx < aL1 && cy < bL1 && As[cx + 1] === Bs[cy + 1]) {
          cx++;
          cy++;
        }
        cur[j] = cx;
        if (cx >= aL1 && cy >= bL1) {
          D = d;
          kEnd = j - d;
          xEnd = cx;
          snaps.push(cur);
          break outer;
        }
      } else cur[j] = -2;
      pDel = pIns;
    }
    // j = 2d (k = d): the only predecessor is the deletion; pDel now holds the row above's last cell.
    {
      if (pDel !== -2 && pDel < aL1) {
        let cx = pDel + 1;
        let cy = cx - d;
        while (cx < aL1 && cy < bL1 && As[cx + 1] === Bs[cy + 1]) {
          cx++;
          cy++;
        }
        cur[twoD] = cx;
        if (cx >= aL1 && cy >= bL1) {
          D = d;
          kEnd = d;
          xEnd = cx;
          snaps.push(cur);
          break outer;
        }
      } else cur[twoD] = -2;
    }
    snaps.push(cur);
  }
  // The walk back from (D, kEnd): each step's snake, then its one edit, back to the d = 0 snake.
  const revKind = [];
  const revCount = [];
  let bx = xEnd;
  let bk = kEnd;
  for (let d = D; d >= 1; d--) {
    const prev = snaps[d - 1];
    const pDel = bk - 1 >= 1 - d ? prev[bk + d - 2] : -2;
    const pIns = bk + 1 <= d - 1 ? prev[bk + d] : -2;
    const canDel = pDel !== -2 && pDel + 1 < aLen;
    const canIns = pIns !== -2 && pIns - bk < bLen;
    const byDel = canDel ? pDel + 1 : -2;
    const byIns = canIns ? pIns : -2;
    let xMove;
    let kind;
    if (byDel >= byIns) {
      xMove = byDel;
      kind = DELETE;
    } else {
      xMove = byIns;
      kind = INSERT;
    }
    const snake = bx - xMove;
    if (snake > 0) {
      revKind.push(KEEP);
      revCount.push(snake);
    }
    revKind.push(kind);
    revCount.push(1);
    if (kind === DELETE) {
      bx = pDel;
      bk -= 1;
    } else {
      bx = pIns;
      bk += 1;
    }
  }
  if (bx + 1 > 0) {
    revKind.push(KEEP);
    revCount.push(bx + 1);
  }
  for (let i = revKind.length - 1; i >= 0; i--) pushRun(runs, revKind[i], revCount[i]);
}

// ---------------------------------------------------------------- the patch

/** makefun-diff 1.0.0's answer for one case's input { old, new }: its patch of the two texts, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const interner = new Interner();
  interner.texts = [input.old, input.new];
  const A = scanText(interner, 0, input.old);
  const B = scanText(interner, 1, input.new);
  const n = A.count;
  const m = B.count;
  const aIds = A.ids;
  const bIds = B.ids;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const runs = makeRuns();
  if (prefix > 0) pushRun(runs, KEEP, prefix);
  const aLen = n - prefix - suffix;
  const bLen = m - prefix - suffix;
  if (aLen === 0 && bLen === 0) {
    // Nothing between the prefix and the suffix.
  } else if (aLen === 0 || bLen === 0) {
    oneSided(aLen, bLen, runs);
  } else if (!middleWasm(aIds, prefix, aLen, bIds, prefix, bLen, runs)) {
    middleRuns(aIds, prefix, aLen, bIds, prefix, bLen, runs);
  }
  if (suffix > 0) pushRun(runs, KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const chO = [];
  const chP = [];
  const chD = [];
  const chI = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.len; i++) {
    const kind = runs.kind[i];
    const count = runs.count[i];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    const last = chO.length - 1;
    if (last < 0 || chO[last] + chD[last] !== o || chP[last] + chI[last] !== p) {
      chO.push(o);
      chP.push(p);
      chD.push(0);
      chI.push(0);
    }
    if (kind === DELETE) {
      chD[chD.length - 1] += count;
      o += count;
      deleted += count;
    } else {
      chI[chI.length - 1] += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one. A hunk is a range of change indices.
  const hunkFrom = [];
  const hunkTo = [];
  for (let i = 0; i < chO.length; i++) {
    const h = hunkFrom.length - 1;
    if (h >= 0 && i > 0 && chO[i] - (chO[i - 1] + chD[i - 1]) <= 2 * CONTEXT) {
      hunkTo[h] = i;
    } else {
      hunkFrom.push(i);
      hunkTo.push(i);
    }
  }

  // The patch text, from parts joined once: a header, then per hunk its "@" line and one entry per line it
  // covers — the op, the line's body cut from its text, and its newline (plus "%" for a text's bare last line).
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunkFrom.length} deleted=${deleted} inserted=${inserted}\n`];
  const aStarts = A.starts;
  const aLens = A.lens;
  const bStarts = B.starts;
  const bLens = B.lens;
  const oldText = input.old;
  const newText = input.new;
  for (let hi = 0; hi < hunkFrom.length; hi++) {
    const f = hunkFrom[hi];
    const l = hunkTo[hi];
    const oldStart = Math.max(0, chO[f] - CONTEXT);
    const newStart = chP[f] - (chO[f] - oldStart);
    const after = Math.min(CONTEXT, n - (chO[l] + chD[l]));
    const oldEnd = chO[l] + chD[l] + after;
    const newEnd = chP[l] + chI[l] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = f; ci <= l; ci++) {
      for (; at < chO[ci]; at++) {
        out.push('=', oldText.substring(aStarts[at], aStarts[at] + aLens[at]), at === n - 1 && A.bareLast ? '\n%\n' : '\n');
      }
      const co = chO[ci];
      for (let i = 0; i < chD[ci]; i++) {
        const idx = co + i;
        out.push('-', oldText.substring(aStarts[idx], aStarts[idx] + aLens[idx]), idx === n - 1 && A.bareLast ? '\n%\n' : '\n');
      }
      const cp = chP[ci];
      for (let i = 0; i < chI[ci]; i++) {
        const idx = cp + i;
        out.push('+', newText.substring(bStarts[idx], bStarts[idx] + bLens[idx]), idx === m - 1 && B.bareLast ? '\n%\n' : '\n');
      }
      at = co + chD[ci];
    }
    for (; at < oldEnd; at++) {
      out.push('=', oldText.substring(aStarts[at], aStarts[at] + aLens[at]), at === n - 1 && A.bareLast ? '\n%\n' : '\n');
    }
  }
  return out.join('');
}
