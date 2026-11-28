/**
 * The Vercel function's entry, staged as index.mjs beside handler.mjs, lookup.mjs, limit.mjs and the data file (the
 * function holds nothing else: ../stage.ts). Vercel's Node.js launcher calls the default export with the plain
 * node:http (req, res), helpers off. The page and its files are the CDN's, so only /api/check reaches this function:
 * POST answers, any other method gets 405. The data file is read once per instance, from beside this file. The client
 * for the rate limit comes from X-Forwarded-For, which Vercel overwrites with the client's IP. Imports only node:
 * builtins and its siblings (see lookup.ts).
 */
import fs from 'node:fs';
import { createHandler } from './handler.ts';
import { DATA_FILE, parseIndex } from './lookup.ts';

export default createHandler({ index: parseIndex(fs.readFileSync(new URL(`./${DATA_FILE}`, import.meta.url))), trustProxy: true });
