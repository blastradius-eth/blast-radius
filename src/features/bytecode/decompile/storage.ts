/**
 * Storage: which state variables the code uses, inferred from the slots it reads and writes.
 *
 *   constant slot k                      a variable (_var<k>, or named: see below)
 *   keccak256(key . slot)                Solidity mapping at slot (nested: keccak256(key2 . keccak256(key1 . slot)))
 *   keccak256(slot . key)                Vyper HashMap at slot (nested likewise, the other way round); the slot may be a
 *                                        constant of any size (Vyper places what follows a huge array, say Point[10**29],
 *                                        past it; OpenZeppelin 5 namespaces sit at a hash)
 *   keccak256(slot) + i                  a dynamic array's element (the hash is often a constant in the code)
 *   keccak256(P) + i, P a mapping value  Solidity: the dynamic array (or bytes) stored there, _m[key][i]; Vyper <= 0.2:
 *                                        the struct or array a HashMap holds, _m[key].field<i>
 *   P + i, P a mapping value             the fixed array (or struct) a mapping holds: _m[key][i] (_m[key].field<k>)
 *   slot + i                             a fixed-size array at slot (Vyper's storage arrays; Solidity's static arrays),
 *                                        only when i is an index (no hash, no huge offset: a struct's member at an
 *                                        element's slot, keccak256(...) + i * 4 + 1, is not an array at slot 1)
 *   slot + i * s + f                     an array of s-slot structs (fixed or dynamic): _a[i].field<f>
 *   pattern + k                          a member of a struct
 *   (SLOAD(k) >> 8*o) & (2^(8*n) - 1)    a field packed into bytes o .. o+n-1 of slot k (Solidity)
 * Arrays are fitted together once every function is read (finish): a Vyper DynArray (its length at k, checked against
 * the index of its items at k + 1 + i) reads as _a[i] and _a.length; an array at k + 1 indexed by what an array at k
 * is indexed by is that array with the index plus one (constant folding moves an index's offset into the slot); the
 * members of a struct array (slots k .. k + s - 1 with the same stride s) are one array; an access that cannot be the
 * variable at its slot (an array index on a mapping or a lock) prints as STORAGE[...].
 * Names: a public getter that returns exactly a variable (with its arguments as the keys) names it after itself
 * (balanceOf -> _balanceOf); a slot compared with msg.sender is _owner; the EIP-1967 / EIP-1822 / OpenZeppelin slots
 * are named; a Vyper @nonreentrant lock (a constant slot a function checks, sets and clears with constants) is
 * _lock, listed with the functions that take it (functions that take different slots for the same key do not
 * exclude each other: the Vyper 0.2.15 - 0.3.0 bug).
 */
import { keccak256 } from 'viem';
import { ADD, ADDR_MASK, AND, CALLER, EQ, GT, ISZERO, LT, MUL, OR, SHL, SHR, SLOAD, SUB, bits, contains, eq, kids, lowMaskBits, type Expr, type Stmt } from './ir.ts';
import { walkStmts, stmtExprsAll } from './functions.ts';
import { ASSEMBLED } from './memory.ts';

export type SlotPat =
  | { k: 'const'; slot: bigint }
  | { k: 'map'; base: SlotPat; key: Expr }
  /** A fixed array at slot, or a dynamic array's data at keccak256(slot) (dyn); stride: slots per element (a struct array), off: the member. */
  | { k: 'array'; slot: bigint; index: Expr; dyn: boolean; stride?: bigint; off?: bigint }
  | { k: 'field'; base: SlotPat; off: bigint }
  /** base + index * stride: an element of the array (or struct array) a mapping value holds. */
  | { k: 'elem'; base: SlotPat; index: Expr; stride: bigint }
  /** keccak256(P) for a pattern P: the data of the dynamic value stored at P (Solidity), a HashMap's value (Vyper <= 0.2). */
  | { k: 'data'; base: SlotPat }
  | { k: 'other' };

export type StorageVar = { slot: string; kind: 'value' | 'mapping' | 'array' | 'packed'; name: string; type?: string; offset?: number; bytes?: number };

/** keccak256(uint256(k)) for small k: where solc and Vyper put a dynamic array's (or long string's) data. */
const KECCAK_OF = new Map<bigint, bigint>();
for (let k = 0n; k < 64n; k++) KECCAK_OF.set(BigInt(keccak256(`0x${k.toString(16).padStart(64, '0')}`)), k);

const WELL_KNOWN = new Map<bigint, string>([
  [0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbcn, '_implementation'], // EIP-1967
  [0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103n, '_admin'], // EIP-1967
  [0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50n, '_beacon'], // EIP-1967
  [0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7n, '_proxiableImplementation'], // EIP-1822
  [0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3n, '_zosImplementation'], // OpenZeppelin (zos) proxies
  [0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390bn, '_zosAdmin'],
  [0x9016d09d72d40fdae2fd8ceac6b6234c7706214fd39c1cd1e609a0528c199300n, '_ownableStorage'], // ERC-7201 (OpenZeppelin 5)
  [0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00n, '_initializableStorage'],
  [0x9b779b17422d0df92223018b32b4d1fa46e071723d6817e2486d003becc55f00n, '_reentrancyGuardStorage'],
  [0xcd5ed15c6e187e77e9aee88184c21f4f2182ab5827cb3b7e07fbedcd63f03300n, '_pausableStorage'],
]);

const SMALL_SLOT = 1n << 64n;
const C0: Expr = { t: 'c', v: 0n };

/** Index expressions this module builds itself (i + k): printed inline, never named (they have no definition). */
const SYNTH = new WeakSet<Expr>();
const addIndex = (i: Expr, k: bigint): Expr => {
  if (i.t === 'c') return { t: 'c', v: i.v + k };
  const e: Expr = { t: 'o', op: ADD, a: [i, { t: 'c', v: k }] };
  SYNTH.add(e);
  return e;
};

/**
 * A value that can be an array index: no keccak hash and no offset of 2^64 or more inside it (those are slots: a
 * struct member at an element's slot, a hashed mapping slot). A value read from somewhere (storage, calldata, memory)
 * is an index, however its own address was computed.
 */
function plainIndex(x: Expr): boolean {
  const seen = new Set<Expr>();
  const st = [x];
  while (st.length) {
    const e = st.pop()!;
    if (seen.has(e)) continue;
    seen.add(e);
    if (seen.size > 512) return false;
    if (e.t === 'sha') return false;
    if (e.t !== 'o') continue;
    if ((e.op === ADD || e.op === SUB) && e.a.some((y) => y.t === 'c' && y.v >= SMALL_SLOT)) return false;
    for (const y of e.a) st.push(y);
  }
  return true;
}

/** i * s (or i << k) with a small constant s: the index and the stride of a struct array; else stride 1. */
function strided(x: Expr): { index: Expr; stride: bigint } {
  if (x.t === 'o' && x.op === MUL && x.a[1].t === 'c' && x.a[1].v >= 2n && x.a[1].v <= 256n) return { index: x.a[0], stride: x.a[1].v };
  if (x.t === 'o' && x.op === SHL && x.a[0].t === 'c' && x.a[0].v >= 1n && x.a[0].v <= 8n) return { index: x.a[1], stride: 1n << x.a[0].v };
  return { index: x, stride: 1n };
}

const isValueOf = (p: SlotPat): boolean => p.k === 'map' || p.k === 'field' || p.k === 'elem' || p.k === 'data';

export function classify(e: Expr, vyper: boolean, depth = 0): SlotPat {
  if (depth > 8) return { k: 'other' };
  if (e.t === 'c') {
    if (e.v < SMALL_SLOT || WELL_KNOWN.has(e.v)) return { k: 'const', slot: e.v };
    const k = KECCAK_OF.get(e.v);
    if (k !== undefined) return { k: 'array', slot: k, index: C0, dyn: true };
    for (const [h, s] of KECCAK_OF) if (e.v > h && e.v - h < 1n << 16n) return { k: 'array', slot: s, index: { t: 'c', v: e.v - h }, dyn: true };
    return { k: 'const', slot: e.v };
  }
  if (e.t === 'sha' && e.w) {
    if (e.w.length === 1) {
      const w0 = e.w[0];
      if (w0.t === 'c') return { k: 'array', slot: w0.v, index: C0, dyn: true };
      // the hash of a mapping value's slot: the data of what it holds
      const p0 = classify(w0, vyper, depth + 1);
      if (isValueOf(p0) || p0.k === 'array') return { k: 'data', base: p0 };
      return { k: 'other' };
    }
    if (e.w.length === 2) {
      const [w0, w1] = e.w;
      const tryOrder = (slotW: Expr, key: Expr): SlotPat | null => {
        const b = slotW.t === 'c' ? ({ k: 'const', slot: slotW.v } as SlotPat) : classify(slotW, vyper, depth + 1);
        if (b.k === 'other' || b.k === 'array') return null;
        if (slotW.t !== 'c' && b.k === 'const') return null;
        return { k: 'map', base: b, key };
      };
      const first = vyper ? tryOrder(w0, w1) : tryOrder(w1, w0);
      if (first) return first;
      const second = vyper ? tryOrder(w1, w0) : tryOrder(w0, w1);
      if (second) return second;
    }
    return { k: 'other' };
  }
  if (e.t === 'o' && e.op === ADD) {
    const [x, y] = e.a;
    if (y.t === 'c') {
      const p = classify(x, vyper, depth + 1);
      switch (p.k) {
        case 'array':
          // a struct array's member; else the next element
          if (p.stride && p.stride > 1n) return { ...p, off: (p.off ?? 0n) + y.v };
          return { ...p, index: addIndex(p.index, y.v) };
        case 'map':
        case 'elem':
        case 'data':
          return { k: 'field', base: p, off: y.v };
        case 'field':
          return { k: 'field', base: p.base, off: p.off + y.v };
        case 'other': {
          if (!plainIndex(x)) return { k: 'other' };
          const s = strided(x);
          const st = s.stride > 1n ? { stride: s.stride } : {};
          // i + keccak256(k), the hash folded into a constant: a dynamic array's element
          const q = y.v >= SMALL_SLOT ? classify(y, vyper, depth + 1) : null;
          if (q && q.k === 'array' && q.dyn && q.index.t === 'c')
            return s.stride > 1n ? { ...q, index: s.index, ...st, off: q.index.v } : { ...q, index: addIndex(s.index, q.index.v) };
          // slot + i with the index first (constants go second): a fixed-size array at slot, when i is an index
          if (y.v >= SMALL_SLOT) return { k: 'other' };
          return { k: 'array', slot: y.v, index: s.index, dyn: false, ...st };
        }
      }
      return { k: 'other' };
    }
    for (const [base, idx] of [
      [x, y],
      [y, x],
    ]) {
      if (base.t === 'c' && base.v < SMALL_SLOT) return { k: 'array', slot: base.v, index: idx, dyn: false };
      const p = classify(base, vyper, depth + 1);
      if (p.k === 'array' && p.dyn && !p.stride && p.index.t === 'c' && p.index.v === 0n) {
        const s = strided(idx);
        return { ...p, index: s.index, ...(s.stride > 1n ? { stride: s.stride } : {}) };
      }
      if (isValueOf(p) && plainIndex(idx)) {
        const s = strided(idx);
        return { k: 'elem', base: p, index: s.index, stride: s.stride };
      }
    }
    return { k: 'other' };
  }
  return { k: 'other' };
}

/** The slot that names the variable a pattern belongs to. */
export function rootSlot(p: SlotPat): bigint | null {
  switch (p.k) {
    case 'const':
    case 'array':
      return p.slot;
    case 'map':
    case 'field':
    case 'elem':
    case 'data':
      return rootSlot(p.base);
    default:
      return null;
  }
}

/** Is there a mapping on the way from p to its variable? */
function hasMap(p: SlotPat): boolean {
  for (let q: SlotPat = p; ; ) {
    if (q.k === 'map') return true;
    if (q.k === 'field' || q.k === 'elem' || q.k === 'data') q = q.base;
    else return false;
  }
}

type VarInfo = {
  slot: bigint;
  kind: 'value' | 'mapping' | 'array' | 'packed';
  name: string | null;
  depth: number;
  address: boolean;
  fields: Map<number, number>; // byte offset -> bytes (packed fields)
  keyAddr: boolean[];
  lockOf: Set<string>;
  dyn: boolean;
  /** A Vyper DynArray: its length at this slot, its items after it. */
  dynLen: boolean;
  /** Packed fields as written (offset -> bytes): exact, so they win over the widths reads mask out. */
  wfields: Map<number, number>;
};

/** Two indices that are the same value: the same expression, the same argument, or reads of the same constant slot. */
function sameIndex(a: Expr, b: Expr): boolean {
  if (a === b || eq(a, b)) return true;
  const slotOf = (x: Expr): bigint | null => (x.t === 'rd' && x.op === SLOAD && x.a[0].t === 'c' ? x.a[0].v : null);
  const sa = slotOf(a);
  if (sa !== null && sa === slotOf(b)) return true;
  if (a.t === 'cd' && b.t === 'cd' && a.a.t === 'c' && b.a.t === 'c' && a.a.v === b.a.v) return true;
  if (a.t === 'arg' && b.t === 'arg' && a.i === b.i) return true;
  return false;
}

export class Storage {
  readonly vyper: boolean;
  private vars = new Map<bigint, VarInfo>();
  private pats = new WeakMap<Expr, SlotPat>();
  /** Root slots each function reads. */
  private readsBy = new Map<string, Set<bigint>>();
  private strings = new Set<bigint>();
  /** Constant slots that are elements of an array (its base slot, the element, the member of a struct array). */
  private elementOf = new Map<bigint, { base: bigint; index: bigint; field?: bigint }>();
  /** Indices (and strides) each fixed array slot is accessed with. */
  private fixedIdx = new Map<bigint, { index: Expr; stride: bigint }[]>();
  /** Values a constant slot's value bounds (require(i < SLOAD(k))): the index check of a Vyper DynArray at k. */
  private bounds = new Map<bigint, Expr[]>();
  /** Array slots that are another array's: slot -> that array's slot and what to add to the index. */
  private aliasOf = new Map<bigint, { base: bigint; add: bigint }>();
  /** Slots of a struct array's members -> the array's slot (its first member). */
  private groupOf = new Map<bigint, bigint>();
  private argTypes: string[] = [];
  /** While scanning: the index check (i - d < N) of the statement just before, with only named values since. */
  private guard: { index: Expr; d: bigint; checked: Expr } | null = null;

  constructor(vyper: boolean) {
    this.vyper = vyper;
  }

  pattern(slot: Expr): SlotPat {
    let p = this.pats.get(slot);
    if (!p) {
      p = classify(slot, this.vyper);
      // right after require(i - d < N), slot k + i is element i - d of the array at k + d: Vyper's base_coins[i - 1]
      // at slot 5 folds to 4 + i, which once read as the array at 3 (coins), index plus one
      const g = this.guard;
      if (g && p.k === 'array' && !p.dyn && !p.stride && sameIndex(p.index, g.index)) p = { ...p, slot: p.slot + g.d, index: g.checked };
      this.pats.set(slot, p);
    }
    return p;
  }

  private info(p: SlotPat): VarInfo | null {
    const r = rootSlot(p);
    if (r === null) return null;
    let v = this.vars.get(r);
    if (!v) {
      v = { slot: r, kind: 'value', name: null, depth: 0, address: false, fields: new Map(), keyAddr: [], lockOf: new Set(), dyn: false, dynLen: false, wfields: new Map() };
      this.vars.set(r, v);
    }
    if (hasMap(p)) {
      v.kind = 'mapping';
      const keys: Expr[] = [];
      for (let q: SlotPat = p; q.k === 'map' || q.k === 'field' || q.k === 'elem' || q.k === 'data'; q = q.base) if (q.k === 'map') keys.unshift(q.key);
      v.depth = Math.max(v.depth, keys.length);
      keys.forEach((k, i) => {
        if (isAddressy(k) || this.argType(k) === 'address') v!.keyAddr[i] = true;
      });
    } else if (p.k === 'array' && v.kind !== 'mapping') {
      v.kind = 'array';
      if (p.dyn) v.dyn = true;
      else {
        const l = this.fixedIdx.get(p.slot) ?? [];
        if (l.length < 64) l.push({ index: p.index, stride: p.stride ?? 1n });
        this.fixedIdx.set(p.slot, l);
      }
    }
    return v;
  }

  /** Learn from every storage access of a function's statements (`argTypes`: a public function's argument types). */
  scan(fnName: string, body: Stmt[], argTypes: string[] = []): void {
    this.argTypes = argTypes;
    const seen = new Set<Expr>();
    const mine = this.readsBy.get(fnName) ?? new Set<bigint>();
    this.readsBy.set(fnName, mine);
    const visit = (e: Expr, parent: Expr | null, grand: Expr | null): void => {
      if (e.t === 'rd' && e.op === SLOAD) {
        const p = this.pattern(e.a[0]);
        const v = this.info(p);
        if (v) mine.add(v.slot);
        if (v && parent) this.noteUse(v, e, parent, grand);
      }
      // the mask above a shift of a read sets the field's width, whichever of them was visited first (the shift has a
      // placeholder of its own, visited before the statement that masks it)
      if (e.t === 'o' && e.op === AND && e.a[1].t === 'c') {
        const sh = e.a[0];
        const r = sh.t === 'o' && sh.op === SHR ? sh.a[1] : null;
        if (r && r.t === 'rd' && r.op === SLOAD) {
          const v = this.info(this.pattern(r.a[0]));
          if (v) this.noteUse(v, r, sh, e);
        }
      }
      if (seen.has(e)) return;
      seen.add(e);
      if (e.t === 'o') this.noteBound(e);
      for (const x of kids(e)) visit(x, e, parent);
    };
    this.guard = null;
    walkStmts(body, (s) => {
      if (s.k === 'require') this.guard = offsetCheck(s.cond);
      for (const e of stmtExprsAll(s)) visit(e, null, null);
      if (s.k === 'sstore' && !s.transient) {
        const p = this.pattern(s.slot);
        const v = this.info(p);
        if (v) {
          const f = this.packedWrite(s);
          if (f) {
            narrowest(v.fields, f.off, f.bytes);
            narrowest(v.wfields, f.off, f.bytes);
          }
          if (isAddressy(s.val)) v.address = true;
        }
      }
      if ((s.k === 'require' || s.k === 'if') && s.cond) this.ownerCheck(s.cond);
      if (s.k !== 'require' && s.k !== 'def') this.guard = null;
    });
    this.guard = null;
    this.locks(fnName, body);
  }

  /** i < SLOAD(k) (or SLOAD(k) > i): a bound on an index by the value at a constant slot (a DynArray's length). */
  private noteBound(x: Extract<Expr, { t: 'o' }>): void {
    if (x.op !== LT && x.op !== GT) return;
    const [a, b] = x.op === LT ? x.a : [x.a[1], x.a[0]];
    if (!(b.t === 'rd' && b.op === SLOAD && b.a[0].t === 'c' && b.a[0].v < SMALL_SLOT) || a.t === 'c') return;
    const l = this.bounds.get(b.a[0].v) ?? [];
    if (l.length < 64) l.push(a);
    this.bounds.set(b.a[0].v, l);
  }

  /**
   * A read used under a mask or shift: an address, or a packed field (the mask above a shift sets its width). Not
   * the shifts and masks memory.ts builds to read a stored word back at another offset (ASSEMBLED): a whole word
   * copied after a 4-byte selector reads as v >> 32 and uint32(v), which once declared the slot as two fields.
   */
  private noteUse(v: VarInfo, read: Expr, parent: Expr, grand: Expr | null): void {
    if (parent.t !== 'o' || ASSEMBLED.has(parent)) return;
    if (parent.op === AND && parent.a[1].t === 'c') {
      const k = lowMaskBits(parent.a[1].v);
      if (k === 160) v.address = true;
      if (k > 0 && k < 256 && k % 8 === 0) narrowest(v.fields, 0, k / 8);
    }
    if (parent.op === SHR && parent.a[0].t === 'c' && parent.a[1] === read) {
      const sh = Number(parent.a[0].v);
      if (sh % 8 === 0 && sh > 0 && sh < 256) {
        let n = (256 - sh) / 8;
        if (grand && grand.t === 'o' && grand.op === AND && grand.a[0] === parent && grand.a[1].t === 'c' && !ASSEMBLED.has(grand)) {
          const k = lowMaskBits(grand.a[1].v);
          if (k > 0 && k % 8 === 0) n = Math.min(n, k / 8);
        }
        narrowest(v.fields, sh / 8, n);
      }
    }
    if (parent.op === EQ && parent.a.some((x) => x.t === 'env' && x.op === CALLER)) v.address = true;
  }

  /** SSTORE(k, (SLOAD(k) & ~(m << s)) | ((v & m) << s)): a write of a packed field. */
  packedWrite(s: Extract<Stmt, { k: 'sstore' }>): { off: number; bytes: number; val: Expr } | null {
    const val = s.val;
    if (val.t !== 'o' || val.op !== OR) return null;
    for (const [keep, put] of [
      [val.a[0], val.a[1]],
      [val.a[1], val.a[0]],
    ]) {
      if (keep.t !== 'o' || keep.op !== AND || keep.a[1].t !== 'c') continue;
      const old = keep.a[0];
      if (!(old.t === 'rd' && old.op === SLOAD && eq(old.a[0], s.slot))) continue;
      const hole = ~keep.a[1].v & ((1n << 256n) - 1n);
      if (hole === 0n) continue;
      let sh = 0n;
      while (((hole >> sh) & 1n) === 0n) sh++;
      const m = hole >> sh;
      const nb = lowMaskBits(m);
      if (nb === 0 || nb % 8 !== 0 || sh % 8n !== 0n) continue;
      let v = put;
      if (sh > 0n) {
        if (!(v.t === 'o' && v.op === SHL && v.a[0].t === 'c' && v.a[0].v === sh)) continue;
        v = v.a[1];
      }
      if (v.t === 'o' && v.op === AND && v.a[1].t === 'c' && v.a[1].v === m) v = v.a[0];
      else if (bits(v) > nb) continue;
      return { off: Number(sh / 8n), bytes: nb / 8, val: v };
    }
    return null;
  }

  private ownerCheck(cond: Expr): void {
    contains(cond, (x) => {
      if (x.t === 'o' && (x.op === EQ || x.op === 0x18 || x.op === 0x03)) {
        const [a, b] = x.a;
        const other = a.t === 'env' && a.op === CALLER ? b : b.t === 'env' && b.op === CALLER ? a : null;
        if (other) {
          const r = unmask(other);
          if (r.t === 'rd' && r.op === SLOAD) {
            const p = this.pattern(r.a[0]);
            if (p.k === 'const') {
              const v = this.info(p)!;
              v.address = true;
              if (!v.name && ![...this.vars.values()].some((o) => o.name === '_owner')) v.name = '_owner';
            }
          }
        }
      }
      return false;
    });
  }

  /**
   * A Vyper @nonreentrant lock: in one function, a constant slot that is read in a require and only ever written
   * with constants (set on entry, cleared on the way out).
   */
  private locks(fnName: string, body: Stmt[]): void {
    if (!this.vyper) return;
    const writes = new Map<bigint, Expr[]>();
    const checked = new Set<bigint>();
    walkStmts(body, (s) => {
      if (s.k === 'sstore' && s.slot.t === 'c') {
        const l = writes.get(s.slot.v) ?? [];
        l.push(s.val);
        writes.set(s.slot.v, l);
      }
      if (s.k === 'require' || s.k === 'if')
        contains(s.cond, (x) => {
          if (x.t === 'rd' && x.op === SLOAD && x.a[0].t === 'c') checked.add(x.a[0].v);
          return false;
        });
    });
    for (const [slot, vals] of writes) {
      if (!checked.has(slot) || vals.length < 2 || !vals.every((v) => v.t === 'c' && v.v < 4n)) continue;
      const distinct = new Set(vals.map((v) => (v as { v: bigint }).v));
      if (distinct.size < 2) continue;
      const v = this.info({ k: 'const', slot })!;
      v.lockOf.add(fnName);
    }
  }

  /** The variable and the keys (mapping keys, array indices, in order) a slot pattern reads, or null. */
  private chain(p: SlotPat): { root: bigint; keys: Expr[] } | null {
    const keys: Expr[] = [];
    let q: SlotPat = p;
    for (;;) {
      if (q.k === 'map') {
        keys.unshift(q.key);
        q = q.base;
      } else if (q.k === 'elem') {
        keys.unshift(q.index);
        q = q.base;
      } else if (q.k === 'field' || q.k === 'data') q = q.base;
      else break;
    }
    if (q.k === 'array') keys.unshift(q.index);
    else if (q.k !== 'const') return null;
    return { root: q.slot, keys };
  }

  /** Name variables after the public getters that return them as they are. */
  getter(fnName: string, nargs: number, body: Stmt[]): void {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(fnName)) return;
    const real = body.filter((s) => s.k !== 'def' && s.k !== 'require');
    // a string getter (no arguments, one variable read: its length word and its data at keccak256(slot))
    const reads = this.readsBy.get(fnName);
    if (nargs === 0 && reads && reads.size === 1 && !(real.length === 1 && real[0].k === 'return' && real[0].data.k === 'words')) {
      const v = this.vars.get([...reads][0]);
      let returnsRegion = false;
      walkStmts(body, (x) => {
        if (x.k === 'return' && x.data.k === 'region') returnsRegion = true;
      });
      if (v && returnsRegion && (v.kind === 'array' || v.kind === 'value')) {
        if (!v.name) v.name = `_${fnName}`;
        this.strings.add(v.slot);
        v.kind = 'value';
      }
      return;
    }
    if (real.length !== 1 || real[0].k !== 'return') return;
    const d = real[0].data;
    if (d.k !== 'words' || !d.w.length || d.w.length > 16) return;
    // every word returned is the variable at the getter's arguments (one word), or member i of the struct there (word i)
    let root: bigint | null = null;
    let keys0: Expr[] | null = null;
    for (let i = 0; i < d.w.length; i++) {
      const w = unmask(d.w[i]);
      if (!(w.t === 'rd' && w.op === SLOAD)) return;
      const p = this.pattern(w.a[0]);
      const m = d.w.length > 1 ? (p.k === 'field' ? { base: p.base, off: p.off } : { base: p, off: 0n }) : { base: p, off: 0n };
      if (m.off !== BigInt(i) || (d.w.length === 1 && (p.k === 'field' || p.k === 'data'))) return;
      const c = this.chain(m.base);
      if (!c || (root !== null && c.root !== root) || c.keys.length !== nargs) return;
      for (let j = 0; j < c.keys.length; j++) {
        const k = unmask(c.keys[j]);
        if (!(k.t === 'cd' && k.a.t === 'c' && k.a.v === BigInt(4 + 32 * j))) return;
        if (keys0 && !sameIndex(k, unmask(keys0[j]))) return;
      }
      root = c.root;
      keys0 ??= c.keys;
    }
    const v = root === null ? undefined : this.vars.get(root);
    if (!v) return;
    if (d.w.length === 1 && v.kind === 'value' && v.fields.size > 1) return;
    const name = `_${fnName}`;
    if (!v.name || v.name === '_owner') v.name = name;
  }

  /** Final names and the list for the storage section. */
  finish(): StorageVar[] {
    const used = new Set<string>();
    const out: StorageVar[] = [];
    // a lock is a value, whatever else an access at its slot looked like
    for (const v of this.vars.values()) if (v.lockOf.size && v.kind === 'array') v.kind = 'value';
    const isFixed = (slot: bigint) => {
      const v = this.vars.get(slot);
      return !!v && v.kind === 'array' && !v.dyn && !v.lockOf.size && !this.strings.has(slot);
    };
    /** One array's variable for another's slot; a constant read of that slot is then its element `el`. */
    const merge = (from: bigint, into: bigint, el: { index: bigint; field?: bigint }) => {
      const a = this.vars.get(from);
      const b = this.vars.get(into);
      if (!a || !b) return;
      if (!b.name && a.name) b.name = a.name;
      this.vars.delete(from);
      this.elementOf.set(from, { base: into, ...el });
    };
    // a Vyper DynArray at k: an index checked against the value at k indexes the items at k + 1 (or the items at
    // k + 1 are indexed by the value at k: an append)
    if (this.vyper)
      for (const [k, idxs] of this.bounds) {
        const items = this.fixedIdx.get(k + 1n);
        const v = this.vars.get(k);
        if (!items || !v || v.kind === 'mapping' || v.lockOf.size || !isFixed(k + 1n)) continue;
        const lenRead = (x: Expr) => x.t === 'rd' && x.op === SLOAD && x.a[0].t === 'c' && x.a[0].v === k;
        if (!items.some((it) => it.stride === 1n && (idxs.some((i) => sameIndex(i, it.index)) || lenRead(it.index)))) continue;
        v.dynLen = true;
        v.kind = 'array';
        v.dyn = false;
        this.aliasOf.set(k + 1n, { base: k, add: 0n });
        merge(k + 1n, k, { index: 0n });
        for (let j = 0n; j < 16n; j++) {
          const e = this.vars.get(k + 2n + j);
          if (!e || e.kind !== 'value' || e.name || e.lockOf.size) break;
          this.elementOf.set(k + 2n + j, { base: k, index: j + 1n });
          this.vars.delete(k + 2n + j);
        }
      }
    // an array at k + 1 indexed by what the array at k is indexed by is that array, the index plus one
    for (const k of [...this.fixedIdx.keys()].sort((a, b) => (a < b ? -1 : 1))) {
      if (this.aliasOf.has(k) || !isFixed(k) || !isFixed(k - 1n) || this.vars.get(k - 1n)?.dynLen) continue;
      const here = this.fixedIdx.get(k)!;
      const below = this.fixedIdx.get(k - 1n) ?? [];
      if (!here.every((h) => h.stride === 1n) || !here.some((h) => below.some((b) => b.stride === 1n && sameIndex(h.index, b.index)))) continue;
      const al = this.aliasOf.get(k - 1n);
      const to = al ? { base: al.base, add: al.add + 1n } : { base: k - 1n, add: 1n };
      this.aliasOf.set(k, to);
      merge(k, to.base, { index: to.add });
    }
    // the members of a struct array: fixed arrays with the same stride s at slots k .. k + s - 1
    const strides = [...this.fixedIdx.entries()].filter(([k, l]) => isFixed(k) && !this.aliasOf.has(k) && l.length && l.every((x) => x.stride > 1n && x.stride === l[0].stride));
    strides.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    for (const [k, l] of strides) {
      if (this.groupOf.has(k)) continue;
      const s = l[0].stride;
      this.groupOf.set(k, k);
      for (const [k2, l2] of strides) if (k2 > k && k2 < k + s && l2[0].stride === s && !this.groupOf.has(k2)) {
        this.groupOf.set(k2, k);
        merge(k2, k, { index: 0n, field: k2 - k });
      }
    }
    // constant slots right after a fixed-size array's base are its elements (read as _balances[1])
    for (const v of this.vars.values()) {
      if (v.kind !== 'array' || v.dyn || v.dynLen || v.lockOf.size) continue;
      const stride = this.fixedIdx.get(v.slot)?.[0]?.stride ?? 1n;
      for (let k = 1n; k < 16n; k++) {
        const e = this.vars.get(v.slot + k);
        if (!e || e.kind !== 'value' || e.name || e.lockOf.size) break;
        this.elementOf.set(v.slot + k, stride > 1n ? { base: v.slot, index: k / stride, field: k % stride } : { base: v.slot, index: k });
      }
    }
    for (const k of this.elementOf.keys()) this.vars.delete(k);
    // packed fields: the narrowest width each offset was read or written with, never past the next field
    for (const v of this.vars.values()) {
      for (const [o, b] of v.wfields) v.fields.set(o, b);
      const offs = [...v.fields.keys()].sort((a, b) => a - b);
      for (let i = 0; i < offs.length; i++) {
        const lim = (i + 1 < offs.length ? offs[i + 1] : 32) - offs[i];
        if (v.fields.get(offs[i])! > lim) v.fields.set(offs[i], lim);
      }
    }
    const locks = [...this.vars.values()].filter((v) => v.lockOf.size);
    for (const v of [...this.vars.values()].sort((a, b) => (a.slot < b.slot ? -1 : 1))) {
      let name = v.name ?? WELL_KNOWN.get(v.slot) ?? null;
      if (!name && v.lockOf.size) name = locks.length === 1 ? '_lock' : `_lock${hexShort(v.slot)}`;
      if (!name) name = v.kind === 'mapping' ? `_map${hexShort(v.slot)}` : v.kind === 'array' ? `_array${hexShort(v.slot)}` : `_var${hexShort(v.slot)}`;
      let n = name;
      for (let i = 2; used.has(n); i++) n = `${name}_${i}`;
      used.add(n);
      v.name = n;
      const packed = v.kind === 'value' && [...v.fields.entries()].some(([o, b]) => o > 0 || b < 32) && v.fields.size > 1;
      if (packed) {
        for (const [off, bytes] of [...v.fields.entries()].sort((a, b) => a[0] - b[0]))
          out.push({ slot: hexSlot(v.slot), kind: 'packed', name: this.fieldName(v, off), type: fieldType(bytes), offset: off, bytes });
      } else {
        const elems = [...this.elementOf.values()].filter((e) => e.base === v.slot);
        const stride = this.fixedIdx.get(v.slot)?.[0]?.stride ?? 1n;
        out.push({
          slot: hexSlot(v.slot),
          kind: v.kind,
          name: n,
          type: this.strings.has(v.slot)
            ? 'string'
            : v.kind === 'mapping'
              ? mapType(v)
              : v.kind === 'array'
                ? v.dyn || v.dynLen
                  ? 'uint256[]'
                  : stride > 1n
                    ? `struct[${Math.max(1, ...elems.map((e) => Number(e.index) + 1))}+]`
                    : `uint256[${Math.max(1, ...elems.map((e) => Number(e.index) + 1))}+]`
                : v.address
                  ? 'address'
                  : v.fields.size === 1 && v.fields.has(0) && v.fields.get(0)! < 32
                    ? fieldType(v.fields.get(0)!)
                    : 'uint256',
        });
      }
    }
    return out;
  }

  /**
   * The expressions a slot prints with (keys, indices) when it prints as a variable; null for STORAGE[...]. An index
   * this module built (i + 1) is not one: its operands are.
   */
  keysOf(slot: Expr): Expr[] | null {
    const p = this.pattern(slot);
    if (this.render(p, () => '') === null) return null;
    const out: Expr[] = [];
    const add = (e: Expr): void => {
      if (SYNTH.has(e)) for (const k of kids(e)) add(k);
      else if (e.t !== 'c') out.push(e);
    };
    const go = (q: SlotPat): void => {
      if (q.k === 'map') {
        go(q.base);
        add(q.key);
      } else if (q.k === 'array') add(q.index);
      else if (q.k === 'elem') {
        go(q.base);
        add(q.index);
      } else if (q.k === 'field' || q.k === 'data') go(q.base);
    };
    go(p);
    return out;
  }

  /** A read of a variable that holds an address (masking it to 160 bits changes nothing worth printing). */
  isAddressRead(e: Expr): boolean {
    if (!(e.t === 'rd' && e.op === SLOAD)) return false;
    const p = this.pattern(e.a[0]);
    if (p.k !== 'const') return false;
    const v = this.vars.get(p.slot);
    return !!v && v.address && !(v.kind === 'value' && v.fields.size > 1);
  }

  /** The type of a public function's argument (CALLDATALOAD(4 + 32k)), when the value is one. */
  private argType(e: Expr): string | undefined {
    const x = unmask(e);
    if (x.t !== 'cd' || x.a.t !== 'c' || x.a.v < 4n || (x.a.v - 4n) % 32n !== 0n) return undefined;
    return this.argTypes[Number((x.a.v - 4n) / 32n)];
  }

  /** What the storage section says after a variable's slot: a struct array's slots per element, a DynArray's layout. */
  note(slot: string): string {
    const v = this.vars.get(BigInt(slot));
    if (!v) return '';
    if (v.dynLen) return ', a DynArray: its length, then its items';
    const stride = v.kind === 'array' && !v.dyn ? (this.fixedIdx.get(v.slot)?.[0]?.stride ?? 1n) : 1n;
    return stride > 1n ? `, ${stride} slots per element` : '';
  }

  /** Functions that take each lock slot (for the storage section). */
  lockUsers(): Map<string, string[]> {
    const m = new Map<string, string[]>();
    for (const v of this.vars.values()) if (v.lockOf.size && v.name) m.set(v.name, [...v.lockOf]);
    return m;
  }

  fieldName(v: VarInfo, off: number): string {
    return off === 0 ? v.name! : `${v.name}_${off}`;
  }

  /**
   * The variable and field a packed read is (SLOAD(k) shifted and masked), if it is one. Only for a read printed where
   * it happens: a read with a name (made before a write to its slot, say) prints as that name, so the field of it is
   * uint16(v0 >> 8), never the field's name, which would read the slot again where the expression is printed.
   */
  fieldRead(e: Expr): string | null {
    let shift = 0;
    let bytes = 32;
    let x = e;
    if (x.t === 'o' && x.op === AND && x.a[1].t === 'c') {
      const k = lowMaskBits(x.a[1].v);
      if (!k || k % 8) return null;
      bytes = k / 8;
      x = x.a[0];
      if (x.nm !== undefined) return null;
    }
    if (x.t === 'o' && x.op === SHR && x.a[0].t === 'c') {
      shift = Number(x.a[0].v);
      if (shift % 8) return null;
      x = x.a[1];
      bytes = Math.min(bytes, 32 - shift / 8);
      if (x.nm !== undefined) return null;
    }
    if (!(x.t === 'rd' && x.op === SLOAD)) return null;
    if (x !== e && x.nm !== undefined) return null;
    const p = this.pattern(x.a[0]);
    if (p.k !== 'const') return null;
    const v = this.vars.get(p.slot);
    if (!v || !v.name) return null;
    const packed = v.kind === 'value' && v.fields.size > 1;
    if (!packed) return null;
    const off = shift / 8;
    const fb = v.fields.get(off);
    if (fb === undefined) return null;
    // the bytes read are the field's, or everything above its offset when it is the topmost field
    if (fb !== bytes && !(bytes === 32 - off && ![...v.fields.keys()].some((o) => o > off))) return null;
    return this.fieldName(v, off);
  }

  /** A packed field written whole: the field's name and the value. */
  fieldWrite(s: Extract<Stmt, { k: 'sstore' }>): { name: string; val: Expr } | null {
    const f = this.packedWrite(s);
    if (!f) return null;
    const p = this.pattern(s.slot);
    if (p.k !== 'const') return null;
    const v = this.vars.get(p.slot);
    if (!v || !v.name || !(v.kind === 'value' && v.fields.size > 1) || v.fields.get(f.off) !== f.bytes) return null;
    return { name: this.fieldName(v, f.off), val: f.val };
  }

  /** How a slot is printed: _name, _name[key][key], _name[i], _name[key].field1, or null (STORAGE[...]). */
  lvalue(slot: Expr, print: (e: Expr) => string): string | null {
    const p = this.pattern(slot);
    const s = this.render(p, print);
    return s;
  }
  private render(p: SlotPat, print: (e: Expr) => string): string | null {
    switch (p.k) {
      case 'const': {
        const el = this.elementOf.get(p.slot);
        if (el) {
          const b = this.vars.get(el.base);
          if (!b?.name) return null;
          return el.field !== undefined ? `${b.name}[${el.index}].field${el.field}` : `${b.name}[${el.index}]`;
        }
        const v = this.vars.get(p.slot);
        if (!v?.name) return null;
        // the slot of an array itself: a DynArray's (or a dynamic array's) length, a fixed array's first element
        if (v.kind === 'array' && !this.strings.has(v.slot)) {
          if (v.dynLen || v.dyn) return `${v.name}.length`;
          return this.groupOf.has(v.slot) ? `${v.name}[0].field0` : `${v.name}[0]`;
        }
        return v.name;
      }
      case 'map': {
        const b = this.render(p.base, print);
        return b === null ? null : `${b}[${print(p.key)}]`;
      }
      case 'array': {
        let slot = p.slot;
        let index = p.index;
        const al = this.aliasOf.get(slot);
        if (al && !p.dyn) {
          slot = al.base;
          if (al.add) index = addIndex(index, al.add);
        }
        const group = p.dyn ? undefined : this.groupOf.get(slot);
        const v = this.vars.get(group ?? slot);
        if (!v?.name) return null;
        // an index on a mapping or a lock cannot be that variable; nor are a DynArray's raw words (its length, then its
        // items) one of its items
        if (v.kind === 'mapping' || v.lockOf.size || (v.dynLen && !al && !p.dyn)) return null;
        if (this.strings.has(v.slot)) return `${v.name}.data[${print(index)}]`;
        if (p.stride && p.stride > 1n) return `${v.name}[${print(index)}].field${(group !== undefined ? slot - group : 0n) + (p.off ?? 0n)}`;
        return `${v.name}[${print(index)}]`;
      }
      case 'field': {
        if (p.base.k === 'elem' && p.base.stride > 1n) {
          const b = this.renderElem(p.base, print);
          return b === null ? null : `${b}.field${p.off}`;
        }
        if (p.base.k === 'data') {
          const b = this.render(p.base.base, print);
          return b === null ? null : this.vyper ? `${b}.field${p.off}` : `${b}[${p.off}]`;
        }
        const b = this.render(p.base, print);
        return b === null ? null : `${b}.field${p.off}`;
      }
      case 'elem': {
        const b = this.renderElem(p, print);
        return b === null ? null : p.stride > 1n ? `${b}.field0` : b;
      }
      case 'data': {
        const b = this.render(p.base, print);
        return b === null ? null : this.vyper ? `${b}.field0` : `${b}[0]`;
      }
      default:
        return null;
    }
  }
  private renderElem(p: Extract<SlotPat, { k: 'elem' }>, print: (e: Expr) => string): string | null {
    const b = this.render(p.base.k === 'data' ? p.base.base : p.base, print);
    return b === null ? null : `${b}[${print(p.index)}]`;
  }
}

/** i - d < N (or N > i - d), d and N constants: the bounds check of element i - d of an array (Vyper's base_coins[i - 1]). */
function offsetCheck(cond: Expr): { index: Expr; d: bigint; checked: Expr } | null {
  let x = cond;
  while (x.t === 'o' && x.op === ISZERO && x.a[0].t === 'o' && x.a[0].op === ISZERO) x = x.a[0].a[0];
  if (x.t !== 'o' || (x.op !== LT && x.op !== GT)) return null;
  const [a, n] = x.op === LT ? x.a : [x.a[1], x.a[0]];
  if (n.t !== 'c' || !(a.t === 'o' && a.op === SUB && a.a[1].t === 'c' && a.a[1].v > 0n && a.a[1].v < 256n)) return null;
  return { index: a.a[0], d: a.a[1].v, checked: a };
}

/** Keep the narrowest width seen for a packed field at an offset. */
function narrowest(fields: Map<number, number>, off: number, bytes: number): void {
  const had = fields.get(off);
  fields.set(off, had === undefined ? bytes : Math.min(had, bytes));
}

function mapType(v: VarInfo): string {
  let t = 'uint256';
  for (let i = v.depth - 1; i >= 0; i--) t = `mapping (${v.keyAddr[i] ? 'address' : 'uint256'} => ${t})`;
  return t;
}
/** A packed field's type by its width: 20 bytes is an address (Solidity packs addresses with flags and counters). */
const fieldType = (bytes: number): string => (bytes === 20 ? 'address' : bytes === 1 ? 'uint8' : `uint${bytes * 8}`);
export const hexSlot = (v: bigint): string => `0x${v.toString(16)}`;
const hexShort = (v: bigint): string => (v < 1n << 32n ? v.toString(16) : `_${v.toString(16).slice(0, 8)}`);

/** Strip a cast-like mask (address, uint8, ...) and bool(x). */
export function unmask(e: Expr): Expr {
  let x = e;
  for (let i = 0; i < 4; i++) {
    if (x.t === 'o' && x.op === AND && x.a[1].t === 'c' && lowMaskBits(x.a[1].v) > 0) x = x.a[0];
    else if (x.t === 'o' && x.op === ISZERO && x.a[0].t === 'o' && x.a[0].op === ISZERO) x = x.a[0].a[0];
    else break;
  }
  return x;
}

/** A value that is an address: msg.sender, tx.origin, this, or masked to 160 bits. */
export function isAddressy(e: Expr): boolean {
  if (e.t === 'env' && (e.op === CALLER || e.op === 0x32 || e.op === 0x30)) return true;
  if (e.t === 'o' && e.op === AND && e.a[1].t === 'c' && e.a[1].v === ADDR_MASK) return true;
  return false;
}
