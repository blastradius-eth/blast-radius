# Security policy

Blast Radius is a security tool, so we hold it to the standard we ask of everyone else.

## Reporting a vulnerability

**Please don't open a public issue.** Report it privately through this repository's [private vulnerability reporting](https://github.com/blastradius-eth/blast-radius/security/advisories/new).

Include:
- what you found
- how to reproduce it
- the impact you expect

We aim to acknowledge reports within 3 business days and will keep you updated until a fix ships.

## In scope

- The indexer, query engine, command-line tool, API and web app in this repository.
- Anything that leaks a lookup's contents (a bug signature or a result list) through logs, caches, exports or the API.
- Any flaw that makes a query miss an affected contract or misreport the value at risk.

## Out of scope

- **Bugs in the contracts Blast Radius indexes.** Report those to the affected project. If funds are at risk right now, contact [SEAL 911](https://securityalliance.org/seal-911).
- **Vulnerabilities in the third-party services we read from:** Etherscan, RPC providers, Sourcify, Blockscout and DefiLlama.

## Disclosure

We fix first, then publish an advisory that credits you, unless you'd rather stay anonymous.
