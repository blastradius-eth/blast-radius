// Validation for the finite, operator-approved inventory editor. No address discovery takes place here.
export const INVENTORY_CHAINS = [1, 42161, 10, 8453, 137];
const ADDRESS = /^0x[0-9a-f]{40}$/i;

export function parseHeldTokens(text, maxHeldTokens = 24) {
  const tokens = String(text || '').split(/[\s,]+/).filter(Boolean);
  if (tokens.length > maxHeldTokens) throw new Error(`Use at most ${maxHeldTokens} held-token candidates per deployment.`);
  if (tokens.some((token) => !ADDRESS.test(token))) throw new Error('Every held-token candidate must be a complete 0x address. Separate addresses with commas or new lines.');
  return [...new Set(tokens.map((token) => token.toLowerCase()))];
}

export function normalizeInventory(entries, { maxDeployments = 100, maxHeldTokens = 24 } = {}) {
  if (!Array.isArray(entries)) throw new Error('The inventory must be a JSON array of deployments.');
  if (entries.length > maxDeployments) throw new Error(`Use at most ${maxDeployments} approved deployments.`);
  const seen = new Set();
  return entries.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`Entry ${index + 1} must be a deployment object.`);
    if (!INVENTORY_CHAINS.includes(entry.chainId)) throw new Error(`Entry ${index + 1} needs a supported numeric chainId.`);
    const address = typeof entry.address === 'string' ? entry.address.trim().toLowerCase() : '';
    if (!ADDRESS.test(address)) throw new Error(`Entry ${index + 1} needs a complete 0x deployment address.`);
    const heldTokens = entry.heldTokens === undefined ? [] : entry.heldTokens;
    if (!Array.isArray(heldTokens) || heldTokens.length > maxHeldTokens || heldTokens.some((token) => typeof token !== 'string' || !ADDRESS.test(token.trim()))) {
      throw new Error(`Entry ${index + 1} needs an array of at most ${maxHeldTokens} valid held-token addresses.`);
    }
    const key = `${entry.chainId}:${address}`;
    if (seen.has(key)) throw new Error(`Entry ${index + 1} repeats a deployment already listed on that chain.`);
    seen.add(key);
    return { chainId: entry.chainId, address, heldTokens: [...new Set(heldTokens.map((token) => token.trim().toLowerCase()))] };
  });
}

export function parseInventoryImport(text, limits) {
  if (String(text).length > 200000) throw new Error('The inventory JSON is too large.');
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('Enter valid JSON: an array of deployments, or an object containing an entries array.'); }
  return normalizeInventory(Array.isArray(value) ? value : value?.entries, limits);
}

export function inventoryCounts(entries = []) {
  return Object.fromEntries(INVENTORY_CHAINS.map((chainId) => [chainId, entries.filter((entry) => entry.chainId === chainId).length]));
}

export function sameInventory(a, b) {
  const key = (entries) => JSON.stringify(entries.map((entry) => ({
    chainId: entry.chainId, address: entry.address.toLowerCase(), heldTokens: [...entry.heldTokens].map((token) => token.toLowerCase()).sort(),
  })).sort((x, y) => x.chainId - y.chainId || x.address.localeCompare(y.address)));
  return key(a) === key(b);
}

export function inventoryCandidates(entries, chainIds, seed) {
  return (entries || []).filter((entry) => chainIds.includes(entry.chainId) &&
    !(seed && entry.chainId === seed.chainId && entry.address.toLowerCase() === seed.address.toLowerCase()));
}
