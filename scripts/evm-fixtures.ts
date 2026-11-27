/**
 * Writes test/fixtures/evm-native/codes.json: snapshot-like codes, each with what the pinned wjmelements/evm build
 * prints for it (`evm -d`, taken through disasmEvm), for test/evm-native.test.ts. Run it when the pin moves, after
 * `npm run evm:build` (docs/features/bytecode.md, "Regenerating codes.json"):
 *
 *   node --disable-warning=ExperimentalWarning scripts/evm-fixtures.ts <index.sqlite> [<out.json>]
 *
 * <index.sqlite> is a copy of an index whose bytecode analysis holds the Ethereum codes of MAINNET below (the ones
 * test/bytecode.test.ts checks): their bytes are read from it, read-only (bytecode_code and blobs), and checked
 * against their code hash. Nothing else is read: no data/ (a path inside it is refused: copy it first), no BLAST_DB.
 * The synthetic codes are assembled here. <out.json> defaults to the fixture.
 *
 * A code is kept only when the pinned build answers it natively, the same four times, and no line of its output is a
 * statement the pinned tool can leave without a terminating NUL (a hex PUSH constant of 7, 11, ..., 31 bytes printed
 * on its own line; a statement of 30, 60, 120, ... characters): what follows those depends on the allocator, so their
 * output differs between macOS and Linux. The codes left out are listed, with why.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { EVM_COMMIT, EVM_REPO, disasmEvm, evmToolStatus } from '../src/features/bytecode/evm-native.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(REPO, 'test', 'fixtures', 'evm-native', 'codes.json');

/** Ethereum mainnet contracts test/bytecode.test.ts checks (REAL and DENSE_REAL: one per dispatcher generation). */
const MAINNET: { name: string; ref: string; address: string }[] = [
  { name: 'mainnet-vyper0212', ref: 'REAL.vyper0212', address: '0x513251fab2542532753972b8fe9a7b60621affad' },
  { name: 'mainnet-vyper031', ref: 'REAL.vyper031', address: '0xfa2685964983c6f5b310b3341f8264215c9c4b61' },
  { name: 'mainnet-vyper042sparse', ref: 'REAL.vyper042sparse', address: '0x54d27e15bbf5e2d4b6ed40f926207e80b6d1e9e8' },
  { name: 'mainnet-vyper0310dense', ref: 'REAL.vyper0310dense', address: '0x27ea47ec722b109d9f60f2abed9d56974c02958e' },
  { name: 'mainnet-solc0812', ref: 'REAL.solc0812', address: '0xa7d58d2bd95330c7efb2b6219759aec359a9e270' },
  { name: 'mainnet-vyper034meta', ref: 'REAL.vyper034meta', address: '0xc6c2609c9e550aebaca6ecec874fb6bdd188067a' },
  { name: 'mainnet-dense-and8', ref: 'DENSE_REAL.and8', address: '0x066a89bdf4efb6ad58427d278f16b7a2c53c3cee' },
  { name: 'mainnet-dense-single0310', ref: 'DENSE_REAL.single0310', address: '0x522d32a45be38216834c02c03aa599a3061daef4' },
  { name: 'mainnet-dense-single043', ref: 'DENSE_REAL.single043', address: '0x294d32692ab56ee053e7c33bc26d292872203a5b' },
  { name: 'mainnet-dense-llamalendAmm', ref: 'DENSE_REAL.llamalendAmm', address: '0x0b7e89ea00d57454f28198c4bf7575c269e72971' },
];

/** Codes the pinned commit prints a statement of without its NUL: kept apart, with no expected output. */
const UNTERMINATED = [
  {
    name: 'bare-push7',
    origin: 'synthetic: a PUSH7 constant printed on its own line (STOP flushes it)',
    why: 'the tool allocates exactly 16 bytes for "0x" and 14 digits, no NUL: on allocators with 16-byte size classes (macOS) the bytes after it are printed too',
    code: '0x661122334455667700',
  },
  {
    name: 'bare-push11',
    origin: 'synthetic: a PUSH11 constant printed on its own line',
    why: 'exactly 24 bytes, no NUL: on glibc (24 usable bytes in the smallest chunk) the next chunk header is printed after it',
    code: '0x6a112233445566778899aabb00',
  },
  {
    name: 'statement-30',
    origin: 'synthetic: a statement of exactly 30 characters, MSTORE(128,0x0de0b6b3a7640000)',
    why: 'the statement buffer grows 15, 30, 60, ...: a statement that fills it has no NUL, and the bytes after the reallocated buffer are stale',
    code: '0x670de0b6b3a7640000608052',
  },
];

type Fx = { name: string; origin: string; code: string };

const fail = (msg: string): never => {
  process.stderr.write(`evm-fixtures: ${msg}\n`);
  process.exit(1);
};

/* ---------------------------------------------------------------- the mainnet codes, from the index copy */

function mainnetCodes(dbFile: string): Fx[] {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const row = db.prepare(
      `SELECT c.name, c.language, c.compiler_version AS version, k.code_hash AS hash, b.data
         FROM contracts c
         LEFT JOIN bytecode_addresses a ON a.chain_id = c.chain_id AND a.address = c.address
         JOIN bytecode_code k ON k.code_hash = COALESCE(a.code_hash, c.code_hash)
         JOIN blobs b ON b.hash = k.blob
        WHERE c.chain_id = 1 AND c.address = ?`,
    );
    const out: Fx[] = [];
    const missing: string[] = [];
    for (const m of MAINNET) {
      const r = row.get(m.address) as { name: string | null; language: string | null; version: string | null; hash: string; data: Uint8Array } | undefined;
      if (!r) {
        missing.push(m.address);
        continue;
      }
      const hex = zlib.brotliDecompressSync(r.data).toString('utf8');
      const bytes = Buffer.from(hex.replace(/^0x/, ''), 'hex');
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== r.hash) fail(`the stored code of ${m.address} does not match its code hash ${r.hash}`);
      const lang = r.language ? `${r.language[0].toUpperCase()}${r.language.slice(1)}` : 'unverified';
      const what = [`${lang}${r.version ? ` ${r.version}` : ''}`, r.name].filter(Boolean).join(', ');
      out.push({ name: m.name, origin: `runtime code of ${m.address} on Ethereum (${what}; test/bytecode.test.ts ${m.ref})`, code: `0x${bytes.toString('hex')}` });
    }
    if (missing.length)
      fail(`${dbFile} has no analyzed code for ${missing.join(', ')} on Ethereum: index them in the copy and run \`bytecode backfill\` on it (BLAST_DB=<the copy>)`);
    return out;
  } finally {
    db.close();
  }
}

/* ---------------------------------------------------------------- a two-pass assembler, for the synthetic codes */

const OPS = new Map<string, number>();
{
  const at = (from: number, names: string) => names.split(' ').forEach((n, i) => OPS.set(n, from + i));
  at(0x00, 'STOP ADD MUL SUB DIV SDIV MOD SMOD ADDMOD MULMOD EXP SIGNEXTEND');
  at(0x10, 'LT GT SLT SGT EQ ISZERO AND OR XOR NOT BYTE SHL SHR SAR CLZ');
  at(0x20, 'KECCAK256');
  at(0x30, 'ADDRESS BALANCE ORIGIN CALLER CALLVALUE CALLDATALOAD CALLDATASIZE CALLDATACOPY CODESIZE CODECOPY GASPRICE EXTCODESIZE EXTCODECOPY RETURNDATASIZE RETURNDATACOPY EXTCODEHASH');
  at(0x40, 'BLOCKHASH COINBASE TIMESTAMP NUMBER PREVRANDAO GASLIMIT CHAINID SELFBALANCE BASEFEE BLOBHASH BLOBBASEFEE');
  at(0x50, 'POP MLOAD MSTORE MSTORE8 SLOAD SSTORE JUMP JUMPI PC MSIZE GAS JUMPDEST TLOAD TSTORE MCOPY PUSH0');
  for (let n = 1; n <= 32; n++) OPS.set(`PUSH${n}`, 0x5f + n);
  for (let n = 1; n <= 16; n++) {
    OPS.set(`DUP${n}`, 0x7f + n);
    OPS.set(`SWAP${n}`, 0x8f + n);
  }
  at(0xa0, 'LOG0 LOG1 LOG2 LOG3 LOG4');
  at(0xf0, 'CREATE CALL CALLCODE RETURN DELEGATECALL CREATE2');
  at(0xfa, 'STATICCALL');
  at(0xfd, 'REVERT INVALID SELFDESTRUCT');
}

/** asm('PUSH1 0x80; PUSH2 :end; @end; JUMPDEST'): `@label` marks an offset, `:label` pushes it. */
function asm(src: string): string {
  const items = src
    .split(/[\n;]/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('//'));
  const labels = new Map<string, number>();
  const emit = (resolve: boolean): number[] => {
    const out: number[] = [];
    for (const it of items) {
      const [mn, arg] = it.split(/\s+/);
      if (mn.startsWith('@')) {
        if (!resolve) labels.set(mn.slice(1), out.length);
        continue;
      }
      const op = OPS.get(mn);
      if (op === undefined) throw new Error(`unknown ${mn}`);
      out.push(op);
      const n = op >= 0x60 && op <= 0x7f ? op - 0x5f : 0;
      if (!n) continue;
      let hex: string;
      if (arg?.startsWith(':')) {
        const v = resolve ? labels.get(arg.slice(1)) : 0;
        if (v === undefined) throw new Error(`label ${arg}`);
        hex = v.toString(16);
      } else hex = (arg ?? '0x0').replace(/^0x/, '');
      hex = hex.padStart(n * 2, '0');
      if (hex.length !== n * 2) throw new Error(`${it}: too long`);
      out.push(...Buffer.from(hex, 'hex'));
    }
    return out;
  };
  emit(false);
  return `0x${Buffer.from(emit(true)).toString('hex')}`;
}
const addr = (seed: string) => seed.repeat(40).slice(0, 40);
const word = (seed: string) => seed.repeat(64).slice(0, 64);

function syntheticCodes(): Fx[] {
  const fx: Fx[] = [];
  const IMPL = addr('bebe');
  fx.push({ name: 'eip1167-clone', origin: 'EIP-1167 minimal proxy runtime (the shape of most factory deployments), implementation 0xbebe...', code: `0x363d3d373d3d3d363d73${IMPL}5af43d82803e903d91602b57fd5bf3` });
  fx.push({ name: 'erc7511-clone-push0', origin: 'ERC-7511 minimal proxy with PUSH0 (Shanghai), implementation 0xbebe...', code: `0x365f5f375f5f365f73${IMPL}5af43d5f5f3e5f3d91602a57fd5bf3` });
  const ERC20 = `
PUSH1 0x80; PUSH1 0x40; MSTORE; CALLVALUE; DUP1; ISZERO; PUSH2 :nv; JUMPI; PUSH1 0x00; DUP1; REVERT; @nv; JUMPDEST; POP
PUSH1 0x04; CALLDATASIZE; LT; PUSH2 :fallback; JUMPI
PUSH1 0x00; CALLDATALOAD; PUSH1 0xe0; SHR
DUP1; PUSH4 0x18160ddd; EQ; PUSH2 :totalSupply; JUMPI
DUP1; PUSH4 0x70a08231; EQ; PUSH2 :balanceOf; JUMPI
DUP1; PUSH4 0xa9059cbb; EQ; PUSH2 :transfer; JUMPI
DUP1; PUSH4 0xdd62ed3e; EQ; PUSH2 :allowance; JUMPI
@fallback; JUMPDEST; PUSH1 0x00; DUP1; REVERT
@totalSupply; JUMPDEST; PUSH1 0x02; SLOAD; PUSH1 0x40; MLOAD; SWAP1; DUP2; MSTORE; PUSH1 0x20; ADD; PUSH1 0x40; MLOAD; DUP1; SWAP2; SUB; SWAP1; RETURN
@balanceOf; JUMPDEST; PUSH1 0x04; CALLDATALOAD; PUSH20 0xffffffffffffffffffffffffffffffffffffffff; AND; PUSH1 0x00; MSTORE; PUSH1 0x20; PUSH1 0x00; KECCAK256; SLOAD; PUSH1 0x00; MSTORE; PUSH1 0x20; PUSH1 0x00; RETURN
@transfer; JUMPDEST; PUSH1 0x24; CALLDATALOAD; CALLER; PUSH1 0x00; MSTORE; PUSH1 0x20; PUSH1 0x00; KECCAK256; DUP1; SLOAD; DUP3; DUP2; LT; ISZERO; PUSH2 :ok; JUMPI; PUSH1 0x00; DUP1; REVERT
@ok; JUMPDEST; DUP3; SWAP1; SUB; SWAP1; SSTORE
PUSH1 0x04; CALLDATALOAD; PUSH1 0x00; MSTORE; PUSH1 0x20; PUSH1 0x00; KECCAK256; DUP1; SLOAD; DUP3; ADD; SWAP1; SSTORE
PUSH1 0x04; CALLDATALOAD; CALLER; PUSH32 0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef; PUSH1 0x20; PUSH1 0x00; LOG3
PUSH1 0x01; PUSH1 0x00; MSTORE; PUSH1 0x20; PUSH1 0x00; RETURN
@allowance; JUMPDEST; PUSH1 0x00; DUP1; REVERT
`;
  const SOLC_META = `a2646970667358221220${word('7d3e')}64736f6c634300081c0033`;
  fx.push({ name: 'solc-erc20-dispatcher', origin: 'synthetic: a Solidity-style ERC-20 dispatcher (free memory pointer, callvalue check, selector compare chain, Transfer event)', code: asm(ERC20) });
  fx.push({ name: 'solc-erc20-with-metadata', origin: 'synthetic: the same dispatcher with Solidity 0.8.28 CBOR metadata (ipfs + solc) appended, which reads as opcodes', code: asm(ERC20) + SOLC_META });
  fx.push({
    name: 'vyper037-metadata-tail',
    origin: 'synthetic: a Vyper-style selector check with Vyper 0.3.7 metadata ({"vyper": [0, 3, 7]} + 000b) appended',
    code: asm('PUSH1 0x04; CALLDATASIZE; LT; PUSH2 :f; JUMPI; PUSH1 0x00; CALLDATALOAD; PUSH1 0xe0; SHR; PUSH4 0x313ce567; DUP2; XOR; PUSH2 :f; JUMPI; PUSH1 0x12; PUSH1 0x40; MSTORE; PUSH1 0x20; PUSH1 0x40; RETURN; @f; JUMPDEST; PUSH1 0x00; PUSH1 0x00; REVERT') + 'a165767970657283000307000b',
  });
  fx.push({ name: 'eip5202-blueprint', origin: 'synthetic: an EIP-5202 blueprint (0xfe71 preamble, version 0) holding initcode', code: '0xfe7100' + asm('PUSH2 0x0010; DUP1; PUSH2 0x0012; PUSH1 0x00; CODECOPY; PUSH1 0x00; RETURN').slice(2) + '5f5ff3' });
  fx.push({
    name: 'initcode-constructor',
    origin: 'synthetic: Solidity-style initcode (callvalue check, CODECOPY the runtime, RETURN) followed by its runtime',
    code: asm('PUSH1 0x80; PUSH1 0x40; MSTORE; CALLVALUE; DUP1; ISZERO; PUSH1 0x0f; JUMPI; PUSH1 0x00; DUP1; REVERT; JUMPDEST; POP; PUSH1 0x2d; DUP1; PUSH1 0x1d; PUSH1 0x00; CODECOPY; PUSH1 0x00; RETURN; INVALID') + `363d3d373d3d3d363d73${IMPL}5af43d82803e903d91602b57fd5bf3`,
  });
  fx.push({
    name: 'eip1967-proxy-fallback',
    origin: 'synthetic: an ERC-1967 proxy fallback (implementation slot SLOAD, CALLDATACOPY, DELEGATECALL, RETURNDATACOPY, return or revert)',
    code: asm('PUSH32 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc; SLOAD; CALLDATASIZE; PUSH1 0x00; DUP1; CALLDATACOPY; PUSH1 0x00; DUP1; CALLDATASIZE; PUSH1 0x00; DUP5; GAS; DELEGATECALL; RETURNDATASIZE; PUSH1 0x00; DUP1; RETURNDATACOPY; DUP1; DUP1; ISZERO; PUSH2 :rev; JUMPI; RETURNDATASIZE; PUSH1 0x00; RETURN; @rev; JUMPDEST; RETURNDATASIZE; PUSH1 0x00; REVERT'),
  });
  fx.push({
    name: 'create2-factory',
    origin: 'synthetic: a CREATE2 factory (salt from calldata, initcode copied from calldata, revert on failure, address returned)',
    code: asm('CALLDATASIZE; PUSH1 0x20; SWAP1; SUB; DUP1; PUSH1 0x20; PUSH1 0x00; CALLDATACOPY; PUSH1 0x00; CALLDATALOAD; SWAP1; PUSH1 0x00; CALLVALUE; CREATE2; DUP1; ISZERO; PUSH2 :bad; JUMPI; PUSH1 0x00; MSTORE; PUSH1 0x20; PUSH1 0x00; RETURN; @bad; JUMPDEST; PUSH1 0x00; DUP1; REVERT'),
  });
  fx.push({ name: 'log4-event', origin: 'synthetic: an event with three indexed topics (LOG4 over memory)', code: asm(`CALLVALUE; PUSH1 0x00; MSTORE; CALLER; ADDRESS; PUSH1 0x01; PUSH32 0x${word('9a')}; PUSH1 0x20; PUSH1 0x00; LOG4; STOP`) });
  fx.push({
    name: 'call-with-value',
    origin: 'synthetic: a CALL with value and all seven arguments, success checked',
    code: asm(`PUSH1 0x00; DUP1; DUP1; DUP1; SELFBALANCE; PUSH20 0x${addr('c0ffee')}; GAS; CALL; ISZERO; PUSH2 :x; JUMPI; STOP; @x; JUMPDEST; PUSH1 0x00; DUP1; REVERT`),
  });
  fx.push({
    name: 'staticcall-ecrecover',
    origin: 'synthetic: ECRECOVER through STATICCALL to precompile 1 (hash, v, r, s from calldata)',
    code: asm('PUSH1 0x80; PUSH1 0x00; DUP1; CALLDATACOPY; PUSH1 0x20; PUSH1 0x80; PUSH1 0x80; PUSH1 0x00; PUSH1 0x01; GAS; STATICCALL; POP; PUSH1 0x20; PUSH1 0x80; RETURN'),
  });
  fx.push({
    name: 'transient-reentrancy-lock',
    origin: 'synthetic: a transient-storage reentrancy lock (EIP-1153 TLOAD/TSTORE)',
    code: asm('PUSH1 0x00; TLOAD; ISZERO; PUSH2 :go; JUMPI; PUSH1 0x00; DUP1; REVERT; @go; JUMPDEST; PUSH1 0x01; PUSH1 0x00; TSTORE; PUSH1 0x00; DUP1; TSTORE; STOP'),
  });
  fx.push({
    name: 'cancun-opcodes',
    origin: 'synthetic: MCOPY, BLOBHASH and BLOBBASEFEE (Cancun)',
    code: asm('PUSH1 0x20; PUSH1 0x00; PUSH1 0x40; MCOPY; PUSH1 0x00; BLOBHASH; PUSH1 0x00; MSTORE; BLOBBASEFEE; PUSH1 0x20; MSTORE; PUSH1 0x40; PUSH1 0x00; RETURN'),
  });
  fx.push({ name: 'osaka-clz', origin: 'synthetic: CLZ (0x1e, Osaka) on a calldata word', code: asm('PUSH1 0x04; CALLDATALOAD; CLZ; PUSH1 0x00; MSTORE; PUSH1 0x20; PUSH1 0x00; RETURN') });
  fx.push({
    name: 'owner-selfdestruct',
    origin: 'synthetic: an owner check (SLOAD slot 0 against CALLER) guarding SELFDESTRUCT',
    code: asm('PUSH1 0x00; SLOAD; CALLER; EQ; PUSH2 :kill; JUMPI; PUSH1 0x00; DUP1; REVERT; @kill; JUMPDEST; CALLER; SELFDESTRUCT'),
  });
  fx.push({
    name: 'revert-with-reason',
    origin: 'synthetic: Error(string) revert data built in memory (selector 0x08c379a0)',
    code: asm(
      `PUSH32 0x08c379a000000000000000000000000000000000000000000000000000000000; PUSH1 0x00; MSTORE; PUSH1 0x20; PUSH1 0x04; MSTORE; PUSH1 0x0a; PUSH1 0x24; MSTORE; PUSH32 0x${Buffer.from('not owner!').toString('hex').padEnd(64, '0')}; PUSH1 0x44; MSTORE; PUSH1 0x64; PUSH1 0x00; REVERT`,
    ),
  });
  fx.push({
    name: 'push-leading-zeros',
    origin: 'synthetic: PUSH1-3 constants with and without a leading zero byte (decimal only without one: the fix the pinned commit made) and PUSH0',
    code: asm('PUSH1 0x00; PUSH1 0x01; ADD; PUSH2 0x00ff; PUSH2 0x0100; ADD; PUSH3 0x00ffff; PUSH3 0xffffff; ADD; PUSH0; PUSH4 0x00000001; ADD; STOP'),
  });
  {
    // every PUSH width with full data, consumed as an argument (never a bare constant)
    let s = '';
    for (let n = 1; n <= 32; n++) s += `PUSH${n} 0x${'a5'.repeat(n)}; POP; `;
    fx.push({ name: 'push-widths', origin: 'synthetic: PUSH1 to PUSH32, each with full data and popped', code: asm(s + 'STOP') });
  }
  fx.push({ name: 'truncated-push-at-end', origin: 'synthetic: code that ends inside a PUSH32 (5 of 32 bytes): the missing bytes read as zero', code: asm('PUSH1 0x01; PUSH1 0x02; ADD; POP') + '7f1122334455' });
  {
    let s = '';
    for (let i = 1; i <= 16; i++) s += `PUSH1 0x${i.toString(16).padStart(2, '0')}; `;
    for (let i = 1; i <= 16; i++) s += `DUP${i}; POP; `;
    for (let i = 1; i <= 15; i++) s += `SWAP${i}; `;
    fx.push({ name: 'dup-swap-all', origin: 'synthetic: sixteen pushes, then every DUPn and SWAPn', code: asm(s + 'STOP') });
  }
  {
    // unassigned opcodes and INVALID (the tool prints them as ASSERT_0x.. and INVALID)
    const bytes = [0x0c, 0x0d, 0x0e, 0x0f, 0x1f, 0x21, 0x2f, 0x4b, 0x4f, 0xa5, 0xb0, 0xc0, 0xd0, 0xe0, 0xef, 0xf6, 0xf9, 0xfb, 0xfc, 0xfe];
    fx.push({ name: 'unassigned-opcodes', origin: 'synthetic: unassigned opcodes and INVALID (data that only looks like code)', code: `0x${Buffer.from(bytes).toString('hex')}` });
  }
  {
    let s = 'PUSH1 0x01; ';
    for (let i = 0; i < 61; i++) s += 'ISZERO; ';
    fx.push({ name: 'deep-nesting', origin: 'synthetic: a chain of 61 ISZERO, printed as one nested statement', code: asm(s + 'PUSH1 0x00; SSTORE; STOP') });
  }
  {
    // a jump table: many JUMPDESTs (labels) and computed jumps
    let s = 'PUSH1 0x00; CALLDATALOAD; PUSH1 0xf8; SHR; PUSH1 0x05; MUL; PUSH1 0x10; ADD; JUMP; ';
    for (let i = 0; i < 12; i++) s += `JUMPDEST; PUSH1 0x${(i + 1).toString(16).padStart(2, '0')}; PUSH1 0x00; SSTORE; STOP; `;
    fx.push({ name: 'jump-table', origin: 'synthetic: a computed jump into twelve JUMPDEST entries', code: asm(s) });
  }
  fx.push({
    name: 'abi-decode-masks',
    origin: 'synthetic: ABI decoding of (address, uint256) with masks and a range check',
    code: asm(
      'PUSH1 0x44; CALLDATASIZE; LT; ISZERO; PUSH2 :ok; JUMPI; PUSH1 0x00; DUP1; REVERT; @ok; JUMPDEST; PUSH1 0x04; CALLDATALOAD; DUP1; PUSH20 0xffffffffffffffffffffffffffffffffffffffff; AND; DUP2; EQ; PUSH2 :ok2; JUMPI; PUSH1 0x00; DUP1; REVERT; @ok2; JUMPDEST; PUSH1 0x24; CALLDATALOAD; SWAP1; PUSH1 0x00; MSTORE; PUSH1 0x20; MSTORE; PUSH1 0x40; PUSH1 0x00; KECCAK256; PUSH1 0x00; SSTORE; STOP',
    ),
  });
  return fx;
}

/* ---------------------------------------------------------------- judge each */

const RISKY_HEX = new Set([7, 11, 15, 19, 23, 27, 31]);
const RISKY_LENGTHS = new Set([30, 60, 120, 240, 480, 960, 1920, 3840, 7680, 15360]);
/** A line the pinned tool may print without its NUL: a bare hex constant of a risky width, or a statement that fills its buffer. */
const risky = (line: string) => (/^0x[0-9a-f]*$/.test(line) ? RISKY_HEX.has((line.length - 2) / 2) : RISKY_LENGTHS.has(line.length));

async function judge(f: Fx): Promise<{ expected: string } | { why: string }> {
  const first = await disasmEvm(f.code, () => '');
  if (first.via !== 'native') return { why: (first.warning ?? 'not answered natively').replace(/^wjmelements\/evm not used: /, '').replace(/; disassembled by the TypeScript port$/, '') };
  for (let i = 0; i < 3; i++) {
    const again = await disasmEvm(f.code, () => '');
    if (again.via !== 'native' || again.text !== first.text) return { why: 'its output was not the same four times' };
  }
  const lines = first.text ? first.text.slice(0, -1).split('\n') : [];
  const bad = lines.filter(risky);
  if (bad.length) return { why: `${bad.length} line(s) the tool may print without a NUL (${bad[0].length} characters: ${bad[0].slice(0, 30)}...)` };
  return { expected: first.text };
}

/* ---------------------------------------------------------------- main */

const [dbArg, outArg, extra] = process.argv.slice(2);
if (!dbArg || dbArg === '--help' || dbArg === '-h' || extra !== undefined) {
  process.stderr.write('usage: node --disable-warning=ExperimentalWarning scripts/evm-fixtures.ts <copy of an index .sqlite> [<out.json>]\n');
  process.exit(2);
}
const dbFile = path.resolve(dbArg);
const out = outArg ? path.resolve(outArg) : FIXTURE;
const dataDir = path.join(REPO, 'data');
const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + path.sep);
const real = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : p);
if (inside(dbFile, dataDir) || inside(real(dbFile), real(dataDir)))
  fail(`${dbFile} is inside data/: copy the index elsewhere and give the copy (this script never opens the live index)`);
if (!fs.existsSync(dbFile)) fail(`${dbFile} does not exist`);

// The pinned vendor build, whatever BLAST_EVM_BIN (or .env) says.
process.env.BLAST_EVM_BIN = '';
const tool = evmToolStatus();
if (!tool.available) fail(`the native disassembler is not usable (${tool.problem}): run npm run evm:build`);
if (tool.commit !== EVM_COMMIT) fail(`vendor/evm was built from ${tool.commit ?? 'an unknown commit'}, the pin is ${EVM_COMMIT}: run npm run evm:build`);

const mainnet = mainnetCodes(dbFile);
const synthetic = syntheticCodes();
const codes: (Fx & { expected: string })[] = [];
const kept = { mainnet: 0, synthetic: 0 };
for (const [kind, list] of [['mainnet', mainnet], ['synthetic', synthetic]] as const)
  for (const f of list) {
    const r = await judge(f);
    process.stdout.write(`${'expected' in r ? 'kept' : 'left out'}  ${f.name}${'why' in r ? `: ${r.why}` : ''}\n`);
    if ('expected' in r) {
      codes.push({ ...f, expected: r.expected });
      kept[kind]++;
    }
  }

const doc = {
  about: `Snapshot-like codes for test/evm-native.test.ts: ${kept.mainnet} Ethereum mainnet runtime codes (from test/bytecode.test.ts, read from an index's bytecode analysis) and ${kept.synthetic} synthetic codes in the shapes the index holds (clones, proxies, dispatchers, metadata tails, blueprints, initcode, every PUSH width, new opcodes). expected is what wjmelements/evm prints for each (evm -d, at commit), taken through disasmEvm, the same four times. Every code here prints no statement the tool leaves without a terminating NUL, so expected is the same on every allocator. unterminated lists codes that do (the pinned commit can print stray heap bytes after such a statement): they have no expected output. Written by scripts/evm-fixtures.ts.`,
  tool: EVM_REPO,
  commit: EVM_COMMIT,
  codes,
  unterminated: UNTERMINATED,
};
fs.writeFileSync(out, `${JSON.stringify(doc, null, 1)}\n`);
process.stdout.write(`wrote ${codes.length} codes (${kept.mainnet} mainnet, ${kept.synthetic} synthetic) and ${UNTERMINATED.length} unterminated ones to ${path.relative(process.cwd(), out) || out}\n`);
