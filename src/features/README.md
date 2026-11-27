# Features

Each subfolder here is one feature: `src/features/<name>/index.ts`, loaded at startup in sorted name order by
`loadFeatures()` (`src/core/features.ts`). Its top-level code registers routes, commands, query conditions,
valuation adapters, result enrichers, code/source analyzers, migrations and jobs through `src/core/registry.ts`.
A feature never edits core files.

Read **[docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)** first: it has the plugin model, a step-by-step "How to
add a feature" guide with an example for every register function, migration id ranges, the job API, auth and env
vars, and the commitment format.

Quick rules:

- One folder per feature, named `[a-z0-9][a-z0-9_-]*`. Optional browser module: `web/features/<name>.js`. Tests: `test/<name>.test.ts`.
- Register at module top level. If loading throws, everything the feature registered is rolled back and the app keeps running without it.
- Never start timers or loops at module top level: use `registerService` / `registerSchedule` (they run in the server only).
- Feature routes live under `/api/<feature name>/` (exact paths; flags s, u, v, d only); POST/PUT/PATCH/DELETE routes are writes; mark a GET route `public: true` to serve it without a token.
- Feature migrations use ids `100-` and up and include the feature name (`120-alerts-tables`).
- Building on another feature: list it in `<name>/manifest.json` as `{"dependsOn": ["other"]}`; otherwise import only its non-registering modules (e.g. `../other/api.ts`).
- A condition declares the query fields it owns (`fields`, default `[key]`); unknown query fields are refused.
- `BLAST_FEATURES=a,b` loads only those features (`none` loads none); `BLAST_FEATURES_DIR` loads from another folder.
- Everything from contracts (names, sources, contacts) is attacker-controlled: escape it, never execute it.
