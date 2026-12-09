import fs from 'node:fs';
import path from 'node:path';

export type Snapshot = Map<string, string>;

/** Size and mtime of each file under `dir` (capped), to tell afterwards what a run wrote. */
export function snapshot(dir: string, limit = 5000): Snapshot {
  const out: Snapshot = new Map();
  const walk = (d: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.size >= limit) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const st = fs.statSync(p);
        out.set(path.relative(dir, p), `${st.size}:${st.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return out;
}

export interface Written {
  file: string;
  bytes: number;
  isNew: boolean;
}

export function written(dir: string, before: Snapshot): Written[] {
  const after = snapshot(dir);
  const out: Written[] = [];
  for (const [file, sig] of after) {
    if (before.get(file) === sig) continue;
    out.push({ file, bytes: Number(sig.split(':')[0]), isNew: !before.has(file) });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} kB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export function writtenSummary(dir: string, files: Written[]): string {
  if (!files.length) return '';
  const rows = files.slice(0, 20).map((f) => `  ${f.isNew ? '+' : '~'} ${f.file}  (${size(f.bytes)})`);
  if (files.length > 20) rows.push(`  … and ${files.length - 20} more`);
  return `applebox: ${files.length} file${files.length > 1 ? 's' : ''} written to ${dir}:\n${rows.join('\n')}\n`;
}
