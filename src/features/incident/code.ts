/** Passive, block-pinned runtime inspection. Nothing here changes the indexed address or its implementation. */
import { keccak256, type Hex } from 'viem';
import { getChain } from '../../chains.ts';
import { httpError } from '../../core/registry.ts';
import { sha256 } from '../../db/db.ts';
import { EIP1967_BEACON_SLOT, EIP1967_IMPL_SLOT, ZOS_IMPL_SLOT, hasDelegatecall, slotAddress } from '../../analyze/bytecode.ts';
import { rpc, toHex, type RpcReq, type RpcRes } from '../../sources/rpc.ts';
import { decompileRuntime, disasmRuntime, MAX_RUNTIME_CODE, type DecompileRun } from '../bytecode/decompile-run.ts';

export type AssessmentBlock = {
  chainId: number;
  block: number;
  blockHash: string;
  timestamp: number;
  observedAt: string;
  statePosition: 'end-of-block';
};
export type RuntimeCode = {
  address: string;
  role: 'deployment' | 'implementation';
  code: string;
  /** SHA256 of the entire runtime bytes, including metadata; compatible with the index's code_hash. */
  codeHash: string;
  keccak256: string;
  size: number;
};
export type ProxyKind = 'none' | 'eip1167' | 'eip1967' | 'beacon' | 'zos' | 'unresolved';
export type ProxyStep = { address: string; kind: Exclude<ProxyKind, 'none' | 'unresolved'>; implementation: string; beacon: string | null };
export type DeploymentSnapshot = AssessmentBlock & {
  address: string;
  inspectedAt: string;
  status: 'ok' | 'no-code' | 'incomplete' | 'unsupported-proxy';
  complete: boolean;
  deployment: RuntimeCode | null;
  executable: RuntimeCode | null;
  proxy: { kind: ProxyKind; implementation: string | null; beacon: string | null; complete: boolean; steps: ProxyStep[] };
  warnings: string[];
};
export type CodeFormat = 'decompiled' | 'disassembly' | 'listing';
export type RenderedRuntime = {
  format: CodeFormat;
  text: string;
  complete: boolean;
  warnings: string[];
  engine: 'local-decompiler' | 'wjmelements/evm' | 'typescript-port' | 'unavailable';
  decompiled: DecompileRun | null;
};
export type CodeInspection = RenderedRuntime & {
  snapshot: DeploymentSnapshot;
  target: 'deployment' | 'implementation';
  code: RuntimeCode | null;
};

const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const WORD = /^0x[0-9a-f]{64}$/i;
const HEX_NUMBER = /^0x[0-9a-f]+$/i;
const MAX_PROXY_DEPTH = 4;

function addressOf(address: string): string {
  if (typeof address !== 'string' || !ADDRESS.test(address)) throw httpError(400, 'A valid 20-byte contract address is required.');
  return address.toLowerCase();
}
function numberOf(value: unknown): number | null {
  if (typeof value !== 'string' || !HEX_NUMBER.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}
function blockNumber(block: bigint): number {
  if (typeof block !== 'bigint' || block < 0n || block > BigInt(Number.MAX_SAFE_INTEGER)) throw httpError(400, 'Block must be a non-negative safe integer.');
  return Number(block);
}
function pinnedBlock(chainId: number, block: AssessmentBlock): AssessmentBlock {
  if (block.chainId !== chainId || !Number.isSafeInteger(block.block) || block.block < 0 || !HASH.test(block.blockHash) || block.statePosition !== 'end-of-block')
    throw httpError(400, 'The pinned block does not belong to this chain or is invalid.');
  return block;
}

/** Record one numbered end-of-block state. A block number cannot identify a transaction's position within a block. */
export async function readAssessmentBlock(chainId: number, block?: bigint): Promise<AssessmentBlock> {
  getChain(chainId);
  const wanted = block === undefined ? undefined : blockNumber(block);
  let header: any;
  try {
    header = await rpc(chainId).call('eth_getBlockByNumber', [wanted === undefined ? 'latest' : toHex(wanted), false]);
  } catch {
    throw httpError(502, 'The block header could not be read. No snapshot was established.');
  }
  if (header === null) throw httpError(404, 'The requested block was not found.');
  const number = numberOf(header?.number);
  const timestamp = numberOf(header?.timestamp);
  if (number === null || timestamp === null || typeof header?.hash !== 'string' || !HASH.test(header.hash) || (wanted !== undefined && number !== wanted))
    throw httpError(502, 'The provider returned an invalid or mismatched block header.');
  return { chainId, block: number, blockHash: header.hash.toLowerCase(), timestamp, observedAt: new Date().toISOString(), statePosition: 'end-of-block' };
}

/** Call once after a batch and its valuations; numbered state reads must not be accepted across a reorganization. */
export async function assertAssessmentBlock(block: AssessmentBlock): Promise<void> {
  pinnedBlock(block.chainId, block);
  const checked = await readAssessmentBlock(block.chainId, BigInt(block.block));
  if (checked.blockHash !== block.blockHash.toLowerCase()) throw httpError(409, 'The assessment block changed during inspection. Retry with a fresh snapshot.');
}

async function batch(chainId: number, requests: RpcReq[]): Promise<RpcRes[]> {
  try { return await rpc(chainId).batch(requests); }
  catch { return requests.map(() => ({ error: { code: -32000, message: 'State read unavailable' } })); }
}
async function runtimeAt(chainId: number, address: string, block: number, role: RuntimeCode['role']): Promise<RuntimeCode | null> {
  const [answer] = await batch(chainId, [{ method: 'eth_getCode', params: [address, toHex(block)] }]);
  if (answer?.error || typeof answer?.result !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(answer.result)) return null;
  const code = answer.result.toLowerCase();
  const size = (code.length - 2) / 2;
  if (size > MAX_RUNTIME_CODE) throw httpError(413, `Runtime bytecode exceeds the ${MAX_RUNTIME_CODE}-byte analysis limit.`);
  return { address, role, code, codeHash: sha256(Buffer.from(code.slice(2), 'hex')), keccak256: keccak256(code as Hex), size };
}
function cloneTarget(code: string): string | null {
  // These two complete byte patterns establish the target without relying on a PUSH20 appearing in arbitrary code.
  const match = code.match(/^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/)
    ?? code.match(/^0x365f5f375f5f365f73([0-9a-f]{40})5af43d5f5f3e5f3d91602a57fd5bf3$/);
  return match ? `0x${match[1]}` : null;
}

/**
 * Read supported proxy chains at one block. With AssessmentBlock input this performs no header reads: the caller
 * owns the final assertAssessmentBlock after the entire batch. With bigint/omitted input it checks the hash here.
 * `complete` is not affectedness evidence; status must be ok and executable nonempty before comparing code hashes.
 */
export async function readDeploymentSnapshot(chainId: number, address: string, block?: bigint | AssessmentBlock): Promise<DeploymentSnapshot> {
  getChain(chainId);
  const a = addressOf(address);
  const supplied = typeof block === 'object' && block !== null;
  const at = supplied ? pinnedBlock(chainId, block) : await readAssessmentBlock(chainId, block);
  const warnings: string[] = [];
  const steps: ProxyStep[] = [];
  const out: DeploymentSnapshot = {
    ...at, address: a, inspectedAt: new Date().toISOString(), status: 'incomplete', complete: false,
    deployment: null, executable: null,
    proxy: { kind: 'none', implementation: null, beacon: null, complete: false, steps }, warnings,
  };
  const seen = new Set<string>();
  let current = a;
  for (let depth = 0; depth <= MAX_PROXY_DEPTH; depth++) {
    if (seen.has(current)) { warnings.push('The proxy chain contains a cycle; executable code is unresolved.'); break; }
    seen.add(current);
    const runtime = await runtimeAt(chainId, current, at.block, depth === 0 ? 'deployment' : 'implementation');
    if (!runtime) { warnings.push(`Runtime code at ${current} could not be read at the assessment block.`); break; }
    if (depth === 0) out.deployment = runtime;
    if (runtime.size === 0) {
      if (depth === 0) { out.status = 'no-code'; out.complete = true; out.proxy.complete = true; }
      else warnings.push('A resolved implementation has no runtime code at the assessment block.');
      break;
    }
    let implementation = cloneTarget(runtime.code);
    let beacon: string | null = null;
    let kind: ProxyStep['kind'] = 'eip1167';
    if (!implementation && !hasDelegatecall(runtime.code)) {
      out.executable = runtime;
      out.status = 'ok'; out.complete = true; out.proxy.complete = true;
      break;
    }
    if (!implementation) {
      const slots = [EIP1967_IMPL_SLOT, EIP1967_BEACON_SLOT, ZOS_IMPL_SLOT];
      const reads = await batch(chainId, slots.map((slot) => ({ method: 'eth_getStorageAt', params: [current, slot, toHex(at.block)] })));
      if (reads.length !== slots.length || reads.some((r) => r.error || typeof r.result !== 'string' || !WORD.test(r.result))) {
        warnings.push('Proxy storage reads are incomplete; no direct-code or implementation conclusion was made.');
        out.proxy.kind = steps[0]?.kind ?? 'unresolved';
        break;
      }
      const targets = reads.map((r) => slotAddress(r.result));
      const nonzero = reads.filter((r) => !/^0x0{64}$/i.test(r.result)).length;
      if (nonzero !== 1 || targets.filter(Boolean).length !== 1) {
        out.status = 'unsupported-proxy'; out.proxy.kind = steps[0]?.kind ?? 'unresolved';
        warnings.push('Delegatecall code has no unambiguous supported proxy target. Inspect the deployment code; executable code remains unresolved.');
        break;
      }
      if (targets[0]) { kind = 'eip1967'; implementation = targets[0]; }
      else if (targets[2]) { kind = 'zos'; implementation = targets[2]; }
      else {
        kind = 'beacon'; beacon = targets[1];
        const [answer] = await batch(chainId, [{ method: 'eth_call', params: [{ to: beacon, data: '0x5c60da1b' }, toHex(at.block)] }]);
        implementation = !answer?.error && typeof answer?.result === 'string' ? slotAddress(answer.result) : null;
        if (!implementation) { warnings.push('The beacon implementation read was unavailable or invalid; the beacon address is not treated as executable code.'); out.proxy.kind = steps[0]?.kind ?? 'beacon'; out.proxy.beacon = steps[0]?.beacon ?? beacon; break; }
      }
    }
    const step: ProxyStep = { address: current, kind, implementation: implementation!, beacon };
    steps.push(step);
    if (steps.length === 1) Object.assign(out.proxy, { kind, implementation, beacon });
    if (depth === MAX_PROXY_DEPTH) { warnings.push('The supported proxy-chain depth limit was reached; executable code remains unresolved.'); break; }
    current = implementation!;
  }
  out.inspectedAt = new Date().toISOString();
  if (!supplied) await assertAssessmentBlock(at);
  return out;
}

/** Re-render preserved reviewed bytes, using the existing bounded local engines and no external decompiler. */
export async function renderRuntimeCode(code: string, format: CodeFormat = 'decompiled'): Promise<RenderedRuntime> {
  if (!['decompiled', 'disassembly', 'listing'].includes(format)) throw httpError(400, 'Format must be decompiled, disassembly or listing.');
  if (format === 'decompiled') {
    const decompiled = await decompileRuntime(code);
    return { format, text: decompiled.text, complete: decompiled.complete, warnings: [...decompiled.warnings], engine: 'local-decompiler', decompiled };
  }
  const assembly = await disasmRuntime(code, format === 'disassembly' ? 'evm' : 'listing');
  const partial = assembly.text.startsWith('; jump targets and unreached code are not shown');
  return { format, text: assembly.text, complete: !partial, warnings: [...(assembly.warning ? [assembly.warning] : []), ...(partial ? ['The listing analysis is incomplete.'] : [])], engine: assembly.via === 'native' ? 'wjmelements/evm' : 'typescript-port', decompiled: null };
}

export async function inspectRuntimeCode(opts: { chainId: number; address: string; block?: bigint | AssessmentBlock; format?: CodeFormat; target?: 'deployment' | 'implementation' }): Promise<CodeInspection> {
  const format = opts.format ?? 'decompiled';
  const target = opts.target ?? 'implementation';
  if (!['decompiled', 'disassembly', 'listing'].includes(format)) throw httpError(400, 'Format must be decompiled, disassembly or listing.');
  if (target !== 'deployment' && target !== 'implementation') throw httpError(400, 'Target must be deployment or implementation.');
  const at = typeof opts.block === 'object' && opts.block !== null ? pinnedBlock(opts.chainId, opts.block) : await readAssessmentBlock(opts.chainId, opts.block);
  const snapshot = await readDeploymentSnapshot(opts.chainId, opts.address, at);
  const code = target === 'deployment' ? snapshot.deployment : snapshot.executable;
  const rendered: RenderedRuntime = code && code.size > 0
    ? await renderRuntimeCode(code.code, format)
    : { format, text: '', complete: false, warnings: snapshot.status === 'no-code' ? ['No runtime code exists at the assessment block.'] : ['Executable code is unresolved. The deployment code can still be inspected when available.'], engine: 'unavailable', decompiled: null };
  await assertAssessmentBlock(at);
  return { ...rendered, snapshot, target, code, warnings: [...snapshot.warnings, ...rendered.warnings] };
}
