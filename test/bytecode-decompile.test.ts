/**
 * The decompiler (src/features/bytecode/decompile/): Dedaub-style pseudo-Solidity from runtime bytecode.
 *
 * Hand-made contracts (assembled below) pin down the idioms one at a time: an owner check as require, a mapping
 * read, a delegatecall proxy, an EIP-1167 clone, a loop. Real codes (test/fixtures/decompile/, public Ethereum
 * mainnet code; fixtures.json lists each one's address, compiler and the signatures the test names it with) cover
 * the dispatchers of solc 0.4 and Vyper 0.2.15, 0.3.7, 0.3.10 (dense table) and 0.4 (sparse buckets): the selectors
 * recovered must be those selectors.ts finds, and the Vyper 0.2.15 pool must show its per-function @nonreentrant
 * lock slots (the 2023 lock bug). Budgets: a tiny deadline or step budget gives a partial result that says so, and
 * hostile bytes never throw.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { toEventSelector, toFunctionSelector } from 'viem';
import { prepareEnv } from './helpers.ts';

const featuresDir = fileURLToPath(new URL('../src/features', import.meta.url));
const env = prepareEnv({ features: 'bytecode', featuresDir });
after(env.cleanup);

const { decompile, DECOMPILER_VERSION } = await import('../src/features/bytecode/decompile/index.ts');
const evm = await import('../src/features/bytecode/evm.ts');
const { extractSelectors, selectorHex } = await import('../src/features/bytecode/selectors.ts');

type Decompiled = ReturnType<typeof decompile>;

/* ------------------------------------------------------------------ helpers */

const OPS = new Map<string, number>();
for (let o = 0; o < 256; o++) if (evm.isAssigned(o)) OPS.set(evm.opName(o), o);

/**
 * A tiny assembler with labels: 'name:' is a JUMPDEST named name, 'PUSH2 @name' its address, 'PUSHn 0x..' a value
 * (left-padded to n bytes), anything else a mnemonic.
 */
function asm(src: string): string {
  const toks = src.split(/\s+/).filter(Boolean);
  const out: number[] = [];
  const labels = new Map<string, number>();
  const fix: { at: number; name: string; n: number }[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.endsWith(':')) {
      labels.set(t.slice(0, -1), out.length);
      out.push(0x5b);
      continue;
    }
    const m = /^PUSH(\d+)$/.exec(t);
    if (m) {
      const n = Number(m[1]);
      const a = toks[++i];
      out.push(0x5f + n);
      if (a.startsWith('@')) {
        fix.push({ at: out.length, name: a.slice(1), n });
        for (let j = 0; j < n; j++) out.push(0);
      } else {
        const hex = a.replace(/^0x/, '').padStart(n * 2, '0');
        assert.equal(hex.length, n * 2, `PUSH${n} data too long: ${a}`);
        for (let j = 0; j < n; j++) out.push(parseInt(hex.slice(2 * j, 2 * j + 2), 16));
      }
      continue;
    }
    const op = OPS.get(t);
    assert.ok(op !== undefined, `unknown mnemonic ${t}`);
    out.push(op);
  }
  for (const f of fix) {
    const v = labels.get(f.name);
    assert.ok(v !== undefined, `unknown label ${f.name}`);
    for (let j = 0; j < f.n; j++) out[f.at + j] = (v >> (8 * (f.n - 1 - j))) & 0xff;
  }
  return `0x${Buffer.from(out).toString('hex')}`;
}

const MASK = '0xffffffffffffffffffffffffffffffffffffffff';
/** Names as the runner passes them: selector / topic0 -> signature. */
function names(sigs: string[]) {
  const functions: Record<string, string> = {};
  const events: Record<string, string> = {};
  for (const s of sigs) {
    if (s.startsWith('event ')) events[toEventSelector(s.slice(6))] = s.slice(6);
    else functions[toFunctionSelector(s)] = s;
  }
  return { functions, events };
}
/** The text of one function (from its header line to its closing brace). */
function fnText(r: Decompiled, name: string): string {
  const f = r.functions.find((x) => x.name === name || x.signature === name);
  assert.ok(f, `no function ${name} in:\n${r.text.slice(0, 2000)}`);
  return r.text.split('\n').slice(f.startLine - 1, f.endLine).join('\n');
}
/** Every public selector the decompiler recovered. */
const recovered = (r: Decompiled) => new Set(r.functions.filter((f) => f.kind === 'public').map((f) => f.selector));
const byTable = (hex: string) => {
  const b = evm.hexToBytes(hex);
  return new Set(extractSelectors(b, evm.disassemble(b)).selectors.map(selectorHex));
};
/** The output's shape: one lineMap entry per line, functions within the text, no throw. */
function wellFormed(r: Decompiled): void {
  const lines = r.text.split('\n');
  assert.ok(r.lineMap, 'lineMap');
  assert.equal(r.lineMap!.length, lines.length);
  for (const f of r.functions) {
    assert.ok(f.startLine >= 1 && f.endLine >= f.startLine && f.endLine <= lines.length, `${f.name} lines ${f.startLine}-${f.endLine}`);
    assert.deepEqual(r.lineMap![f.startLine - 1], [f.entry, f.entry], `${f.name} header maps to its entry`);
  }
  for (const m of r.lineMap!) if (m) assert.ok(m[0] >= 0 && m[1] >= m[0]);
}

const FIX = fileURLToPath(new URL('./fixtures/decompile/', import.meta.url));
const fixtures = JSON.parse(fs.readFileSync(`${FIX}fixtures.json`, 'utf8')) as Record<string, { address: string; compiler: string; signatures: string[] }>;
const code = (f: string): string => (f.endsWith('.br') ? zlib.brotliDecompressSync(fs.readFileSync(FIX + f)).toString('utf8') : fs.readFileSync(FIX + f, 'utf8')).trim();
const run = (f: string, opts: Parameters<typeof decompile>[1] = {}) => decompile(code(f), { names: names(fixtures[f].signatures), deadline: Date.now() + 30_000, ...opts });

/* ------------------------------------------------------------------ hand-made contracts */

/** A Solidity-shaped contract: owner() getter, balanceOf(address) (a mapping at slot 1), setOwner(address) owner-only. */
const OWNED = asm(`
  PUSH1 0x80 PUSH1 0x40 MSTORE
  CALLVALUE DUP1 ISZERO PUSH2 @nv JUMPI PUSH1 0 DUP1 REVERT
  nv: POP
  PUSH1 4 CALLDATASIZE LT PUSH2 @fallback JUMPI
  PUSH1 0 CALLDATALOAD PUSH1 0xe0 SHR
  DUP1 PUSH4 0x8da5cb5b EQ PUSH2 @owner JUMPI
  DUP1 PUSH4 0x70a08231 EQ PUSH2 @balanceOf JUMPI
  DUP1 PUSH4 0x13af4035 EQ PUSH2 @setOwner JUMPI
  fallback: PUSH1 0 DUP1 REVERT
  owner: PUSH1 0 SLOAD PUSH20 ${MASK} AND PUSH1 0x80 MSTORE PUSH1 0x20 PUSH1 0x80 RETURN
  balanceOf:
    PUSH1 4 CALLDATALOAD PUSH20 ${MASK} AND PUSH1 0 MSTORE PUSH1 1 PUSH1 0x20 MSTORE
    PUSH1 0x40 PUSH1 0 KECCAK256 SLOAD PUSH1 0x80 MSTORE PUSH1 0x20 PUSH1 0x80 RETURN
  setOwner:
    PUSH1 0 SLOAD PUSH20 ${MASK} AND CALLER EQ PUSH2 @ok JUMPI PUSH1 0 DUP1 REVERT
    ok: PUSH1 4 CALLDATALOAD PUSH20 ${MASK} AND PUSH1 0 SSTORE STOP
`);

test('an owner check reads as require(msg.sender == _owner), a mapping read as _balanceOf[varg0]', () => {
  const r = decompile(OWNED, { names: names(['owner()', 'balanceOf(address)', 'setOwner(address)']) });
  wellFormed(r);
  assert.equal(r.complete, true);
  assert.equal(r.language, 'solidity');
  assert.deepEqual(recovered(r), new Set(['0x8da5cb5b', '0x70a08231', '0x13af4035']));
  assert.match(fnText(r, 'setOwner'), /require\(msg\.sender == _owner\);\n\s+_owner = varg0;/);
  assert.match(fnText(r, 'setOwner'), /function setOwner\(address varg0\) public nonPayable \{/);
  assert.match(fnText(r, 'owner'), /return _owner;/);
  assert.match(fnText(r, 'owner'), /public nonPayable view/);
  assert.match(fnText(r, 'balanceOf'), /return _balanceOf\[varg0\];/);
  assert.match(r.text, /address _owner; \/\/ STORAGE\[0x0\]/);
  assert.match(r.text, /mapping \(address => uint256\) _balanceOf; \/\/ STORAGE\[0x1\]/);
  assert.deepEqual(
    r.storage.map((v) => [v.slot, v.kind, v.name]),
    [
      ['0x0', 'value', '_owner'],
      ['0x1', 'mapping', '_balanceOf'],
    ],
  );
  // the dispatcher: the non-payable check once, then one case per selector, the fallback reverts
  const sel = fnText(r, '__function_selector__');
  assert.match(sel, /require\(msg\.value == 0\);/);
  assert.match(sel, /if \(function_selector == 0x8da5cb5b\) \{\n\s+owner\(\);/);
  assert.match(sel, /revert\(\);\n\}/);
});

test('without names a function is 0x<selector> and its slot _var<k> (owner-like slots are still _owner)', () => {
  const r = decompile(OWNED);
  assert.ok(r.functions.some((f) => f.name === '0x13af4035' && f.selector === '0x13af4035' && !f.signature));
  assert.match(r.text, /function 0x13af4035\(address varg0\) public nonPayable \{/);
  assert.match(fnText(r, '0x13af4035'), /require\(msg\.sender == _owner\);/);
  assert.match(fnText(r, '0x70a08231'), /return _map1\[varg0\];/);
});

/** An EIP-1967 proxy: every call delegated to the implementation slot, its return data passed back. */
const PROXY = asm(`
  CALLDATASIZE PUSH1 0 PUSH1 0 CALLDATACOPY
  PUSH1 0 PUSH1 0 CALLDATASIZE PUSH1 0
  PUSH32 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc SLOAD GAS DELEGATECALL
  RETURNDATASIZE PUSH1 0 PUSH1 0 RETURNDATACOPY
  DUP1 ISZERO PUSH2 @fail JUMPI
  RETURNDATASIZE PUSH1 0 RETURN
  fail: RETURNDATASIZE PUSH1 0 REVERT
`);

test('a delegatecall proxy: address(_implementation).delegatecall(msg.data), its return data passed back', () => {
  const r = decompile(PROXY);
  wellFormed(r);
  assert.equal(r.complete, true);
  const t = fnText(r, '__function_selector__');
  assert.match(t, /v0 = address\(_implementation\)\.delegatecall\(msg\.data\);/);
  assert.match(t, /require\(v0, RETURNDATA\);\n\s+return RETURNDATA;/);
  assert.deepEqual(r.storage, [{ slot: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc', kind: 'value', name: '_implementation', type: 'uint256' }]);
});

test('an EIP-1167 clone (and the PUSH0 form, ERC-7511) is a one-line delegatecall forwarder', () => {
  const target = 'bebc44782c7db0a1a60cb6fe97d0b483032ff1c7';
  for (const hex of [`0x363d3d373d3d3d363d73${target}5af43d82803e903d91602b57fd5bf3`, `0x365f5f375f5f365f73${target}5af43d5f5f3e5f3d91602a57fd5bf3`]) {
    const r = decompile(hex);
    wellFormed(r);
    assert.equal(r.complete, true);
    assert.match(r.text, new RegExp(`function __function_selector__\\(\\) public payable \\{ return address\\(0x${target}\\)\\.delegatecall\\(msg\\.data\\); \\}`));
    assert.equal(r.functions.length, 1);
  }
});

/** sum(uint256 n): a loop adding 0 .. n-1. */
const LOOP = asm(`
  PUSH1 0 CALLDATALOAD PUSH1 0xe0 SHR PUSH4 0x0c35dd61 EQ PUSH2 @sum JUMPI PUSH1 0 DUP1 REVERT
  sum:
    PUSH1 4 CALLDATALOAD PUSH1 0 PUSH1 0
    loop: DUP3 DUP2 LT ISZERO PUSH2 @end JUMPI
      SWAP1 DUP2 ADD SWAP1
      PUSH1 1 ADD
      PUSH2 @loop JUMP
    end: POP PUSH1 0 MSTORE PUSH1 0x20 PUSH1 0 RETURN
`);

test('a loop is a while with its variables assigned before it and on the way round', () => {
  const r = decompile(LOOP);
  wellFormed(r);
  assert.equal(r.complete, true);
  const t = fnText(r, '0x0c35dd61');
  assert.doesNotMatch(t, /goto/);
  // v0 (the sum) and v1 (the counter) start at 0; the loop runs while the counter is below the argument (operands
  // print in the EVM's order: ADD's first operand is the top of the stack)
  assert.match(t, /v0 = 0;\n\s+v1 = 0;\n\s+while \(v1 < varg0\) \{\n\s+v0 = v1 \+ v0;\n\s+v1 = v1 \+ 1;\n\s+\}\n\s+return v0;/);
  assert.match(t, /public payable view/);
});

/** Solidity 0.8's checked arithmetic and an Error(string) revert. */
const CHECKED = asm(`
  PUSH1 0 CALLDATALOAD PUSH1 0xe0 SHR PUSH4 0x771602f7 EQ PUSH2 @add JUMPI PUSH1 0 DUP1 REVERT
  add:
    PUSH1 0x24 CALLDATALOAD PUSH1 4 CALLDATALOAD
    DUP2 DUP2 ADD DUP1 DUP3 GT ISZERO PUSH2 @noov JUMPI
      PUSH4 0x4e487b71 PUSH1 0xe0 SHL PUSH1 0 MSTORE PUSH1 0x11 PUSH1 4 MSTORE PUSH1 0x24 PUSH1 0 REVERT
    noov:
    DUP1 PUSH2 0x03e8 LT PUSH2 @small JUMPI
      PUSH4 0x08c379a0 PUSH1 0xe0 SHL PUSH1 0x80 MSTORE PUSH1 0x20 PUSH1 0x84 MSTORE PUSH1 7 PUSH1 0xa4 MSTORE
      PUSH32 0x746f6f2062696700000000000000000000000000000000000000000000000000 PUSH1 0xc4 MSTORE PUSH1 0x64 PUSH1 0x80 REVERT
    small: PUSH1 0 MSTORE PUSH1 0x20 PUSH1 0 RETURN
`);

test('reverts decode: Panic(17) with its meaning, Error("...") as the reason of a require', () => {
  const r = decompile(CHECKED, { names: names(['add(uint256,uint256)']) });
  wellFormed(r);
  const t = fnText(r, 'add');
  // the sum is used three times, so it is named; GT(a, sum) reverting reads as require(a <= sum)
  assert.match(t, /v0 = varg0 \+ varg1;\n\s+require\(varg0 <= v0, Panic\(17\)\); \/\/ arithmetic overflow or underflow/);
  // the code returns early when 1000 < sum, and reverts with the reason otherwise
  assert.match(t, /require\(1000 < v0, Error\("too big"\)\);\n\s+return v0;/);
});

/* ------------------------------------------------------------------ real code */

test('WETH9 (solc 0.4.18): a simple ERC-20 with its storage, events, payable deposit and a shared private function', () => {
  const f = 'weth9.hex';
  const r = run(f);
  wellFormed(r);
  assert.equal(r.complete, true);
  assert.equal(r.language, 'solidity');
  assert.deepEqual(recovered(r), byTable(code(f)));
  assert.equal(recovered(r).size, 11);
  assert.deepEqual(
    r.storage.map((v) => `${v.type} ${v.name} ${v.slot}`),
    ['string _name 0x0', 'string _symbol 0x1', 'uint8 _decimals 0x2', 'mapping (address => uint256) _balanceOf 0x3', 'mapping (address => mapping (address => uint256)) _allowance 0x4'],
  );
  assert.deepEqual(new Set(r.events.map((e) => e.name)), new Set(['Transfer', 'Approval', 'Deposit', 'Withdrawal']));
  assert.match(r.text, /\/\/ Events\n(.*\n){0,3}Transfer\(address, address, uint256\);/);
  const withdraw = fnText(r, 'withdraw');
  assert.match(withdraw, /require\(_balanceOf\[msg\.sender\] >= varg0\);\n\s+_balanceOf\[msg\.sender\] = _balanceOf\[msg\.sender\] - varg0;/);
  assert.match(withdraw, /v0 = msg\.sender\.call\(\)\.value\(varg0\)\.gas\(\(varg0 == 0\) \* 2300\);\n\s+require\(v0\);\n\s+emit Withdrawal\(msg\.sender, varg0\);/);
  assert.match(fnText(r, 'deposit'), /function deposit\(\) public payable \{/);
  assert.match(fnText(r, 'approve'), /_allowance\[msg\.sender\]\[varg0\] = varg1;\n\s+emit Approval\(msg\.sender, varg0, varg1\);\n\s+return 1;/);
  assert.match(fnText(r, 'balanceOf'), /return _balanceOf\[varg0\];/);
  assert.match(fnText(r, 'totalSupply'), /return this\.balance;/);
  // transfer and transferFrom share the transfer logic: printed once, as a private function
  const priv = r.functions.filter((x) => x.kind === 'private');
  assert.ok(priv.length >= 1);
  const shared = priv.find((x) => fnText(r, x.name).includes('emit Transfer('))!;
  assert.ok(shared, 'the shared transfer function');
  assert.match(fnText(r, 'transfer'), new RegExp(`v0 = ${shared.name}\\(msg\\.sender, varg0, varg1\\);`));
  assert.match(fnText(r, 'transferFrom'), new RegExp(`v0 = ${shared.name}\\(varg0, varg1, varg2\\);`));
  // the string getter's copy loop is structured
  assert.doesNotMatch(fnText(r, 'name'), /goto/);
  assert.match(fnText(r, 'name'), /while \(true\) \{/);
  // payable / view
  const fn = (n: string) => r.functions.find((x) => x.name === n)!;
  assert.equal(fn('deposit').payable, true);
  assert.equal(fn('withdraw').payable, false);
  assert.equal(fn('balanceOf').view, true);
  assert.equal(fn('withdraw').view, false);
});

test('Vyper 0.3.7 (linear dispatcher, XOR compares): selectors, clamps, a dispatcher-wide msg.value check', () => {
  const f = 'vyper037-token.hex';
  const r = run(f);
  wellFormed(r);
  assert.equal(r.complete, true);
  assert.equal(r.language, 'vyper');
  assert.deepEqual(recovered(r), byTable(code(f)));
  const sel = fnText(r, '__function_selector__');
  assert.match(sel, /require\(msg\.value == 0\);/);
  assert.match(sel, /if \(function_selector == 0x18160ddd\) \{\n\s+totalSupply\(\);/);
  assert.ok(r.functions.filter((x) => x.kind === 'public').every((x) => !x.payable));
  assert.match(fnText(r, 'balanceOf'), /require\(varg0 >> 160 == 0\);/);
  // a constant string returned ABI-encoded gets its text as a comment
  assert.match(fnText(r, 'name'), /return \(32, 29, 0x[0-9a-f]+\); \/\/ "st-yETH snapshot voting power"/);
});

test('Vyper 0.4 (sparse buckets) and 0.3.10 (dense table): every entry of the jump tables', () => {
  for (const f of ['vyper04-sparse.hex', 'vyper0310-dense.hex.br']) {
    const r = run(f);
    wellFormed(r);
    assert.equal(r.complete, true, f);
    assert.deepEqual(recovered(r), byTable(code(f)), f);
    assert.match(fnText(r, '__function_selector__'), /\/\/ jump table indexed by the function selector/, f);
  }
  const r = run('vyper0310-dense.hex.br');
  assert.equal(recovered(r).size, 25);
  assert.match(fnText(r, 'renounceOwnership'), /require\(msg\.sender == _owner, Error\("Ownable: caller is not the owner"\)\);\n\s+emit OwnershipTransferred\(_owner, 0\);\n\s+_owner = 0;/);
  // a mapping of mappings keyed by address arguments
  assert.ok(r.storage.some((v) => v.name === '_allowance' && v.type === 'mapping (address => mapping (address => uint256))'));
});

test('a Curve pool built with Vyper 0.2.15: one @nonreentrant lock slot per function (the 2023 lock bug)', () => {
  const f = 'curve-vyper0215.hex.br';
  const t0 = Date.now();
  const r = run(f);
  wellFormed(r);
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(r.complete, true);
  assert.deepEqual(recovered(r), byTable(code(f)));
  assert.doesNotMatch(r.text, /goto/);
  const locks = r.storage.filter((v) => v.name.startsWith('_lock'));
  assert.equal(locks.length, 5);
  assert.match(r.text, /uint256 _lock1; \/\/ STORAGE\[0x1\], @nonreentrant lock taken by exchange\n/);
  assert.match(r.text, /\/\/ Note: 5 different lock slots; functions holding different slots do not exclude each other\./);
  const ex = fnText(r, 'exchange(int128,int128,uint256,uint256)');
  assert.match(ex, /function exchange\(int128 varg0, int128 varg1, uint256 varg2, uint256 varg3\) public nonPayable \{/);
  assert.match(ex, /^\s+require\(_lock1 == 0\);\n\s+_lock1 = 1;/m);
  assert.match(ex, /_lock1 = 0;\n\s+return v\d+;\n\}/);
  assert.match(ex, /require\(v\d+ >= varg3, Error\("Exchange resulted in fewer coins than expected"\)\);/);
  assert.match(ex, /= address\(_coins\[varg0\]\)\.transferFrom\(msg\.sender, this, varg2\);/);
  assert.match(ex, /emit TokenExchange\(msg\.sender, varg0, varg2, varg1, v\d+\);/);
  // internal functions shared by several public functions are printed once, as private functions
  assert.ok(r.functions.filter((x) => x.kind === 'private').length >= 4);
  assert.match(r.text, /function 0x[0-9a-f]+\((uint256 varg\d+(, )?)+\) private \{/);
  assert.match(fnText(r, 'balances'), /return _balances\[varg0\];/);
});

/* ------------------------------------------------------------------ budgets and hostile input */

test('under a tiny deadline or step budget the result is partial, says why, and is still well formed', () => {
  const f = 'curve-vyper0215.hex.br';
  for (const opts of [{ deadline: Date.now() - 1 }, { maxSteps: 2000 }]) {
    const r = run(f, opts);
    wellFormed(r);
    assert.equal(r.complete, false);
    assert.match(r.text, /\/\/ decompilation incomplete: (deadline reached|step budget of 2,000 instructions used up)/);
    assert.match(r.text, /^\/\/ Decompiled by Blast Radius/);
  }
});

test('hostile bytes never throw: random code, truncated PUSHes, bad jumps, loops, empty and non-hex input', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const cases: string[] = ['', '0x', 'not hex at all', '0x7f', '0x60', '0x56', '0x5b600056', '0x5b5b6000565b', '0xfe', '0x6001600157', '0x5b6000600055600056', '0x58565b'];
  for (let i = 0; i < 40; i++) cases.push(`0x${Buffer.from(Array.from({ length: 1 + Math.floor(rnd() * 400) }, () => Math.floor(rnd() * 256))).toString('hex')}`);
  // real code cut at odd places
  const weth = code('weth9.hex');
  for (const cut of [10, 101, 777, 1501, 3000]) cases.push(weth.slice(0, 2 + 2 * cut));
  for (const hex of cases) {
    const r = decompile(hex, { deadline: Date.now() + 5000 });
    assert.equal(typeof r.text, 'string');
    assert.ok(r.text.length > 0, hex);
    wellFormed(r);
    assert.ok(Array.isArray(r.warnings));
  }
  assert.match(decompile('').text, /No code/);
});

test('the interface: version, result fields, names are other people’s text', () => {
  assert.equal(typeof DECOMPILER_VERSION, 'number');
  const r = decompile(OWNED, { names: { functions: { '0x8da5cb5b': 'owner()‮<script>', '0x70a08231': 42 as unknown as string }, events: {} } });
  for (const k of ['language', 'text', 'functions', 'storage', 'events', 'warnings', 'complete', 'stats', 'lineMap']) assert.ok(k in r, k);
  assert.equal(typeof r.stats.blocks, 'number');
  assert.ok(r.stats.blocks > 0);
  assert.equal(typeof r.stats.ms, 'number');
  // a name is cleaned to a signature's characters; a non-string name is ignored
  assert.doesNotMatch(r.text, /<script>|‮/);
  assert.ok(r.functions.some((f) => f.selector === '0x70a08231' && f.name === '0x70a08231'));
  // every line that comes from code carries its pc, braces and comments do not
  const lines = r.text.split('\n');
  const setOwner = r.functions.find((f) => f.selector === '0x13af4035')!;
  for (let i = setOwner.startLine; i < setOwner.endLine - 1; i++) {
    if (lines[i].trim() === '}' || lines[i].trim().startsWith('//')) assert.equal(r.lineMap![i], null);
    else assert.ok(r.lineMap![i], `line ${i + 1} maps to a pc: ${lines[i]}`);
  }
});
