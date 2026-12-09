import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Git config keys that make git on the Mac run a program, load other config, or reach out on its own. A box that can
 * write the repository's .git could set them, and the next `git` the user (or a host tool) runs would execute them.
 * Lowercase, as `git config --list` prints them; `*` stands for a subsection.
 */
export const DANGEROUS_KEYS: readonly RegExp[] = [
  /^core\.(hookspath|fsmonitor|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand|worktree)$/,
  /^(sequence\.editor|diff\.external|diff\.tool|merge\.tool|gpg\.program|gpg\.[^.]+\.program|credential\.helper|credential\..+\.helper)$/,
  /^(filter|diff|merge|difftool|mergetool)\..+\.(clean|smudge|process|textconv|command|driver|cmd|path)$/,
  /^(include\.path|includeif\..+\.path)$/,
  /^alias\./,
  /^remote\..+\.(uploadpack|receivepack|proxy|vcs)$/,
  /^(uploadpack\.packobjectshook|http\.proxy|https\.proxy|http\..+\.proxy|protocol\.allow|protocol\..+\.allow|url\..+\.(insteadof|pushinsteadof))$/,
  /^(pager\.|instaweb\.|sendemail\.)|^(web\.browser|browser\..+\.(cmd|path)|man\..+\.(cmd|path))$/,
  /^(submodule\.recurse|submodule\..+\.update|push\.recursesubmodules|fetch\.recursesubmodules|status\.submodulesummary)$/,
];

export const isDangerous = (key: string): boolean => DANGEROUS_KEYS.some((re) => re.test(key.toLowerCase()));

export interface ConfigEntry {
  key: string;
  value: string;
}

/** A config file's entries, read without following includes or running anything. */
export function readEntries(file: string): ConfigEntry[] {
  if (!fs.existsSync(file)) return [];
  const r = spawnSync('git', ['config', '--file', file, '--no-includes', '--null', '--list'], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  if (r.status !== 0) return [];
  return r.stdout
    .split('\0')
    .filter(Boolean)
    .map((item) => {
      const nl = item.indexOf('\n');
      return nl < 0 ? { key: item.toLowerCase(), value: '' } : { key: item.slice(0, nl).toLowerCase(), value: item.slice(nl + 1) };
    });
}

/** The config files of a repository a box can write: the main .git/config and, for a worktree, its config.worktree. */
export function configFiles(workdir: string): string[] {
  const rev = (arg: string): string | null => {
    try {
      return execFileSync('git', ['-C', workdir, 'rev-parse', '--path-format=absolute', arg], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
    } catch {
      return null;
    }
  };
  const common = rev('--git-common-dir');
  if (!common) return [];
  const own = rev('--git-dir');
  const files = [path.join(common, 'config')];
  if (own && own !== common) files.push(path.join(own, 'config.worktree'));
  files.push(path.join(common, 'config.worktree'));
  return [...new Set(files)];
}

export interface GuardSnapshot {
  files: { file: string; existed: boolean; dangerous: ConfigEntry[] }[];
}

/** What the dangerous keys are before the box runs. */
export function snapshotGit(workdir: string): GuardSnapshot {
  return {
    files: configFiles(workdir).map((file) => ({ file, existed: fs.existsSync(file), dangerous: readEntries(file).filter((e) => isDangerous(e.key)) })),
  };
}

const sameEntries = (a: ConfigEntry[], b: ConfigEntry[]) => a.length === b.length && a.every((e, i) => e.key === b[i]!.key && e.value === b[i]!.value);

const gitConfig = (file: string, ...args: string[]) =>
  spawnSync('git', ['config', '--file', file, ...args], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });

/**
 * Puts the dangerous keys back as they were in the snapshot (other changes, like a new branch's tracking, stay).
 * Returns the keys it reverted.
 */
export function restoreGit(snap: GuardSnapshot): string[] {
  const reverted: string[] = [];
  for (const { file, existed, dangerous: before } of snap.files) {
    if (!fs.existsSync(file)) continue;
    const now = readEntries(file).filter((e) => isDangerous(e.key));
    const keys = new Set([...before, ...now].map((e) => e.key));
    for (const key of keys) {
      const was = before.filter((e) => e.key === key);
      const is = now.filter((e) => e.key === key);
      if (sameEntries(was, is)) continue;
      gitConfig(file, '--unset-all', key);
      for (const e of was) gitConfig(file, '--add', key, e.value);
      reverted.push(key);
    }
    // A config.worktree the box made from nothing: only dangerous keys matter, and they are gone now
    if (!existed && readEntries(file).length === 0) fs.rmSync(file, { force: true });
  }
  return [...new Set(reverted)].sort();
}

/** The dangerous keys a repository has now (for `applebox push` and `doctor`). */
export function dangerousNow(workdir: string): ConfigEntry[] {
  return configFiles(workdir).flatMap((f) => readEntries(f).filter((e) => isDangerous(e.key)));
}
