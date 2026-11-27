import { DEFAULT_CHAIN, getChain, parseChains } from '../chains.ts';
import type { Command } from '../core/registry.ts';
import { log } from '../util/log.ts';

/**
 * `discover sourcify`: a command of its own (the CLI picks the longest matching name), registered with the core
 * commands by src/commands/core.ts. The work is src/ingest/sourcify.ts discoverSourcify().
 */
export const SOURCIFY_COMMANDS: Command[] = [
  {
    name: 'discover sourcify',
    group: 'Build the index',
    usage: 'discover sourcify [--chain C] [--pages N] [--backfill]',
    summary: "queue verified contracts from Sourcify's listing (keyless, every chain)",
    help: [
      '  Newest first: the contracts verified since the last run (cursor sourcify-newest:<chain>); --backfill walks older',
      '  ones instead (cursor sourcify-backfill:<chain>). Sourcify cannot filter by language: fetch learns it from the',
      '  source. 5 pages of 200 per run by default, at most 50: the API serves single contracts, and full backfills belong',
      "  to Sourcify's Parquet export (https://docs.sourcify.dev/docs/repository/download-dataset/). Runs share a daily budget",
      '  of listing pages (BLAST_SOURCIFY_MAX_LIST_PAGES_PER_DAY; backfill may use a quarter of it). Env: BLAST_SOURCIFY*.',
    ].join('\n'),
    options: {
      chain: { type: 'string', multiple: true, describe: 'chain id, key or alias (default ethereum)' },
      pages: { type: 'string', describe: 'listing pages of 200 to read (default 5, at most 50)' },
      backfill: { type: 'boolean', describe: 'walk older contracts, below the lowest seen so far' },
    },
    run: async ({ values }) => {
      const ids = parseChains(values.chain ?? []);
      if (ids.length > 1) throw new Error('discover sourcify works on one chain at a time; pass a single --chain');
      const chainId = ids[0] ?? DEFAULT_CHAIN;
      let pages: number | undefined;
      if (values.pages !== undefined) {
        pages = Number(values.pages);
        if (!Number.isInteger(pages) || pages < 1 || pages > 50)
          throw new Error("--pages must be a whole number from 1 to 50 (Sourcify's API serves single contracts; for a full backfill use its Parquet export)");
      }
      const { discoverSourcify } = await import('../ingest/sourcify.ts');
      const { queued } = await import('../ingest/pipeline.ts');
      const r = await discoverSourcify(chainId, { pages, mode: values.backfill ? 'backfill' : 'newest' });
      const how = r.stopped
        ? `; stopped: ${r.stopped}`
        : r.mode === 'backfill'
          ? r.done
            ? '; the listing is walked to its end'
            : ''
          : r.caughtUp
            ? '; caught up'
            : '; the next run continues';
      log.info(`sourcify ${r.mode} on ${getChain(chainId).name}: added ${r.added} of ${r.seen} listed from ${r.pages} page(s)${how} (queue: ${queued(chainId)})`);
    },
  },
];
