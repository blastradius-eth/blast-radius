import { AsyncLocalStorage } from 'node:async_hooks';
import { redact } from '../config.ts';

const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(7)}s`;
const fmt = (a: unknown) => (typeof a === 'string' ? a : a instanceof Error ? a.message : redact(a));

let quiet = false;
export function setQuiet(q: boolean) {
  quiet = q;
}

/**
 * Extra destination for log lines written inside an async context: the job runner runs each job under
 * logSink.run(appendToJobLog, ...), so whatever the job's code logs also lands in that job's log tail.
 */
export const logSink = new AsyncLocalStorage<(line: string) => void>();
const tee = (line: string) => {
  const sink = logSink.getStore();
  if (!sink) return;
  try {
    sink(line);
  } catch {
    /* a broken sink must never break logging */
  }
};

/** Logs go to stderr so CLI stdout stays clean JSON/CSV. Every line is redacted. */
export const log = {
  info: (...a: unknown[]) => {
    const line = redact(a.map(fmt).join(' '));
    if (!quiet) process.stderr.write(`${stamp()}  ${line}\n`);
    tee(line);
  },
  warn: (...a: unknown[]) => {
    const line = `⚠ ${redact(a.map(fmt).join(' '))}`;
    process.stderr.write(`${stamp()}  ${line}\n`);
    tee(line);
  },
  error: (...a: unknown[]) => {
    const line = `✖ ${redact(a.map(fmt).join(' '))}`;
    process.stderr.write(`${stamp()}  ${line}\n`);
    tee(line);
  },
};
