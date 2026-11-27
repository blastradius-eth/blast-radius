/**
 * Compiler metadata appended to runtime bytecode, read without trusting it.
 *
 * Solidity (0.4.7+) ends the runtime code with a CBOR map and its 2-byte big-endian length:
 *   0.4.7-0.5.8   {"bzzr0": bytes32}                       ... a1 65 627a7a7230 5820 <32> 0029
 *   0.5.9-0.5.17  {"bzzr1": bytes32, "solc": bytes3}
 *   0.6.0+        {"ipfs": bytes34, "solc": bytes3}        ... a2 64 69706673 5822 <34> 64 736f6c63 43 <3> 0033
 *   plus "experimental": true under `pragma experimental`, and "solc" as a text string for prerelease builds.
 * Vyper (measured on the index, docs/features/bytecode.md): 0.3.4-0.3.9 put {"vyper": [major, minor, patch]} into the
 * runtime code (0.3.4 without a length suffix, later versions with one), and immutables are appended AFTER it at
 * deploy time, so it is not always at the very end. 0.3.10+ moved the metadata to the initcode: their runtime code
 * carries none, while EIP-5202 blueprints (which hold initcode) carry the 0.3.10+ form, a CBOR array ending in that map.
 *
 * Everything is bounds-checked; malformed or absent metadata yields null, never an exception.
 */

export type Metadata = {
  /** Compiler family the metadata names. 'solc' is also used for old Solidity maps that only carry a swarm hash. */
  compiler: 'solc' | 'vyper';
  /** x.y.z, a prerelease string from a Solidity nightly, or null when the metadata does not say (solc < 0.5.9). */
  version: string | null;
  hashKind: 'ipfs' | 'bzzr0' | 'bzzr1' | null;
  /** ipfs: the base58 CIDv0 ("Qm..."); swarm: 64 hex characters. */
  hash: string | null;
  experimental: boolean;
  /** Byte offset where the metadata starts: the program is code[0, offset). */
  offset: number;
  /** Bytes the metadata occupies, including its length suffix when there is one. */
  length: number;
  format: 'solc' | 'vyper-map' | 'vyper-array';
};

/* ------------------------------------------------------------------ a minimal CBOR reader */

type Cbor = number | string | Uint8Array | boolean | null | Cbor[] | Map<string, Cbor>;
const MAX_ITEMS = 64;
const MAX_DEPTH = 4;

/** Decode one CBOR item at `pos`. Returns [value, next position] or null when it is malformed or out of bounds. */
function cbor(b: Uint8Array, pos: number, end: number, depth = 0): [Cbor, number] | null {
  if (pos >= end || depth > MAX_DEPTH) return null;
  const ib = b[pos];
  const major = ib >> 5;
  const info = ib & 0x1f;
  let p = pos + 1;
  let n: number;
  if (info < 24) n = info;
  else if (info === 24) {
    if (p + 1 > end) return null;
    n = b[p];
    p += 1;
  } else if (info === 25) {
    if (p + 2 > end) return null;
    n = (b[p] << 8) | b[p + 1];
    p += 2;
  } else if (info === 26) {
    if (p + 4 > end) return null;
    n = ((b[p] << 24) >>> 0) + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3];
    p += 4;
  } else return null; // 64-bit lengths and indefinite lengths never appear in compiler metadata
  switch (major) {
    case 0:
      return [n, p];
    case 1:
      return [-1 - n, p];
    case 2:
      if (p + n > end) return null;
      return [b.subarray(p, p + n), p + n];
    case 3: {
      if (p + n > end || n > 256) return null;
      const s = Buffer.from(b.buffer, b.byteOffset + p, n).toString('utf8');
      return [s, p + n];
    }
    case 4: {
      if (n > MAX_ITEMS) return null;
      const out: Cbor[] = [];
      for (let i = 0; i < n; i++) {
        const r = cbor(b, p, end, depth + 1);
        if (!r) return null;
        out.push(r[0]);
        p = r[1];
      }
      return [out, p];
    }
    case 5: {
      if (n > MAX_ITEMS) return null;
      const m = new Map<string, Cbor>();
      for (let i = 0; i < n; i++) {
        const k = cbor(b, p, end, depth + 1);
        if (!k || typeof k[0] !== 'string') return null;
        const v = cbor(b, k[1], end, depth + 1);
        if (!v) return null;
        m.set(k[0], v[0]);
        p = v[1];
      }
      return [m, p];
    }
    case 7:
      if (info === 20) return [false, p];
      if (info === 21) return [true, p];
      if (info === 22) return [null, p];
      return null;
    default:
      return null;
  }
}

/* ------------------------------------------------------------------ encodings */

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Base58btc, as IPFS CIDv0 uses it. */
export function base58(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  return '1'.repeat(zeros) + digits.reverse().map((d) => B58[d]).join('');
}

const hex = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('hex');
const isUint8 = (v: Cbor): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 256;
const semverOf = (v: Cbor): string | null => (Array.isArray(v) && v.length === 3 && v.every(isUint8) ? v.join('.') : null);

/* ------------------------------------------------------------------ Solidity */

const SOLC_KEYS = new Set(['ipfs', 'bzzr0', 'bzzr1', 'solc', 'experimental']);

function solcFrom(m: Map<string, Cbor>, offset: number, length: number): Metadata | null {
  if (!m.size || ![...m.keys()].every((k) => SOLC_KEYS.has(k))) return null;
  let hashKind: Metadata['hashKind'] = null;
  let hash: string | null = null;
  const ipfs = m.get('ipfs');
  const bzzr1 = m.get('bzzr1');
  const bzzr0 = m.get('bzzr0');
  if (ipfs instanceof Uint8Array && ipfs.length === 34 && ipfs[0] === 0x12 && ipfs[1] === 0x20) {
    hashKind = 'ipfs';
    hash = base58(ipfs);
  } else if (bzzr1 instanceof Uint8Array && bzzr1.length === 32) {
    hashKind = 'bzzr1';
    hash = hex(bzzr1);
  } else if (bzzr0 instanceof Uint8Array && bzzr0.length === 32) {
    hashKind = 'bzzr0';
    hash = hex(bzzr0);
  }
  const s = m.get('solc');
  let version: string | null = null;
  if (s instanceof Uint8Array && s.length === 3) version = `${s[0]}.${s[1]}.${s[2]}`;
  else if (typeof s === 'string' && /^\d+\.\d+\.\d+[\w.+-]{0,80}$/.test(s)) version = s;
  if (!hashKind && !version) return null;
  return { compiler: 'solc', version, hashKind, hash, experimental: m.get('experimental') === true, offset, length, format: 'solc' };
}

/** The standard trailer: CBOR map in the last 2 + L bytes. */
function solcTrailer(b: Uint8Array): Metadata | null {
  const n = b.length;
  if (n < 12) return null;
  const len = (b[n - 2] << 8) | b[n - 1];
  if (len < 8 || len > 512 || len + 2 > n) return null;
  const start = n - 2 - len;
  if ((b[start] & 0xe0) !== 0xa0) return null; // must be a map
  const r = cbor(b, start, n - 2);
  if (!r || r[1] !== n - 2 || !(r[0] instanceof Map)) return null;
  return solcFrom(r[0], start, len + 2);
}

/* ------------------------------------------------------------------ Vyper */

// a1 65 "vyper" 83: a one-entry map whose key is "vyper" and whose value is a 3-item array.
const VYPER_MAP = Uint8Array.from([0xa1, 0x65, 0x76, 0x79, 0x70, 0x65, 0x72, 0x83]);

function lastIndexOf(b: Uint8Array, pat: Uint8Array, from = b.length - pat.length, min = 0): number {
  outer: for (let i = Math.min(from, b.length - pat.length); i >= min; i--) {
    for (let j = 0; j < pat.length; j++) if (b[i + j] !== pat[j]) continue outer;
    return i;
  }
  return -1;
}

/** The 0.3.10+ form: CBOR array [..., {"vyper": [x, y, z]}] followed by its length (counting the 2 length bytes). */
function vyperArrayTrailer(b: Uint8Array): Metadata | null {
  const n = b.length;
  if (n < 16) return null;
  const total = (b[n - 2] << 8) | b[n - 1];
  if (total < 14 || total > 1024 || total > n) return null;
  const start = n - total;
  if ((b[start] & 0xe0) !== 0x80) return null; // an array
  const r = cbor(b, start, n - 2);
  if (!r || r[1] !== n - 2 || !Array.isArray(r[0]) || !r[0].length) return null;
  const last = r[0][r[0].length - 1];
  if (!(last instanceof Map) || last.size !== 1) return null;
  const version = semverOf(last.get('vyper') ?? null);
  if (!version) return null;
  return { compiler: 'vyper', version, hashKind: null, hash: null, experimental: false, offset: start, length: total, format: 'vyper-array' };
}

/**
 * The 0.3.4-0.3.9 form: {"vyper": [x, y, z]} somewhere near the end (immutables follow it), with an optional
 * 2-byte length suffix (0x000b). Searched backwards over the last 8 KiB, so a long immutables section still works.
 */
function vyperMap(b: Uint8Array): Metadata | null {
  const n = b.length;
  const min = Math.max(0, n - 8192);
  for (let at = lastIndexOf(b, VYPER_MAP, n - 11, min); at >= 0; at = lastIndexOf(b, VYPER_MAP, at - 1, min)) {
    const r = cbor(b, at, Math.min(n, at + 16));
    if (!r || !(r[0] instanceof Map)) continue;
    const version = semverOf(r[0].get('vyper') ?? null);
    if (!version) continue;
    const end = r[1];
    const cborLen = end - at;
    const suffixed = end + 2 <= n && ((b[end] << 8) | b[end + 1]) === cborLen;
    return { compiler: 'vyper', version, hashKind: null, hash: null, experimental: false, offset: at, length: cborLen + (suffixed ? 2 : 0), format: 'vyper-map' };
  }
  return null;
}

/** Old Solidity maps that are not at the very end (rare: some deployers append data to the runtime code). */
function solcSearch(b: Uint8Array): Metadata | null {
  const n = b.length;
  const min = Math.max(0, n - 1024);
  const sigs = [
    Uint8Array.from([0xa2, 0x64, 0x69, 0x70, 0x66, 0x73, 0x58, 0x22]), // {"ipfs": bytes34, ...
    Uint8Array.from([0xa3, 0x64, 0x69, 0x70, 0x66, 0x73, 0x58, 0x22]), // with "experimental"
    Uint8Array.from([0xa2, 0x65, 0x62, 0x7a, 0x7a, 0x72, 0x31, 0x58, 0x20]), // {"bzzr1": ...
    Uint8Array.from([0xa1, 0x65, 0x62, 0x7a, 0x7a, 0x72, 0x30, 0x58, 0x20]), // {"bzzr0": ...
  ];
  let best: Metadata | null = null;
  for (const sig of sigs) {
    const at = lastIndexOf(b, sig, n - sig.length, min);
    if (at < 0) continue;
    const r = cbor(b, at, Math.min(n, at + 160));
    if (!r || !(r[0] instanceof Map)) continue;
    const end = r[1];
    const suffixed = end + 2 <= n && ((b[end] << 8) | b[end + 1]) === end - at;
    const m = solcFrom(r[0], at, end - at + (suffixed ? 2 : 0));
    if (m && (!best || m.offset > best.offset)) best = m;
  }
  return best;
}

/** Metadata of runtime (or blueprint) code, or null when there is none or it does not parse. */
export function parseMetadata(code: Uint8Array): Metadata | null {
  return solcTrailer(code) ?? vyperArrayTrailer(code) ?? vyperMap(code) ?? solcSearch(code);
}
