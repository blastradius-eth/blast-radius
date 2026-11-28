/**
 * How the public check words each published bug signature (the presets of src/query/presets.ts): what it looks for,
 * the incident in two sentences, and what a match does not show. The presets' own summaries speak of the historical
 * block they are valued at, which the public check does not use, so they are not shown as they are. Every preset needs
 * an entry here: the build refuses a preset it cannot word (test/public-check-build.test.ts checks each has one).
 */
import type { Preset } from '../../query/presets.ts';
import type { Signature } from './server/lookup.ts';

type Words = { summary: string; conditions: string; caveat: string };

export const PUBLIC_WORDS: Readonly<Record<string, Words>> = Object.freeze({
  'vyper-2023': {
    summary:
      'Vyper 0.2.15, 0.2.16 and 0.3.0 gave each @nonreentrant function its own lock slot, so a key shared between functions did not stop cross-function reentrancy. The bug had been fixed in 2021 without anyone seeing it was a vulnerability; attackers drained several Curve pools on 30 July 2023.',
    conditions: 'Vyper source compiled with 0.2.15, 0.2.16 or 0.3.0, in which two or more functions share one @nonreentrant key.',
    caveat:
      'A match means the contract was built with a broken compiler and relies on a lock it does not get. It does not show that it can be drained: an attacker also needs a way back in during the call (such as a raw ETH transfer or a token callback) and something to take, and the funds may have been moved, or the contract paused, since. Deployed code cannot be patched, so a contract that matched stays a match after it is emptied.',
  },
  'erc2771-multicall-2023': {
    summary:
      'Contracts that combine ERC-2771 meta-transactions (a trusted forwarder appends the sender to the call data) with a delegatecall-based Multicall let anyone spoof _msgSender(), for example to burn or move other holders’ tokens. Thirdweb pre-built contracts were exploited in December 2023.',
    conditions: 'Solidity source that inherits both ERC2771Context (or ERC2771ContextUpgradeable) and Multicall (or MulticallUpgradeable).',
    caveat:
      'This signature matches the combination, not the bug. OpenZeppelin fixed Multicall in 4.9.4 and 5.0.1, and contracts built on those fixed versions inherit both and match too. A contract is exposed only if its Multicall lacks that fix (an older OpenZeppelin Multicall, or another one that drops the forwarded sender) and it trusts a forwarder, or someone can make it trust one: anyone who can get a request through that forwarder can then act as any other address. A match is a reason to look, not a finding.',
  },
});

/** The public wording of one preset, without its counts (the build adds them). Throws for a preset with no wording. */
export function publicWords(p: Preset): Omit<Signature, 'deployments'> {
  const w = PUBLIC_WORDS[p.id];
  if (!w)
    throw new Error(
      `preset ${p.id} has no public wording: add what it looks for and what a match does not show to src/features/public-check/signatures.ts before publishing it`,
    );
  return { id: p.id, title: p.title, date: p.date, summary: w.summary, conditions: w.conditions, caveat: w.caveat, sources: p.sources.map((s) => ({ label: s.label, url: s.url })) };
}
