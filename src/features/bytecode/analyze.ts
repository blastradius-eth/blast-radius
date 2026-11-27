/**
 * One runtime code in, everything the feature knows about it out: compiler metadata, dispatcher selectors, opcode
 * flags, proxy shape and the similarity signature. Pure and synchronous (no database): store.ts persists the result.
 */
import { OP, disassemble, hexToBytes, type Disasm } from './evm.ts';
import { parseMetadata, type Metadata } from './metadata.ts';
import { extractSelectors, type Dispatch } from './selectors.ts';
import { shingleCount, signature, tokens } from './minhash.ts';

/**
 * Bump when the analysis changes: the backfill re-analyzes stored codes with an older version from their blobs (no
 * RPC) and rewrites the code:* features of the addresses running them.
 *   1  first release
 *   2  Vyper dense selector tables with a power-of-two bucket count (AND) or a single bucket are decoded
 */
export const ANALYZER_VERSION = 2;

/** Opcode flags written to the core features table as code:<flag>. */
export const FLAG_OPS: Record<string, number> = {
  delegatecall: OP.DELEGATECALL,
  callcode: OP.CALLCODE,
  selfdestruct: OP.SELFDESTRUCT,
  create: OP.CREATE,
  create2: OP.CREATE2,
  tstore: OP.TSTORE,
  tload: OP.TLOAD,
  origin: OP.ORIGIN,
};
export const FLAGS = Object.keys(FLAG_OPS);

export type ProxyShape = { kind: 'eip1167' | 'forwarder' | 'blueprint'; target: string | null };

export type CodeAnalysis = {
  size: number;
  metadata: Metadata | null;
  /** End of the program proper (the metadata start, or the end of the code). */
  programEnd: number;
  /** 'solc' or 'vyper' from the metadata, else guessed from the code's shape (prologue, dispatcher); null if unclear. */
  family: 'solc' | 'vyper' | null;
  dispatch: Dispatch;
  selectors: number[];
  flags: string[];
  proxy: ProxyShape | null;
  /** Shingles in the program (with repeats). */
  shingles: number;
  /** MinHash signature (null for tiny codes and minimal proxies). */
  sig: Uint32Array | null;
};

const EIP1167 = /^363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/;
const ERC7511 = /^365f5f375f5f365f73([0-9a-f]{40})5af43d5f5f3e5f3d91602a57fd5bf3$/; // PUSH0 minimal proxy
const FORWARDER = /73([0-9a-f]{40})5af4/;

function proxyShape(code: Uint8Array): ProxyShape | null {
  if (code.length >= 3 && code[0] === 0xfe && code[1] === 0x71) return { kind: 'blueprint', target: null };
  if (code.length > 100) return null;
  const h = Buffer.from(code).toString('hex');
  const m = h.match(EIP1167) ?? h.match(ERC7511);
  if (m) return { kind: 'eip1167', target: `0x${m[1]}` };
  const f = h.match(FORWARDER);
  return f ? { kind: 'forwarder', target: `0x${f[1]}` } : null;
}

/**
 * EIP-5202 blueprint: 0xFE71, a byte whose low 2 bits give the length of a length field, that field, and the
 * preamble data; the initcode follows. Returns where the initcode starts.
 */
function blueprintBody(code: Uint8Array): number {
  const lenBytes = code[2] & 0x03;
  if (lenBytes === 3) return code.length; // reserved
  let dataLen = 0;
  for (let i = 0; i < lenBytes; i++) dataLen = dataLen * 256 + (code[3 + i] ?? 0);
  return Math.min(code.length, 3 + lenBytes + dataLen);
}

function familyOf(code: Uint8Array, d: Disasm, meta: Metadata | null, dispatch: Dispatch): 'solc' | 'vyper' | null {
  if (meta) return meta.compiler;
  if (dispatch.startsWith('vyper')) return 'vyper';
  // solc contracts start by setting the free memory pointer (PUSH1 0x80|0x60 PUSH1 0x40 MSTORE); libraries with the
  // call protection PUSH20 <address> ADDRESS EQ.
  if (code.length >= 5 && code[0] === 0x60 && (code[1] === 0x80 || code[1] === 0x60) && code[2] === 0x60 && code[3] === 0x40 && code[4] === 0x52) return 'solc';
  if (d.n > 2 && d.op[0] === 0x73 && d.op[1] === 0x30 && d.op[2] === OP.EQ) return 'solc';
  if (dispatch === 'solc') return 'solc';
  return null;
}

export function analyzeBytes(code: Uint8Array): CodeAnalysis {
  const proxy = proxyShape(code);
  const metadata = parseMetadata(code);
  const programEnd = metadata ? metadata.offset : code.length;
  // A blueprint holds initcode behind its preamble: analyze that as the program.
  const start = proxy?.kind === 'blueprint' ? blueprintBody(code) : 0;
  const body = code.subarray(start, Math.max(start, programEnd));
  const d = disassemble(body);
  const { selectors, dispatch } = extractSelectors(body, d);
  const seen = new Set<number>();
  for (let i = 0; i < d.n; i++) if (d.live[i]) seen.add(d.op[i]);
  const flags = FLAGS.filter((f) => seen.has(FLAG_OPS[f]));
  const t = tokens(d, body.length);
  const tiny = proxy?.kind === 'eip1167' || proxy?.kind === 'forwarder';
  return {
    size: code.length,
    metadata,
    programEnd,
    family: familyOf(body, d, metadata, dispatch),
    dispatch,
    selectors,
    flags,
    proxy,
    shingles: shingleCount(t),
    sig: tiny ? null : signature(t),
  };
}

export const analyzeHex = (hex: string): CodeAnalysis => analyzeBytes(hexToBytes(hex));

/** The opcode token stream similarity works on (same cut as analyzeBytes), for exact Jaccard. */
export function programTokens(code: Uint8Array): Uint8Array {
  const proxy = proxyShape(code);
  const metadata = parseMetadata(code);
  const programEnd = metadata ? metadata.offset : code.length;
  const start = proxy?.kind === 'blueprint' ? blueprintBody(code) : 0;
  const body = code.subarray(start, Math.max(start, programEnd));
  const d = disassemble(body);
  return tokens(d, body.length);
}
