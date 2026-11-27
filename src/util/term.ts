/**
 * Text for a terminal. Contract names, source file paths, evidence, symbols and contacts are attacker-controlled: raw
 * escape sequences in them could erase or forge rows of a ranked list on the operator's screen (ESC[2K, CR), add
 * hyperlinks (OSC 8), or reorder what follows (bidi overrides). Everything the core CLI prints from data goes
 * through these.
 *
 *   termLine(s)  one line: every C0/C1 control (newlines and tabs too), DEL, zero-width and bidi control
 *                characters, and line/paragraph separators become a space
 *   termText(s)  the same, keeping \n and \t (multi-line text, CSV)
 *   termJson(v)  JSON.stringify, with the characters JSON leaves raw (DEL, C1, zero-width, bidi, U+2028/9)
 *                escaped as \uXXXX: lossless, and safe to print
 */
const UNSAFE_LINE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const UNSAFE_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const JSON_RAW = /[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

export const termLine = (s: unknown): string => String(s ?? '').replace(UNSAFE_LINE, ' ');
export const termText = (s: unknown): string => String(s ?? '').replace(UNSAFE_TEXT, ' ');
export const termJson = (v: unknown, indent: number | undefined = 2): string =>
  (JSON.stringify(v, null, indent) ?? 'null').replace(JSON_RAW, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
