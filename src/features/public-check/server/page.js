// The public check's script (docs/public-check.md). It sends the address in the body of one POST to /api/check and
// nowhere else: never the address bar, the history, storage or a cookie. No framework, nothing from another origin;
// everything it shows is set as text.
(() => {
  'use strict';
  const byId = (id) => document.getElementById(id);
  const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
  const fmt = (n) => Number(n).toLocaleString('en-US');
  let meta = null;
  try {
    meta = JSON.parse(byId('meta').textContent);
  } catch {
    meta = null;
  }

  /* ---------------------------------------------------------------- age */

  const ago = (days) => {
    const hours = days * 24;
    if (hours < 1) return 'less than an hour ago';
    if (hours < 48) return `${Math.floor(hours)} hour${Math.floor(hours) === 1 ? '' : 's'} ago`;
    return `${Math.floor(days)} days ago`;
  };
  // Two ages: the snapshot's (when the copy was taken), and its data's (the newest contract read in it). A daily
  // refresh over a stalled ingest makes a new snapshot of old data, so the warning looks at both.
  if (meta && typeof meta.snapshotAt === 'number') {
    const now = Date.now() / 1000;
    const limit = meta.staleAfterDays;
    const days = (now - meta.snapshotAt) / 86400;
    const age = byId('age');
    if (age) age.textContent = ` (${ago(Math.max(0, days))})`;
    const newest = Math.max(0, ...(Array.isArray(meta.chains) ? meta.chains : []).map((c) => (c && c.reads && typeof c.reads.last === 'number' ? c.reads.last : 0)));
    const dataDays = newest > 0 ? (now - newest) / 86400 : null;
    const newestAge = byId('newest-age');
    if (newestAge && dataDays !== null) newestAge.textContent = ` (${ago(Math.max(0, dataDays))})`;
    const why = [];
    if (days > limit) why.push(`This snapshot is ${Math.floor(days)} days old, older than the ${limit} days it is meant to be at most.`);
    if (dataDays !== null && dataDays > limit)
      why.push(`The newest contract read in it is ${Math.floor(dataDays)} days old, older than the ${limit} days the snapshot is meant to be at most: the index may have stopped updating.`);
    const stale = byId('stale');
    if (stale && why.length) {
      stale.textContent = `${why.join(' ')} Its answers may be out of date.`;
      stale.hidden = false;
    }
  }

  /* ------------------------------------------------------------ the check */

  const HOW = {
    source: 'its own verified source',
    implementation: 'the verified source of the implementation it points at',
    'same-code': 'the verified source of a contract with byte-identical runtime code',
  };
  const KIND = {
    direct: 'its own verified source has the pattern',
    proxy: 'it is a proxy, and the implementation it points at has the pattern',
    clone: 'it is an EIP-1167 clone of a contract that has the pattern',
    'same-code': 'it runs byte-identical code to a contract that has the pattern',
    'same-source': 'it has the same verified source as a contract that has the pattern',
  };
  const REASON = {
    unverified: 'its code was read, but no verified source covers it (its own, or that of a contract with the same code)',
    'implementation-unverified': 'it is a proxy or clone whose implementation the index has no verified source for, or could not identify',
    'not-read': 'the index has found it but not read its code yet',
    'read-failed': 'the last attempt to read its code failed',
    'no-code': 'there is no contract code at this address on this chain',
  };

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const chainMeta = (id) => (meta && Array.isArray(meta.chains) ? meta.chains.find((c) => c.id === id) : undefined);
  const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;
  const names = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list.join(''));

  function chainItem(c) {
    const li = el('li', `chain ${c.matches.length ? 'hit' : c.checkable ? 'clean' : c.inIndex ? 'unknown' : 'absent'}`);
    const head = el('p');
    head.append(el('strong', '', `${c.chain}: `));
    if (c.matches.length) head.append(`matches ${plural(c.matches.length, 'signature', 'signatures')}.`);
    else if (c.checkable) head.append(`checked on ${HOW[c.how] ?? 'its verified source'}: matches none of the signatures.`);
    else if (c.inIndex) head.append(`in the index, but it could not be checked: ${REASON[c.reason] ?? 'no verified source covers its code'}.`);
    else {
      const m = chainMeta(c.chainId);
      head.append(`not in the index.${m && m.thin ? ` Coverage on ${c.chain} is thin, so that says very little.` : ' That says nothing about the contract either way.'}`);
    }
    li.append(head);
    if (c.matches.length) {
      const ul = el('ul', 'matches');
      for (const m of c.matches) {
        const item = el('li');
        item.append(el('strong', '', m.title), `: ${KIND[m.kind] ?? 'it matches'} (match: ${m.kind}). `);
        item.append(`${plural(m.deployments.total, 'deployment matches', 'deployments match')} this signature in the snapshot, ${fmt(m.deployments.onChain)} of them on ${c.chain}. `);
        const more = el('a', '', 'What a match does not show');
        more.setAttribute('href', `#sig-${m.signature}`);
        item.append(more, '.');
        ul.append(item);
      }
      li.append(ul);
    }
    return li;
  }

  function summary(answer) {
    const hits = answer.chains.filter((c) => c.matches.length).map((c) => c.chain);
    const clean = answer.chains.filter((c) => !c.matches.length && c.checkable).map((c) => c.chain);
    if (hits.length) return `Matches a published bug signature on ${names(hits)}.`;
    if (clean.length) return `No match: checked on ${names(clean)}.`;
    if (answer.chains.some((c) => c.inIndex)) return 'In the index, but it could not be checked.';
    return answer.chains.length === 1 ? `Not in the index on ${answer.chains[0].chain}.` : `Not in the index on any of the ${answer.chains.length} chains.`;
  }

  const result = byId('result');
  const form = byId('check-form');
  const input = byId('address');
  const select = byId('chain');
  const button = byId('check-button');
  let busy = false;

  function show(nodes, isError) {
    result.replaceChildren(...nodes);
    result.className = isError ? 'result error' : 'result';
    result.focus();
  }
  const fail = (text) => show([el('p', 'err', text)], true);

  async function run() {
    const address = input.value.trim();
    if (!ADDRESS.test(address)) return fail('Enter the contract address as 0x followed by exactly 40 hexadecimal digits.');
    const body = select.value ? { address, chain: Number(select.value) } : { address };
    let res;
    try {
      res = await fetch('/api/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      });
    } catch {
      return fail('The check could not reach the server. Try again.');
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || !data || !Array.isArray(data.chains)) return fail((data && typeof data.error === 'string' && data.error) || `The check failed (HTTP ${res.status}). Try again.`);
    const list = el('ul', 'chains');
    for (const c of data.chains) list.append(chainItem(c));
    const when = el('p', 'help', `Answer from the snapshot of ${new Date(data.snapshotAt * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC.`);
    show([el('h2', 'verdict', summary(data)), list, when], false);
  }

  if (form && input && select && button && result)
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (busy) return;
      busy = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = 'Checking…';
      try {
        await run();
      } finally {
        busy = false;
        button.removeAttribute('aria-busy');
        button.textContent = 'Check';
      }
    });
})();
