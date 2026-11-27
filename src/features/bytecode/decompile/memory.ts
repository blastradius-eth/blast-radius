/**
 * Symbolic memory for one path through a function. Writes are kept, unprinted, as segments (a 32-byte word, a byte,
 * or a copy from calldata, code, return data or another contract's code); reads are answered from them, so values
 * that go through memory (all of Vyper's variables, Solidity's ABI encoding, the words hashed for a mapping slot)
 * come back as the expressions that were stored. A write is printed (MEM[a] = v) only when something reads memory
 * the model cannot explain, or when two paths join with different contents and no variable can stand for them.
 *
 * Addresses are normalized to base + constant offset. Two addresses on the same base (or two constants) are compared
 * exactly; different bases may alias, except: a constant range ending below 0x80 never meets a symbolic address in
 * Solidity code (scratch space, the free memory pointer and the zero slot sit below every allocation), and base + k
 * is never below k. Anything that may alias a write is printed first and forgotten. `zero` says that every byte no
 * segment covers is still zero (true at the start of a call, until something is forgotten).
 */
import { ADD, AND, OR, SHL, SHR, c, cd, codeb, eq, isNamed, op, type Expr, type Src, type Stmt } from './ir.ts';

export type Seg = {
  base: Expr | null;
  off: number;
  /** Bytes covered; -1 for a copy of symbolic length (then `n`). */
  len: number;
  n: Expr | null;
  kind: 'w' | 'b' | 'cp';
  v: Expr | null;
  src: Src | null;
  printed: boolean;
  pc: number;
  /** A word remembered from a read (not a write): it never hides another word. */
  read?: true;
};

/** Hooks of the lifter: print a write, read a word of return data, read code bytes at a constant offset. */
export type MemCtx = {
  flush: (s: Seg) => void;
  retWord: (call: Stmt | null, off: Expr) => Expr | null;
  codeBytes: (off: number, n: number) => bigint;
  solidity: boolean;
  jumpdests: Set<number>;
};

const MAXOFF = 1n << 32n;
/** The largest region read word by word for a consumer (RETURN, LOG, a call's input). */
const MAX_WORDS = 64;

export function norm(e: Expr): { base: Expr | null; off: number } | null {
  if (e.t === 'c') return e.v < MAXOFF ? { base: null, off: Number(e.v) } : null;
  if (e.t === 'o' && e.op === ADD && e.a[1].t === 'c' && e.a[1].v < MAXOFF) return { base: e.a[0], off: Number(e.a[1].v) };
  return { base: e, off: 0 };
}
export const addrOf = (base: Expr | null, off: number): Expr => (base === null ? c(BigInt(off)) : off === 0 ? base : op(ADD, [base, c(BigInt(off))]));

const sameBase = (a: Expr | null, b: Expr | null): boolean => (a === null ? b === null : b !== null && eq(a, b));

/**
 * The shifts, masks and ORs this model (and lift.ts's memory copies) builds to cut a word out of what was written at
 * other offsets: Vyper <= 0.3 copies a stored word after a 4-byte selector (raw_call's concat) or EIP-712's 2-byte
 * prefix, which reads back as v >> 32 and uint32(v) << 224. They are not the program's own arithmetic, so storage.ts
 * takes no packed field from them.
 */
export const ASSEMBLED = new WeakSet<Expr>();
/** e, marked as built here, unless folding gave back `old` (what the piece was cut from) or one of its operands. */
export function assembled(e: Expr, ...old: Expr[]): Expr {
  if (e.t === 'o' && !old.some((o) => o === e || (o.t === 'o' && o.a.includes(e)))) ASSEMBLED.add(e);
  return e;
}

export class Mem {
  segs: Seg[];
  zero: boolean;
  constructor(segs: Seg[] = [], zero = true) {
    this.segs = segs;
    this.zero = zero;
  }
  clone(): Mem {
    return new Mem(this.segs.slice(), this.zero);
  }

  /** How a segment relates to the range [off, off + len) on base (len -1: open-ended). */
  private rel(s: Seg, base: Expr | null, off: number, len: number, ctx: MemCtx): 'same' | 'disjoint' | 'alias' {
    if (sameBase(s.base, base)) return 'same';
    const cst = s.base === null ? { off: s.off, len: s.len } : base === null ? { off, len } : null;
    if (cst && cst.len >= 0) {
      const symOff = s.base === null ? off : s.off;
      if (ctx.solidity && cst.off + cst.len <= 0x80) return 'disjoint';
      if (symOff >= cst.off + cst.len) return 'disjoint';
    }
    return 'alias';
  }

  private print(i: number, ctx: MemCtx): void {
    const s = this.segs[i];
    if (s.printed) return;
    ctx.flush(s);
    this.segs[i] = { ...s, printed: true };
  }

  /**
   * Print and forget every segment that may alias [off, off + len) on base. A code address saved at a constant
   * offset (Vyper 0.1/0.2 keep return addresses there) is kept: a compiler never overwrites one with data.
   */
  private dropAliases(base: Expr | null, off: number, len: number, ctx: MemCtx): void {
    let w = 0;
    let dropped = false;
    for (let i = 0; i < this.segs.length; i++) {
      const s = this.segs[i];
      if (base !== null && s.base === null && isCodeAddress(s.v, ctx)) {
        this.segs[w++] = s;
        continue;
      }
      if (this.rel(s, base, off, len, ctx) === 'alias') {
        if (s.read) continue; // a remembered read: forget it (nothing to print, and nothing else is unknown now)
        this.print(i, ctx);
        dropped = true;
        continue;
      }
      this.segs[w++] = this.segs[i];
    }
    this.segs.length = w;
    if (dropped) this.zero = false;
  }

  /**
   * Forget (without printing) every segment that may overlap s's range: after a join drops s, an older segment under
   * it must not show through (its bytes are unknown now). Code addresses at constant offsets stay.
   */
  invalidate(s: Seg, ctx: MemCtx): void {
    const before = this.segs.length;
    this.segs = this.segs.filter((k) => {
      if (k === s) return false;
      if (k.base === null && isCodeAddress(k.v, ctx) && s.base !== null) return true;
      const r = this.rel(k, s.base, s.off, s.len, ctx);
      if (r === 'disjoint') return true;
      if (r === 'alias') return false;
      if (k.len >= 0 && s.len >= 0 && (k.off + k.len <= s.off || s.off + s.len <= k.off)) return true;
      if (k.len >= 0 && s.len < 0 && k.off + k.len <= s.off) return true;
      if (k.len < 0 && s.len >= 0 && s.off + s.len <= k.off) return true;
      return false;
    });
    if (this.segs.length !== before) this.zero = false;
  }

  /** Print every pending segment that may overlap [off, off + len) on base (a read the model cannot answer). */
  flushRange(base: Expr | null, off: number, len: number, ctx: MemCtx): void {
    for (let i = 0; i < this.segs.length; i++) {
      const s = this.segs[i];
      if (s.printed) continue;
      const r = this.rel(s, base, off, len, ctx);
      if (r === 'disjoint') continue;
      if (r === 'same' && len >= 0 && s.len >= 0 && (s.off + s.len <= off || off + len <= s.off)) continue;
      if (r === 'same' && len >= 0 && s.len < 0 && off + len <= s.off) continue;
      if (r === 'same' && len < 0 && s.len >= 0 && s.off + s.len <= off) continue;
      this.print(i, ctx);
    }
  }

  /** Print everything pending and forget it all (an unknown write, or a callee that may write anywhere), but code addresses. */
  clobberAll(ctx: MemCtx): void {
    for (let i = 0; i < this.segs.length; i++) this.print(i, ctx);
    this.segs = this.segs.filter((s) => s.base === null && isCodeAddress(s.v, ctx));
    this.zero = false;
  }

  /** Print everything pending (keeping it known). */
  flushAll(ctx: MemCtx): void {
    for (let i = 0; i < this.segs.length; i++) this.print(i, ctx);
  }

  /** Is the word at a constant offset a saved code address? (for readBytes: such a word is never aliased) */
  private keepsCode(s: Seg, base: Expr | null, ctx: MemCtx): boolean {
    return base !== null && s.base === null && isCodeAddress(s.v, ctx);
  }

  /** Record that the word at base + off holds v (a value just read there): printed already, never flushed. */
  remember(base: Expr | null, off: number, v: Expr, pc: number): void {
    this.segs = this.segs.filter((s) => !(s.len >= 0 && sameBase(s.base, base) && s.off >= off && s.off + s.len <= off + 32));
    this.segs.push({ base, off, len: 32, n: null, kind: 'w', v, src: null, printed: true, pc, read: true });
  }

  write(addr: Expr, v: Expr, n: 1 | 32, pc: number, ctx: MemCtx): boolean {
    const a = norm(addr);
    if (!a) {
      this.clobberAll(ctx);
      return false;
    }
    this.dropAliases(a.base, a.off, n, ctx);
    // drop older segments on the same base that this write covers entirely (they can never be read again)
    this.segs = this.segs.filter((s) => !(s.len >= 0 && sameBase(s.base, a.base) && s.off >= a.off && s.off + s.len <= a.off + n));
    this.segs.push({ base: a.base, off: a.off, len: n, n: null, kind: n === 32 ? 'w' : 'b', v, src: null, printed: false, pc });
    return true;
  }

  copy(addr: Expr, n: Expr, src: Src, pc: number, ctx: MemCtx): boolean {
    if (n.t === 'c' && n.v === 0n) return true;
    const a = norm(addr);
    if (!a) {
      this.clobberAll(ctx);
      return false;
    }
    const len = n.t === 'c' && n.v < MAXOFF ? Number(n.v) : -1;
    if (len < 0 && n.t === 'c') {
      this.clobberAll(ctx);
      return false;
    }
    this.dropAliases(a.base, a.off, len, ctx);
    if (len >= 0) this.segs = this.segs.filter((s) => !(s.len >= 0 && sameBase(s.base, a.base) && s.off >= a.off && s.off + s.len <= a.off + len));
    this.segs.push({ base: a.base, off: a.off, len, n: len < 0 ? n : null, kind: 'cp', v: null, src, printed: false, pc });
    return true;
  }

  /**
   * The n bytes (1..32) at base + off as a number, or null when some byte is unknown. Bytes come from the newest
   * segment covering them (shifted and masked out of it), or are zero when nothing ever wrote them.
   */
  readBytes(base: Expr | null, off: number, n: number, ctx: MemCtx): Expr | null {
    const from: (Seg | null)[] = new Array(n).fill(null);
    const idx: number[] = new Array(n).fill(0);
    let filled = 0;
    for (let i = this.segs.length - 1; i >= 0 && filled < n; i--) {
      const s = this.segs[i];
      const r = this.rel(s, base, off, n, ctx);
      if (r === 'disjoint' || (r === 'alias' && (s.read || this.keepsCode(s, base, ctx)))) continue;
      if (r === 'alias') return null;
      if (s.len < 0) {
        if (off + n <= s.off) continue;
        // inside a copy of unknown length: known only where every byte is surely copied, which we cannot tell
        return null;
      }
      const lo = Math.max(off, s.off);
      const hi = Math.min(off + n, s.off + s.len);
      for (let p = lo; p < hi; p++)
        if (from[p - off] === null) {
          from[p - off] = s;
          idx[p - off] = p - s.off;
          filled++;
        }
    }
    if (filled < n && !this.zero) return null;
    // group consecutive bytes of the same segment into pieces
    let out: Expr = c(0n);
    let symbolic = 0;
    for (let p = 0; p < n; ) {
      const s = from[p];
      let q = p + 1;
      while (q < n && from[q] === s && (s === null || idx[q] === idx[q - 1] + 1)) q++;
      const cnt = q - p;
      let v: Expr | null;
      if (s === null) v = c(0n);
      else v = piece(s, idx[p], cnt, ctx);
      if (v === null) return null;
      if (v.t !== 'c') symbolic++;
      if (symbolic > 3) return null;
      const shift = 8 * (n - p - cnt);
      const part = shift ? assembled(op(SHL, [c(BigInt(shift)), v]), v) : v;
      out = assembled(op(OR, [out, part]), out, part);
      p = q;
    }
    return out;
  }

  /**
   * The code address saved in the word at the constant offset `off` (a Vyper 0.1/0.2 return address), or null: the
   * newest segment at a constant address that covers the word is exactly that word, and holds a code address. Writes
   * at symbolic addresses are passed over: they never overwrite one (dropAliases keeps it, and so does the
   * exploration's join, whose node keys are made of these words).
   */
  savedCodeAt(off: number, ctx: MemCtx): Expr | null {
    for (let i = this.segs.length - 1; i >= 0; i--) {
      const s = this.segs[i];
      if (s.base !== null) continue;
      if (s.len >= 0 ? s.off + s.len <= off || off + 32 <= s.off : off + 32 <= s.off) continue;
      return s.kind === 'w' && s.off === off && isCodeAddress(s.v, ctx) ? s.v : null;
    }
    return null;
  }

  /** Would a word written at base + off (a symbolic address) hide, from a read, a code address saved at a constant offset? */
  mayHideCode(base: Expr, off: number, ctx: MemCtx): boolean {
    return this.segs.some((s) => s.base === null && s.kind === 'w' && isCodeAddress(s.v, ctx) && this.rel(s, base, off, 32, ctx) === 'alias');
  }

  readWord(addr: Expr, ctx: MemCtx): Expr | null {
    const a = norm(addr);
    if (!a) return null;
    // fast path: the newest segment on the same base is a word at exactly this address
    for (let i = this.segs.length - 1; i >= 0; i--) {
      const s = this.segs[i];
      const r = this.rel(s, a.base, a.off, 32, ctx);
      if (r === 'disjoint' || (r === 'alias' && (s.read || this.keepsCode(s, a.base, ctx)))) continue;
      if (r === 'alias') return null;
      if (s.len >= 0 && (s.off + s.len <= a.off || a.off + 32 <= s.off)) continue;
      if (s.kind === 'w' && s.off === a.off) return s.v;
      break;
    }
    return this.readBytes(a.base, a.off, 32, ctx);
  }

  /**
   * What a consumer of memory finds in [addr, addr + n): known words (optionally after a 4-byte prefix, the shape of
   * a call's input and of a revert with an error), an exact copy of the call data or of the last return data, or an
   * opaque region (after printing every pending write it may cover).
   */
  region(addr: Expr, n: Expr, withPrefix: boolean, ctx: MemCtx): import('./ir.ts').Data {
    const a = norm(addr);
    if (n.t === 'c' && n.v === 0n) return { k: 'words', w: [], n: 0 };
    if (a && n.t === 'c' && n.v <= BigInt(32 * MAX_WORDS + 4)) {
      const L = Number(n.v);
      const words: Expr[] = [];
      let ok = true;
      if (withPrefix && L >= 4 && (L - 4) % 32 === 0) {
        const pre = this.readBytes(a.base, a.off, 4, ctx);
        if (pre && pre.t === 'c') {
          for (let i = 0; 4 + 32 * i < L; i++) {
            const w = this.readWord(addrOf(a.base, a.off + 4 + 32 * i), ctx);
            if (!w) {
              ok = false;
              break;
            }
            words.push(w);
          }
          if (ok) return { k: 'words', w: words, n: L, pre: pre.v };
        }
        ok = true;
        words.length = 0;
      }
      for (let i = 0; 32 * i < L; i++) {
        const w = i === Math.floor((L - 1) / 32) && L % 32 !== 0 ? this.readBytes(a.base, a.off + 32 * i, L % 32, ctx) : this.readWord(addrOf(a.base, a.off + 32 * i), ctx);
        if (!w) {
          ok = false;
          break;
        }
        words.push(w);
      }
      if (ok) return { k: 'words', w: words, n: L };
    }
    if (a) {
      // exactly the region a copy of the call data / return data wrote, and nothing newer over it
      for (let i = this.segs.length - 1; i >= 0; i--) {
        const s = this.segs[i];
        const r = this.rel(s, a.base, a.off, n.t === 'c' && n.v < MAXOFF ? Number(n.v) : -1, ctx);
        if (r === 'disjoint') continue;
        if (r === 'alias') break;
        if (s.kind === 'cp' && s.off === a.off && s.src && (s.src.k === 'calldata' || s.src.k === 'returndata') && s.src.off.t === 'c' && s.src.off.v === 0n) {
          const sameLen = s.len >= 0 ? n.t === 'c' && n.v === BigInt(s.len) : !!s.n && eq(s.n, n);
          if (sameLen && (s.src.k === 'calldata' ? isFull(n, 'calldata') : isFull(n, 'returndata')))
            return { k: 'copy', of: s.src.k === 'calldata' ? 'calldata' : 'returndata', n };
        }
        if (s.len >= 0 && (s.off + s.len <= a.off || (n.t === 'c' && a.off + Number(n.v) <= s.off))) continue;
        break;
      }
      this.flushRange(a.base, a.off, n.t === 'c' && n.v < MAXOFF ? Number(n.v) : -1, ctx);
    } else this.flushAll(ctx);
    return { k: 'region', a: addr, n };
  }
}

/** A value that is a code address: a pushed constant that is a JUMPDEST, or a return-address marker. */
export function isCodeAddress(v: Expr | null, ctx: MemCtx): boolean {
  if (!v) return false;
  if (v.t === 'mark') return v.i === -1;
  return v.t === 'c' && !!v.lit && v.v < 1n << 32n && ctx.jumpdests.has(Number(v.v));
}

/** n is all of the call data (CALLDATASIZE) or all of the last return data (RETURNDATASIZE). */
function isFull(n: Expr, of: 'calldata' | 'returndata'): boolean {
  if (of === 'calldata') return n.t === 'env' && n.op === 0x36;
  return n.t === 'rd' && n.op === 0x3d && !isNamed(n);
}

/** cnt bytes starting at byte i of segment s, as a number. */
function piece(s: Seg, i: number, cnt: number, ctx: MemCtx): Expr | null {
  if (s.kind === 'w') {
    const v = s.v!;
    if (i === 0 && cnt === 32) return v;
    const sh = 8 * (32 - i - cnt);
    const shifted = sh ? assembled(op(SHR, [c(BigInt(sh)), v]), v) : v;
    return assembled(op(AND, [shifted, c((1n << BigInt(8 * cnt)) - 1n)]), v, shifted);
  }
  if (s.kind === 'b') return assembled(op(AND, [s.v!, c(0xffn)]), s.v!);
  const src = s.src!;
  const at = op(ADD, [src.off, c(BigInt(i))]);
  switch (src.k) {
    case 'calldata': {
      const w = cd(at);
      return cnt === 32 ? w : op(SHR, [c(BigInt(8 * (32 - cnt))), w]);
    }
    case 'code':
      if (at.t === 'c') return at.v < MAXOFF ? c(ctx.codeBytes(Number(at.v), cnt)) : c(0n);
      return codeb(at, cnt);
    case 'returndata': {
      const w = ctx.retWord(src.call, at);
      if (!w) return null;
      return cnt === 32 ? w : op(SHR, [c(BigInt(8 * (32 - cnt))), w]);
    }
    default:
      return null;
  }
}

