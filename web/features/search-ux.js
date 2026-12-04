// search-ux browser module: re-run, refine and compare searches fast.
//   views    #/search-ux-saved (saved searches), #/search-ux-runs (recent runs, pick two to compare),
//            #/search-ux-compare/<a>/<b> (what changed), #/search-ux-help (query help, from GET /api/search-ux/fields)
//   results  "Save search" and "What changed since the last run" actions over the results table
//   form     autocomplete on the search form's inputs (GET /api/search-ux/suggest) and a line of links under it
//   keys     '/', 'g s|i|r|v|h', 'j'/'k', 'o'/'Enter', 'x', '?', Escape (see search-ux/shortcuts.js)
// Everything registers at module top level; helpers live in ./search-ux/.

import { $, addStylesheet, api, html, navigate, registerResultAction, registerSearchField, registerView, store, toast } from '../lib.js';
import { initAutocomplete } from './search-ux/autocomplete.js';
import { announce, initShortcuts, openOverlay } from './search-ux/shortcuts.js';
import { openSaveDialog, renderCompare, renderHelp, renderRuns, renderSaved } from './search-ux/views.js';

addStylesheet(new URL('./search-ux.css', import.meta.url));

registerView({ id: 'search-ux-saved', title: 'Saved searches', nav: 'Saved', order: 14, group: 'search', icon: 'bookmark', render: renderSaved });
registerView({ id: 'search-ux-runs', title: 'Recent runs', nav: 'Runs', order: 15, group: 'search', icon: 'history', render: renderRuns });
registerView({ id: 'search-ux-compare', title: 'Compare runs', nav: false, order: 16, render: renderCompare });
registerView({ id: 'search-ux-help', title: 'Query help', nav: false, order: 17, render: renderHelp });

/** The query the user ran (the form's own copy when it is the result on screen), else the server's. */
const queryOf = (result) => {
  const q = store.get('query');
  return q && typeof q === 'object' && store.get('result') === result ? q : (result?.query ?? {});
};

registerResultAction({
  id: 'search-ux:save',
  order: 60,
  label: 'Save search',
  title: 'Save this search (signature, chains, block) to re-run and compare it later',
  enabled: (result) => !!result?.query,
  run: async (result) => {
    const q = queryOf(result);
    try {
      await openSaveDialog({ query: q, name: typeof q.label === 'string' ? q.label : '', lastRunId: result?.commitment?.id ?? null });
    } finally {
      // The results toolbar keeps this button disabled until run() settles, so the dialog cannot hand focus back to it
      // when it closes (Save, Cancel, ✕ or Escape): focus would fall to <body>, 50 tab stops up. Give it back once the
      // toolbar has enabled the button again, unless the user has moved on to something else.
      setTimeout(() => {
        const at = document.activeElement;
        if (at && at !== document.body && at !== document.documentElement) return;
        $('[data-action="search-ux:save"]')?.focus();
      }, 0);
    }
  },
});

registerResultAction({
  id: 'search-ux:changes',
  order: 61,
  label: 'What changed since last run',
  title: 'Compare this list with the previous run of the same search',
  enabled: (result) => /^[0-9a-f]{16}$/.test(result?.commitment?.id ?? ''),
  run: async (result) => {
    const id = result.commitment.id;
    const { run, pending } = await api(`/api/search-ux/runs/${id}`);
    if (!run?.prevId) {
      toast(
        Number(pending) > 0
          ? `No earlier run of this search is indexed yet, and ${pending} stored runs are still being indexed: try again in a moment.`
          : 'This is the first stored run of this search: run it again later to see what changed.',
      );
      return;
    }
    navigate(`#/search-ux-compare/${run.prevId}/${id}`);
  },
});

// A line of links under the search form (both tabs). It owns no query fields.
registerSearchField({
  id: 'search-ux:links',
  order: 990,
  mode: 'both',
  keys: [],
  render: () =>
    html`<p class="hint sux-formlinks">
      <a href="#/search-ux-help">Query help</a>&nbsp;· <a href="#/search-ux-saved">Saved searches</a>&nbsp;· <a href="#/search-ux-runs">Recent runs</a>&nbsp;·
      <button type="button" class="link" data-search-ux-keys>Keyboard shortcuts <kbd>?</kbd></button>&nbsp;<span class="faint">· the inputs suggest values from the index as you type</span>
    </p>`,
  read: () => ({}),
  load: () => {},
  after: (el) => el.querySelector('[data-search-ux-keys]')?.addEventListener('click', openOverlay),
});

initAutocomplete({ announce });
initShortcuts();
