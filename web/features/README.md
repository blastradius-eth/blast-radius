# Web feature modules

Browser-side code for features: `web/features/<name>.js`, where `<name>` matches the backend feature in
`src/features/<name>/` (a web-only feature just has no backend folder).

- `GET /api/web-modules` returns `{"modules": ["/features/<name>.js", ...]}`: the `.js` files directly in this folder,
  sorted. Subfolders, dotfiles and non-`.js` files are not listed (a module can still import them).
- A module is left out when `BLAST_FEATURES` is set and does not name it, or when its backend feature failed to load.
- The app imports each module once at startup, before it renders the first page. A module that throws (or takes more
  than 10 s) is rolled back and named in a dismissible banner; the rest of the app keeps working.

A module imports `../lib.js` and registers at its top level:

```js
import { html, registerRowBadge } from '../lib.js';

registerRowBadge({ id: 'mine:badge', render: (row) => (row.extras.mine ? html`<span class="badge info">mine</span>` : '') });
```

Registries: `registerView`, `registerDrawerSection`, `registerResultAction`, `registerRowBadge`, `registerResultColumn`,
`registerSearchField`, `registerNavBadge`. Escape everything with ``html`…` ``, no inline scripts or styles (strict
CSP), same-origin `api()` calls only.

The full contract (loading, rules, toolkit, store and events, every registry, URLs) and a complete example feature are
in the "Web modules" section of [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md#web-modules).
