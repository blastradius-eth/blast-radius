/**
 * Worker thread for the code view (decompile-run.ts starts one per run). The decompiler interprets attacker-controlled
 * bytecode, and its work grows with the code, so it never runs on the main thread: the runner terminates this worker at
 * the time limit (BLAST_DECOMPILE_TIMEOUT_MS) whatever it is doing, and the worker's heap is capped
 * (BLAST_DECOMPILE_MEMORY_MB). The decompiler also gets a deadline of its own, earlier than the hard limit, so a large
 * contract comes back cut short (complete: false) with what it has instead of being killed with nothing.
 *
 * Every worker runs one job and is gone after it (no state carries over from one contract to the next):
 *
 * workerData  { mode: 'decompile', module, code, names, budgetMs, maxSteps? }   module: the decompiler's file: URL
 *             { mode: 'disasm', module, code, format: 'evm' | 'listing', budgetMs }   module: disasm.ts's file: URL
 *             budgetMs: the run's own deadline is that long after it starts (the listing's CFG, which resolves jump
 *             targets, gets it too); the hard time limit also starts then, with { type: 'started' }, so loading the
 *             modules never eats the decompiler's time
 *             { mode: 'spare', modules }   a spare started ahead of need: it loads the modules (0.3-0.6 s for the
 *             decompiler's), posts { type: 'ready' }, then runs the one job sent to it as { type: 'job', job }
 * posts       { type: 'started' }        the modules are loaded and the run starts now
 *             { type: 'done', result, late? }   result: the Decompiled object, or the assembly text; late: the
 *                                        decompiler answered after its own deadline
 *             { type: 'error', message } the module threw (or could not be loaded); the message only, never a stack
 */
import { parentPort, workerData } from 'node:worker_threads';

type Job =
  | { mode: 'decompile'; module: string; code: string; names: { functions: Record<string, string>; events: Record<string, string> }; budgetMs: number; maxSteps?: number }
  | { mode: 'disasm'; module: string; code: string; format: 'evm' | 'listing'; budgetMs: number };

const port = parentPort!;

/** An error's message for the runner: one line, no stack, no local paths. */
const message = (e: unknown): string =>
  String((e as Error)?.message ?? e)
    .split('\n')[0]
    .replace(/(?:file:\/\/)?\/[^\s'")]+/g, '<path>')
    .slice(0, 300);

const local = (m: unknown): m is string => typeof m === 'string' && m.startsWith('file:');

async function runJob(job: Job): Promise<void> {
  try {
    if (!local(job?.module)) throw new Error('the module to run must be a local file');
    const mod = (await import(job.module)) as Record<string, unknown>;
    const budget = Number.isFinite(job.budgetMs) && job.budgetMs > 0 ? job.budgetMs : 5000;
    if (job.mode === 'decompile') {
      const fn = mod.decompile;
      if (typeof fn !== 'function') throw new Error('the decompiler module has no decompile()');
      port.postMessage({ type: 'started' });
      const deadline = Date.now() + budget;
      const result = await fn(job.code, { names: job.names, deadline, ...(job.maxSteps ? { maxSteps: job.maxSteps } : {}) });
      // late: the answer came after the decompiler's own deadline (so an incomplete one was cut short by it)
      port.postMessage({ type: 'done', result, late: Date.now() >= deadline });
    } else {
      const fn = job.format === 'listing' ? mod.listing : mod.evmAsm;
      if (typeof fn !== 'function') throw new Error(`the disassembler module has no ${job.format === 'listing' ? 'listing' : 'evmAsm'}()`);
      port.postMessage({ type: 'started' });
      port.postMessage({ type: 'done', result: await (job.format === 'listing' ? fn(job.code, { deadline: Date.now() + budget }) : fn(job.code)) });
    }
  } catch (e) {
    port.postMessage({ type: 'error', message: message(e) });
  }
}

const data = workerData as Job | { mode: 'spare'; modules: unknown[] };
if (data?.mode === 'spare') {
  // load what a job will need now; a module that does not load fails the job later, with its message
  for (const m of Array.isArray(data.modules) ? data.modules : []) {
    if (!local(m)) continue;
    try {
      await import(m);
    } catch {
      /* the job reports it */
    }
  }
  port.postMessage({ type: 'ready' });
  const job = await new Promise<Job>((resolve) => port.once('message', (m: { type?: string; job?: Job }) => resolve(m?.job as Job)));
  await runJob(job);
} else await runJob(data);
