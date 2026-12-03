import type { JobCtx } from '../../core/registry.ts';
import { mapLimit } from '../../util/async.ts';
import { logSink } from '../../util/log.ts';
import { assertAssessmentBlock, readAssessmentBlock, readDeploymentSnapshot } from './code.ts';
import { incidentExposure } from './exposure.ts';
import type { ManagedDeployment } from './inventory.ts';
import { attachReviewJob, saveResult, storedReview, type ChainCheck, type Match } from './store.ts';

type Block = Awaited<ReturnType<typeof readAssessmentBlock>>;
type Review = NonNullable<ReturnType<typeof storedReview>>;

async function checkChain(chain: ChainCheck, entries: ManagedDeployment[], item: Review, signal: AbortSignal) {
  const matches: Match[] = [];
  let block: Block | undefined;
  if (!entries.length) {
    chain.status = 'complete';
    chain.reason = 'No approved deployments on this chain.';
    return { matches, block };
  }
  try {
    block = await readAssessmentBlock(chain.chainId);
  } catch {
    chain.status = 'unavailable';
    chain.unresolved = entries.length;
    chain.reason = 'Could not pin an assessment block.';
    return { matches, block };
  }
  const pin = block;
  chain.block = String(pin.block);
  chain.blockHash = pin.blockHash;
  chain.timestamp = pin.timestamp;

  const snapshots = await mapLimit(entries, 3, async (entry) => {
    if (signal.aborted) return null;
    return readDeploymentSnapshot(entry.chainId, entry.address, pin).catch(() => null);
  });
  if (signal.aborted) return { matches, block };
  try {
    await assertAssessmentBlock(pin);
  } catch {
    chain.status = 'unavailable';
    chain.unresolved = entries.length;
    chain.reason = 'Could not verify that the assessment block remained canonical.';
    return { matches, block };
  }

  for (const [index, snapshot] of snapshots.entries()) {
    const entry = entries[index];
    if (!snapshot?.complete || (snapshot.status !== 'ok' && snapshot.status !== 'no-code')) {
      chain.unresolved++;
      continue;
    }
    chain.checked++;
    const executable = snapshot.executable;
    if (!executable || executable.codeHash !== item.seed.codeHash || executable.code !== item.snapshot.executable?.code) continue;
    matches.push({
      chainId: entry.chainId, address: entry.address, implementation: snapshot.proxy.implementation,
      proxyKind: snapshot.proxy.kind, codeHash: executable.codeHash, block: String(pin.block), blockHash: pin.blockHash,
      exposureStatus: 'pending',
    });
  }
  chain.matched = matches.length;
  chain.status = chain.unresolved ? 'partial' : 'complete';
  return { matches, block };
}

export async function runReview(id: string, ctx: JobCtx): Promise<void> {
  // The generic jobs API can report progress to readers. Keep deployment details in private review storage.
  return logSink.run(() => {}, async () => {
    const item = storedReview(id);
    if (!item || (item.jobId !== null && item.jobId !== ctx.jobId) || item.result.phase !== 'matching') {
      throw new Error('Review is unavailable.');
    }
    attachReviewJob(id, ctx.jobId);
    const result = item.result;
    const blocks = new Map<number, Block>();
    let finishedChains = 0;
    await mapLimit(result.chains, 2, async (chain) => {
      if (ctx.signal.aborted) return;
      const entries = item.inventory.filter((entry) => entry.chainId === chain.chainId);
      const { matches, block } = await checkChain(chain, entries, item, ctx.signal);
      if (ctx.signal.aborted) return;
      if (block) blocks.set(chain.chainId, block);
      result.matches.push(...matches);
      // Keep results stable regardless of provider response order. Exposure is supplementary, so do not sort by it.
      result.matches.sort((a, b) => a.chainId - b.chainId || a.address.localeCompare(b.address));
      saveResult(id, result);
      ctx.progress(++finishedChains, result.chains.length, 'Checking selected networks');
    });
    if (ctx.signal.aborted) return;

    result.phase = 'valuing';
    saveResult(id, result);
    let finishedValues = 0;
  const invalidated = new Set<number>();
  const totalMatches = result.matches.length;
    await mapLimit(result.matches, 2, async (match) => {
    if (ctx.signal.aborted || invalidated.has(match.chainId)) return;
      const entry = item.inventory.find((candidate) => candidate.chainId === match.chainId && candidate.address === match.address)!;
      const block = blocks.get(match.chainId)!;
    let exposure: Match['exposure'];
      try {
      exposure = await incidentExposure({
          chainId: match.chainId, address: match.address, heldTokens: entry.heldTokens,
          marketQuoteTokens: entry.marketQuoteTokens,
          block: block.block, blockTimestamp: block.timestamp, signal: ctx.signal, deadline: Date.now() + 45_000,
        });
      } catch {
      // Code evidence still has value when a supported valuation could not be completed.
      }
    if (ctx.signal.aborted || invalidated.has(match.chainId)) return;
    try {
      await assertAssessmentBlock(block);
      if (ctx.signal.aborted || invalidated.has(match.chainId)) return;
      if (exposure) match.exposure = exposure;
      match.exposureStatus = exposure ? 'ready' : 'unavailable';
    } catch {
      if (ctx.signal.aborted || invalidated.has(match.chainId)) return;
      invalidated.add(match.chainId);
      result.matches = result.matches.filter((item) => item.chainId !== match.chainId);
      const chain = result.chains.find((item) => item.chainId === match.chainId)!;
      Object.assign(chain, {
        status: 'unavailable', checked: 0, matched: 0, unresolved: chain.inventoryCount,
        reason: 'The assessment block could not be verified during valuation. Run a fresh review for this chain.',
      });
    }
    if (ctx.signal.aborted) return;
      saveResult(id, result);
    ctx.progress(++finishedValues, totalMatches, 'Valuing recorded matches');
    });
    if (ctx.signal.aborted) return;
    result.phase = 'complete';
    saveResult(id, result);
  });
}
