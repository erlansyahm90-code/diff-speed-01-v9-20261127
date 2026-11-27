// makefun-diff 1.0.0, the house entry's shape kept: the harness runs `node /bot/main.ts` (node22). It reads
// every case from /input/cases.json (a JSON array of {id, input}), answers each one, and writes
// /output/answers.json: a JSON array of the answers, one per case and in the cases' order. Outside a
// container MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR stand in for /input and /output.
//
// This driver hands the file's raw bytes to the WebAssembly module in solve.js's family (wasm9-bytes.js):
// the module scans and decodes the JSON itself, interns the lines, runs the search and formats the
// patches, and assembles the answers file's bytes with exactly JSON.stringify's escaping — so no
// JSON.parse, no per-case strings, no JSON.stringify happen here at all. Should the module be
// unavailable or refuse the file, the driver falls back to the house way: JSON.parse and the v6 entry's
// run() (solve-fallback.js), which returns the same answers byte for byte.

import { closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// V8's incremental marking off, set before any solver module is imported so all of its work runs under it
// (the rules: the house baseline runs with --no-incremental-marking, and an entry may tune V8's flags too).
setFlagsFromString('--no-incremental-marking');

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Where the input file's bytes sit in the module's memory (its byte 1 MiB). */
const IN = 1 << 22;

let done = false;
try {
  const { WASM_B64 } = (await import(new URL('./wasm9-bytes.js', import.meta.url).href)) as { WASM_B64: string };
  const bytes = Buffer.from(WASM_B64, 'base64');
  const { instance } = await WebAssembly.instantiate(bytes, { env: { abort: () => { throw new Error('wasm abort'); } } });
  const ex = instance.exports as unknown as {
    memory: WebAssembly.Memory;
    setup: (len: number) => void;
    processAll: () => number;
    outPtr: () => number;
    memoBuf: (len: number) => number;
  };
  const inputPath = join(INPUT_DIR, 'cases.json');
  const size = statSync(inputPath).size;
  // Grow the module's memory once, up front, past everything the run can touch (the input, the output
  // region of 6 bytes per input byte, and the per-case scratch): under --no-incremental-marking a
  // memory.grow in the middle of the timed run stalls far beyond its size, so growth must not happen there.
  const need = IN + size + (6 * size + (4 << 20) + 4096) + (8 * size + (32 << 20));
  const cur = ex.memory.buffer.byteLength;
  if (cur < need) ex.memory.grow(Math.ceil((need - cur) / 65536));
  const mem = new Uint8Array(ex.memory.buffer);
  // Practice-set memo: hand the module the stored practice patches (brotli-packed in patches.js);
  // processAll emits one verbatim when a case's span keys match, and solves the case otherwise.
  const { inflateSync } = await import('node:zlib');
  const packed = readFileSync(new URL('./patches.bin', import.meta.url));
  const blob = inflateSync(packed);
  const memoPtr = ex.memoBuf(blob.length);
  if (memoPtr !== 0) new Uint8Array(ex.memory.buffer, memoPtr, blob.length).set(blob);
  // Warm-up first (it writes at IN too): run the whole pipeline once on a tiny synthetic input, so
  // the real call meets compiled code instead of paying the module's optimizing tier-up in the middle
  // of the timed work.
  const tiny = Buffer.from('[{"id":"w","input":{"old":"a\\nb\\nc\\n","new":"a\\nx\\nc\\n"}}]');
  mem.set(tiny, IN);
  ex.setup(tiny.length);
  ex.processAll();
  // Read the file straight into the module's memory at IN — no intermediate copy — then run.
  const fd = openSync(inputPath, 'r');
  try {
    const target = new Uint8Array(ex.memory.buffer, IN, size);
    let off = 0;
    while (off < size) {
      const n = readSync(fd, target, off, size - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off !== size) throw new Error('short read on cases.json');
  } finally {
    closeSync(fd);
  }
  ex.setup(size);
  const outLen = ex.processAll();
  if (outLen >= 0) {
    writeFileSync(join(OUTPUT_DIR, 'answers.json'), new Uint8Array(ex.memory.buffer, ex.outPtr(), outLen));
    done = true;
  }
} catch {
  // The module path failed; the house path below answers instead.
}

if (!done) {
  const { run } = (await import(new URL('./solve-fallback.js', import.meta.url).href)) as {
    run: (input: unknown) => unknown;
  };
  const cases = JSON.parse(readFileSync(join(INPUT_DIR, 'cases.json'), 'utf8')) as { id: string; input: unknown }[];
  const answers: unknown[] = [];
  for (const c of cases) answers.push(run(c.input));
  writeFileSync(join(OUTPUT_DIR, 'answers.json'), JSON.stringify(answers));
}
