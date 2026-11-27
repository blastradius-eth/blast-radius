import crypto from 'node:crypto';

/** Runtime-bytecode helpers: code fingerprint and proxy detection. */

// EIP-1167 minimal proxy: 363d3d373d3d3d363d73 <20-byte implementation> 5af43d82803e903d91602b57fd5bf3
const EIP1167 = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i;
// Any other tiny forwarder (older Vyper create_forwarder_to, 0age-style proxies): PUSH20 <addr> GAS DELEGATECALL.
const SHORT_FORWARDER = /73([0-9a-f]{40})5af4/i;
const SHORT_FORWARDER_MAX_BYTES = 100;

export const EIP1967_IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
export const EIP1967_BEACON_SLOT = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50';
export const EIP1967_ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
// OpenZeppelin's pre-1967 "org.zeppelinos.proxy.implementation" slot.
export const ZOS_IMPL_SLOT = '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3';

export function codeHash(code: string): string | null {
  if (!code || code === '0x') return null;
  return crypto.createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex');
}

export function minimalProxyTarget(code: string): string | null {
  if (!code) return null;
  const m = code.match(EIP1167) ?? ((code.length - 2) / 2 <= SHORT_FORWARDER_MAX_BYTES ? code.match(SHORT_FORWARDER) : null);
  return m ? `0x${m[1].toLowerCase()}` : null;
}

/** Address stored in a 32-byte storage word, or null if the word is empty/not an address. */
export function slotAddress(word: string | null | undefined): string | null {
  if (!word || !/^0x[0-9a-f]{64}$/i.test(word)) return null;
  const hi = word.slice(2, 26);
  const addr = word.slice(26).toLowerCase();
  if (!/^0+$/.test(hi) || /^0+$/.test(addr)) return null;
  return `0x${addr}`;
}

/** Cheap check: does the bytecode contain DELEGATECALL (0xf4) as an opcode, skipping PUSH data. */
export function hasDelegatecall(code: string): boolean {
  if (!code || code.length < 4) return false;
  const bytes = Buffer.from(code.slice(2), 'hex');
  for (let i = 0; i < bytes.length; i++) {
    const op = bytes[i];
    if (op === 0xf4) return true;
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f; // PUSH1..PUSH32 data
  }
  return false;
}
