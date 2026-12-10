// server.properties: parse and edit while keeping comments, order and unknown keys, and keep
// secrets (rcon.password) out of anything sent to the browser.
import { SECRET_PROPS } from './spec.js';

export const HIDDEN = '<hidden>';

export function parseProperties(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const t = line.trimStart();
    if (!t || t.startsWith('#') || t.startsWith('!')) continue;
    const m = /^([^=:\s]+)\s*[=:]\s?(.*)$/.exec(t);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

// Applies changes (key -> value, null = remove) to the file text, in place where the key exists,
// appended otherwise.
export function updateProperties(text: string, changes: Record<string, string | null>): string {
  const left = new Map(Object.entries(changes));
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const out: string[] = [];
  for (const line of lines) {
    const m = /^\s*([^#!=:\s][^=:\s]*)\s*[=:]/.exec(line);
    if (m && left.has(m[1])) {
      const v = left.get(m[1]);
      left.delete(m[1]);
      if (v !== null && v !== undefined) out.push(`${m[1]}=${v}`);
      continue;
    }
    out.push(line);
  }
  for (const [k, v] of left) if (v !== null && v !== undefined) out.push(`${k}=${v}`);
  return out.join('\n') + '\n';
}

export function redactProperties(props: Record<string, string>): Record<string, string> {
  const r = { ...props };
  for (const k of SECRET_PROPS) if (k in r) r[k] = HIDDEN;
  return r;
}

// For the raw file view: hide secret values line by line.
export function redactPropertiesText(text: string): string {
  return text.replace(/^(\s*)(rcon\.password)(\s*[=:]\s?)(.*)$/gm, (_m, a, k, sep) => `${a}${k}${sep}${HIDDEN}`);
}

// On save of the raw file: put the real secret values back (the browser only ever had <hidden>).
export function restoreSecrets(newText: string, currentText: string): string {
  const cur = parseProperties(currentText);
  const next = parseProperties(newText);
  const fix: Record<string, string | null> = {};
  for (const k of SECRET_PROPS) {
    if (k in cur) fix[k] = cur[k];
    else if (k in next) fix[k] = null;
  }
  return Object.keys(fix).length ? updateProperties(newText, fix) : newText;
}

// Files that hold the RCON password in plain text; never shown or edited from the UI.
export function isSecretFile(path: string): boolean {
  const base = path.split('/').pop() ?? '';
  return /^\.rcon-cli\./.test(base) || base === '.env' || /secret/i.test(base);
}
