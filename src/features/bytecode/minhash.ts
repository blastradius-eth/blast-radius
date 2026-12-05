/**
 * Bytecode similarity: shingles of the opcode stream, a MinHash signature, LSH band keys, and exact Jaccard.
 *
 * Shingles are 5-grams of opcodes taken from live instructions of the program (metadata cut off), with PUSH data
 * masked: PUSH2 0x1234 and PUSH2 0xabcd are the same token, so constants, jump offsets and Solidity immutables (inlined
 * as PUSH32) do not change the shingle set. Similarity is the Jaccard index of two shingle sets.
 *
 * The signature is one-permutation MinHash (OPH, Li et al. 2012) with optimal densification (Shrivastava 2017):
 * each shingle is hashed once, the top 7 bits pick one of 128 bins and the low 25 bits compete for that bin's
 * minimum; empty bins borrow a non-empty bin chosen by a fixed probe sequence. Two signatures agree in a bin with
 * probability equal to the Jaccard index, like 128 independent MinHashes, but at O(n) cost instead of O(128 n),
 * which keeps the analyzer under its time budget. LSH: 32 bands of 4 bins; codes that share a band key are
 * candidates. P(candidate) = 1 - (1 - s^4)^32: 0.87 at s = 0.5, 0.986 at 0.6, 0.9993 at 0.7, ~1 at 0.85.
 */
import type { Disasm } from './evm.ts';

export const K = 128;
export const BANDS = 32;
export const ROWS = 4;
export const SHINGLE = 5;
/** Codes with fewer shingles (minimal proxies, forwarders, stubs) get no signature: their similarity says nothing. */
export const MIN_SHINGLES = 16;
const EMPTY = 0xffffffff;

/** murmur3 fmix32 */
export function mix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** The opcode tokens of live instructions in [0, end) (PUSH data is never part of a token). */
export function tokens(d: Disasm, end: number): Uint8Array {
  const out = new Uint8Array(d.n);
  let m = 0;
  for (let i = 0; i < d.n && d.pc[i] < end; i++) if (d.live[i]) out[m++] = d.op[i];
  return out.subarray(0, m);
}

/** Shingle i as an exact 40-bit key (o0 * 2^32 + o1 o2 o3 o4). */
const key = (t: Uint8Array, i: number) => t[i] * 4294967296 + (((t[i + 1] << 24) | (t[i + 2] << 16) | (t[i + 3] << 8) | t[i + 4]) >>> 0);

/** 32-bit hash of shingle i. */
const shingleHash = (t: Uint8Array, i: number) => mix32((((t[i + 1] << 24) | (t[i + 2] << 16) | (t[i + 3] << 8) | t[i + 4]) ^ mix32(t[i] + 0x9e3779b9)) >>> 0);

export const shingleCount = (t: Uint8Array) => Math.max(0, t.length - SHINGLE + 1);

/** OPH MinHash signature (K values), or null when there are fewer than MIN_SHINGLES shingles. */
export function signature(t: Uint8Array): Uint32Array | null {
  const n = shingleCount(t);
  if (n < MIN_SHINGLES) return null;
  const bins = new Uint32Array(K).fill(EMPTY);
  for (let i = 0; i < n; i++) {
    const h = shingleHash(t, i);
    const bin = h >>> 25;
    const v = h & 0x1ffffff;
    if (v < bins[bin]) bins[bin] = v;
  }
  // optimal densification: an empty bin takes the value of the first non-empty bin on its own probe sequence
  const sig = new Uint32Array(K);
  for (let i = 0; i < K; i++) {
    if (bins[i] !== EMPTY) {
      sig[i] = bins[i];
      continue;
    }
    let v = EMPTY;
    for (let attempt = 0; attempt < 4096 && v === EMPTY; attempt++) {
      const j = mix32((Math.imul(i + 1, 0x9e3779b1) ^ Math.imul(attempt + 1, 0x85ebca77)) >>> 0) & (K - 1);
      v = bins[j];
    }
    if (v === EMPTY) for (let j = 0; j < K && v === EMPTY; j++) v = bins[(i + j) & (K - 1)]; // unreachable in practice
    sig[i] = v;
  }
  return sig;
}

/** Fraction of bins where two signatures agree: the MinHash estimate of their Jaccard index. */
export function estimate(a: Uint32Array, b: Uint32Array): number {
  let same = 0;
  for (let i = 0; i < K; i++) if (a[i] === b[i]) same++;
  return same / K;
}

/** LSH keys: band b's 4 values hashed to 32 bits, as b * 2^32 + hash (a positive integer below 2^37). */
export function bandKeys(sig: Uint32Array): number[] {
  const out: number[] = [];
  for (let b = 0; b < BANDS; b++) {
    let h = mix32(b + 0x7f4a7c15);
    for (let r = 0; r < ROWS; r++) h = mix32((h ^ sig[b * ROWS + r]) >>> 0);
    out.push(b * 4294967296 + h);
  }
  return out;
}

export const sigToBlob = (s: Uint32Array): Uint8Array => {
  const out = new Uint8Array(K * 4);
  const v = new DataView(out.buffer);
  for (let i = 0; i < K; i++) v.setUint32(i * 4, s[i], true);
  return out;
};
export const blobToSig = (b: Uint8Array | null | undefined): Uint32Array | null => {
  if (!b || b.byteLength !== K * 4) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const s = new Uint32Array(K);
  for (let i = 0; i < K; i++) s[i] = v.getUint32(i * 4, true);
  return s;
};

/** Distinct shingle keys, sorted ascending (exact, no hashing). */
export function shingleSet(t: Uint8Array): Float64Array {
  const n = shingleCount(t);
  const keys = new Float64Array(n);
  for (let i = 0; i < n; i++) keys[i] = key(t, i);
  keys.sort();
  let m = 0;
  for (let i = 0; i < n; i++) if (i === 0 || keys[i] !== keys[i - 1]) keys[m++] = keys[i];
  // a copy when there were repeats: a view would keep all n keys alive (the shingle-set cache counts m)
  return m === n ? keys : keys.slice(0, m);
}

/** Exact Jaccard index of two sorted distinct key sets. Two empty sets are identical (1). */
export function jaccard(a: Float64Array, b: Float64Array): number {
  if (!a.length && !b.length) return 1;
  let i = 0;
  let j = 0;
  let inter = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      inter++;
      i++;
      j++;
    } else if (a[i] < b[j]) i++;
    else j++;
  }
  return inter / (a.length + b.length - inter);
}
