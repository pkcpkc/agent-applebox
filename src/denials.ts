import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { suggestEntry } from './allowlist.ts';
import type { EgressEvent } from './proxy.ts';

export const egressLogPath = (stateDir: string): string => path.join(stateDir, 'egress.log');

export type LiveMode = 'notify' | 'stderr' | 'off';

/**
 * Makes blocked requests readable: each goes to ~/.applebox/<name>/egress.log, is reported once per host while the run
 * goes on (a macOS notification under pi's full-screen TUI, a stderr line otherwise), and the run ends with a summary.
 */
export class DenialReporter {
  private readonly file: string;
  private readonly live: LiveMode;
  private readonly denied = new Map<string, number>();

  constructor(stateDir: string, live: LiveMode) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.file = egressLogPath(stateDir);
    this.live = live;
  }

  record = (e: EgressEvent): void => {
    fs.appendFileSync(this.file, JSON.stringify(e) + '\n');
    if (e.action !== 'deny') return;
    const entry = suggestEntry(e.host, e.port);
    const n = (this.denied.get(entry) ?? 0) + 1;
    this.denied.set(entry, n);
    if (n > 1) return;
    const message = `Blocked ${e.host}:${e.port}. Allow it: applebox allow ${entry}`;
    if (this.live === 'stderr') process.stderr.write(`\x1b[33mapplebox:\x1b[0m ${message}\n`);
    else if (this.live === 'notify') notify(message);
  };

  /** Nothing when nothing was blocked; destinations allowed since (`isAllowedNow`) are left out. */
  summary(isAllowedNow: (entry: string) => boolean = () => false): string {
    const open = [...this.denied].filter(([entry]) => !isAllowedNow(entry)).sort((a, b) => b[1] - a[1]);
    if (open.length === 0) return '';
    const rows = open.map(([entry, n]) => `  ${entry}${n > 1 ? `  (${n}×)` : ''}`);
    return `applebox: blocked ${open.length} destination${open.length > 1 ? 's' : ''}:\n${rows.join('\n')}\n` +
      `Allow ${open.length > 1 ? 'them' : 'it'} (applies at once, even in a running sandbox):\n  applebox allow ${open.map(([e]) => e).join(' ')}\n`;
  }
}

function notify(message: string): void {
  const child = spawn('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "applebox"', '-e', 'end run', message], { stdio: 'ignore', detached: true });
  child.on('error', () => undefined);
  child.unref();
}

/** Denials in the log, newest first, one row per destination. */
export function readDenials(stateDir: string, sinceMs = 0): { entry: string; count: number; last: string }[] {
  let text = '';
  try {
    text = fs.readFileSync(egressLogPath(stateDir), 'utf8');
  } catch {
    return [];
  }
  const rows = new Map<string, { entry: string; count: number; last: string }>();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let e: EgressEvent;
    try {
      e = JSON.parse(line) as EgressEvent;
    } catch {
      continue;
    }
    if (e.action !== 'deny' || Date.parse(e.time) < sinceMs) continue;
    const entry = suggestEntry(e.host, e.port);
    const row = rows.get(entry) ?? { entry, count: 0, last: e.time };
    row.count++;
    if (e.time > row.last) row.last = e.time;
    rows.set(entry, row);
  }
  return [...rows.values()].sort((a, b) => b.last.localeCompare(a.last));
}
