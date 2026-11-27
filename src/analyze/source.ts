import crypto from 'node:crypto';

/** Turn Etherscan's `SourceCode` field (four different shapes) into a list of files. */
export type Language = 'solidity' | 'vyper' | 'unknown';
export type SourceFile = { path: string; content: string };
export type ParsedSource = { language: Language; files: SourceFile[]; settings: any | null };

export function languageOf(compiler: string, hint?: string): Language {
  const c = (compiler || '').toLowerCase();
  if (c.startsWith('vyper') || (hint ?? '').toLowerCase() === 'vyper') return 'vyper';
  if (/^v?\d+\.\d+\.\d+/.test(c) || (hint ?? '').toLowerCase() === 'solidity') return 'solidity';
  return 'unknown';
}

export function compilerVersion(compiler: string): string | null {
  const m = (compiler || '').match(/(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

export function splitSource(sourceCode: string, contractName: string, compiler: string): ParsedSource {
  let language = languageOf(compiler);
  const trimmed = sourceCode.trim();
  const fallbackPath = `${contractName || 'Contract'}.${language === 'vyper' ? 'vy' : 'sol'}`;

  const fromJson = (j: any): ParsedSource | null => {
    if (!j || typeof j !== 'object') return null;
    if (j.sources && typeof j.sources === 'object') {
      if (typeof j.language === 'string') language = languageOf(compiler, j.language);
      const files = Object.entries(j.sources).map(([path, v]: [string, any]) => ({ path, content: String(v?.content ?? '') }));
      return { language, files, settings: j.settings ?? null };
    }
    const entries = Object.entries(j);
    if (entries.length && entries.every(([, v]) => v && typeof v === 'object' && 'content' in (v as object))) {
      return { language, files: entries.map(([path, v]: [string, any]) => ({ path, content: String(v.content ?? '') })), settings: null };
    }
    return null;
  };

  if (trimmed.startsWith('{{') && trimmed.endsWith('}}')) {
    try {
      const parsed = fromJson(JSON.parse(trimmed.slice(1, -1)));
      if (parsed) return parsed;
    } catch {
      /* fall through */
    }
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = fromJson(JSON.parse(trimmed));
      if (parsed) return parsed;
    } catch {
      /* plain source that happens to start with "{" */
    }
  }
  return { language, files: [{ path: fallbackPath, content: sourceCode }], settings: null };
}

/** Blank out comments and string literals while keeping offsets and newlines, so regexes see only code. */
export function stripSolidity(src: string, keepStrings = false): string {
  const out: string[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') {
        out.push(' ');
        i++;
      }
    } else if (c === '/' && d === '*') {
      out.push('  ');
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out.push(src[i] === '\n' ? '\n' : ' ');
        i++;
      }
      if (i < n) {
        out.push('  ');
        i += 2;
      }
    } else if (c === '"' || c === "'") {
      const q = c;
      out.push(q);
      i++;
      while (i < n && src[i] !== q && src[i] !== '\n') {
        if (src[i] === '\\' && i + 1 < n) {
          out.push(keepStrings ? src[i] + src[i + 1] : '  ');
          i += 2;
          continue;
        }
        out.push(keepStrings ? src[i] : ' ');
        i++;
      }
      if (i < n) {
        out.push(src[i]);
        i++;
      }
    } else {
      out.push(c);
      i++;
    }
  }
  return out.join('');
}

/** Vyper: drop `#` comments and docstrings. */
export function stripVyper(src: string): string {
  return src.replace(/("""|''')[\s\S]*?\1/g, (m) => m.replace(/[^\n]/g, ' ')).replace(/#[^\n]*/g, (m) => ' '.repeat(m.length));
}

/* ------------------------------------------------------------------ source fingerprint (matching across services) */

/**
 * The header Etherscan (and its sister explorers) put on web-form verifications, e.g.
 * "/**\n *Submitted for verification at Etherscan.io on 2021-01-01\n*\/": not part of the source anyone compiled.
 */
const EXPLORER_HEADER = /^\s*\/\*+[ \t]*\n?[ \t]*\*?[ \t]*Submitted for verification at [^\n]*?\n?\s*\*+\//i;

/**
 * One file's text as the source fingerprint sees it: LF line endings (Etherscan serves web-form verifications with
 * CRLF, Sourcify the same files with LF), no explorer header, no trailing whitespace on any line, trimmed.
 */
export function normalizeSourceText(content: string): string {
  return content
    .replace(/\r\n?/g, '\n')
    .replace(EXPLORER_HEADER, '')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/** sha256 of a file's normalized text (normalizeSourceText): one part of a source fingerprint. */
export const normalizedTextHash = (content: string): string => sha(normalizeSourceText(content));

/**
 * The source fingerprint (contracts.source_fingerprint) from each file's path and normalizedTextHash: a single-file
 * source by its text alone (Etherscan stores a plain-text verification as "<Name>.sol", Sourcify under the path it
 * was verified with, for the same file), a multi-file one by every path and text. Null for no files.
 */
export function fingerprintOf(files: { path: string; textHash: string }[]): string | null {
  if (!files.length) return null;
  if (files.length === 1) return sha(`single:${files[0].textHash}`);
  return sha(
    files
      .map((f) => `${f.path}:${f.textHash}`)
      .sort()
      .join('\n'),
  );
}

/**
 * A fingerprint of verified source that is the same for the same files whichever service served them: line endings,
 * trailing whitespace, the explorer's verification header and a single file's name do not count. sources_hash stays
 * byte-exact (exports call equal values "identical source"); query-by-example and the drawer also match on this.
 */
export function sourceFingerprint(files: SourceFile[]): string | null {
  return fingerprintOf(files.map((f) => ({ path: f.path, textHash: normalizedTextHash(f.content) })));
}
