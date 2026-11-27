import type { Query } from './engine.ts';

/** Ready-made bug signatures for well-documented shared-code incidents. */
export type Preset = {
  id: string;
  title: string;
  date: string;
  summary: string;
  sources: { label: string; url: string }[];
  query: Query;
};

export const PRESETS: Preset[] = [
  {
    id: 'vyper-2023',
    title: 'Vyper reentrancy lock bug',
    date: '2023-07-30',
    summary:
      'Vyper 0.2.15, 0.2.16 and 0.3.0 gave each @nonreentrant function its own lock slot, so a shared key did not stop cross-function reentrancy. The bug had been fixed in 2021 without anyone realizing it was a vulnerability, so nobody warned the contracts still built with those versions. Attackers drained Curve pools on July 30, 2023. Valued here at block 17,802,130 (00:00 UTC that day, about 13 hours before the first exploit).',
    sources: [
      { label: 'Vyper post-mortem', url: 'https://hackmd.io/@vyperlang/HJUgNMhs2' },
      { label: 'CertiK analysis', url: 'https://www.certik.com/resources/blog/2qbPMcyJpR5UfoKrcjWxlQ-vyper-incident-anaylsis' },
    ],
    query: { chains: [1], language: 'vyper', compiler: '0.2.15 || 0.2.16 || 0.3.0', features: ['vy:nonreentrant-shared-key'], block: 17_802_130, label: 'Vyper 2023 reentrancy lock' },
  },
  {
    id: 'erc2771-multicall-2023',
    title: 'ERC-2771 + Multicall address spoofing',
    date: '2023-12-08',
    summary:
      'Contracts that combine ERC-2771 meta-transactions (a trusted forwarder appends the sender) with a delegatecall-based multicall let anyone spoof _msgSender(), for example to burn or move other holders’ tokens. OpenZeppelin fixed Multicall in 4.9.4 / 5.0.1. Thirdweb pre-built contracts were exploited in December 2023. Valued here at block 18,709,288 (the last block before 2023-12-04 00:00 UTC, before thirdweb’s disclosure).',
    sources: [
      { label: 'OpenZeppelin disclosure', url: 'https://www.openzeppelin.com/news/arbitrary-address-spoofing-vulnerability-erc2771context-multicall-public-disclosure' },
      { label: 'BlockSec analysis', url: 'https://blocksec.com/blog/10-third-web-incident-incompatibility-between-trusted-modules-exposes-vulnerability' },
    ],
    query: {
      chains: [1],
      language: 'solidity',
      inherits: ['ERC2771Context|ERC2771ContextUpgradeable', 'Multicall|MulticallUpgradeable'],
      block: 18_709_288,
      label: 'ERC-2771 + Multicall',
    },
  },
];
