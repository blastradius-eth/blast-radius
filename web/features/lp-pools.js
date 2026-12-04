import { registerView, replaceRoute } from '../lib.js';
import { mountPublicPoolRanking } from './lp-pools/panel.js';

registerView({ id: 'lp-pools', title: 'Public LP ranking', nav: 'LP Pools', order: 19, group: 'monitor', icon: 'droplet', render });

function render(el, { query }) {
  return mountPublicPoolRanking(el, {
    chainId: query.get('chainId'),
    query: query.get('q') || '',
    onFilter: ({ chainId, query }) => {
      const next = new URLSearchParams();
      if (chainId !== null) next.set('chainId', String(chainId));
      if (query) next.set('q', query);
      replaceRoute(`#/lp-pools${next.size ? `?${next}` : ''}`);
    },
  });
}
