import { execFileSync, spawnSync } from 'node:child_process';

export const KEYCHAIN_SERVICE = 'applebox';
/** Where pibox stored keys: still read, so a Mac that used pibox keeps working. */
export const LEGACY_KEYCHAIN_SERVICE = 'pibox';

/** A key and where it came from (the source is shown by print/doctor; the key never is). */
export interface Secret {
  value: string;
  source: string;
}

export class SecretError extends Error {}

/** `APPLEBOX_KEYCHAIN=off` (or `PIBOX_KEYCHAIN=off`) keeps applebox out of the Keychain (tests, CI). */
const keychainOff = (env: NodeJS.ProcessEnv) => env.APPLEBOX_KEYCHAIN === 'off' || env.PIBOX_KEYCHAIN === 'off';

function keychain(service: string, account: string): string | null {
  const r = spawnSync('security', ['find-generic-password', '-s', service, '-a', account, '-w'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.replace(/\n$/, '') : null;
}

function command(cmd: string): string {
  try {
    return execFileSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    throw new SecretError(`The command for a key failed: ${cmd}: ${((err as { stderr?: string }).stderr || (err as Error).message).trim()}`);
  }
}

/** An applebox.yaml secret reference: keychain:<account>, keychain:<service>/<account>, env:<NAME>, cmd:<shell>. */
export function resolveRef(ref: string, env: NodeJS.ProcessEnv = process.env): Secret {
  const i = ref.indexOf(':');
  const kind = i < 0 ? '' : ref.slice(0, i);
  const arg = ref.slice(i + 1);
  if (kind === 'keychain') {
    const slash = arg.indexOf('/');
    const [service, account] = slash < 0 ? [KEYCHAIN_SERVICE, arg] : [arg.slice(0, slash), arg.slice(slash + 1)];
    if (keychainOff(env)) throw new SecretError(`The Keychain is off (APPLEBOX_KEYCHAIN=off): cannot read ${ref}`);
    const value = keychain(service, account);
    if (value) return { value, source: `keychain ${service}/${account}` };
    const legacy = slash < 0 ? keychain(LEGACY_KEYCHAIN_SERVICE, account) : null;
    if (legacy) return { value: legacy, source: `keychain ${LEGACY_KEYCHAIN_SERVICE}/${account}` };
    throw new SecretError(`No Keychain item "${service}" / "${account}" (store it: applebox secret set ${slash < 0 ? account : ref})`);
  }
  if (kind === 'env') {
    const value = env[arg];
    if (!value) throw new SecretError(`The environment variable ${arg} is not set`);
    return { value, source: `env ${arg}` };
  }
  if (kind === 'cmd') return { value: command(arg), source: `command` };
  throw new SecretError(`Unknown secret reference "${ref}": use keychain:<name>, env:<NAME> or cmd:<command>`);
}

/** pi's own apiKey syntax (models.json, auth.json): "$NAME", "!command" or a literal key. Resolved on the host. */
export function resolvePiKey(value: string, where: string, env: NodeJS.ProcessEnv = process.env): Secret | null {
  if (value.startsWith('!')) return { value: command(value.slice(1)), source: `${where} (command)` };
  if (value.startsWith('$')) {
    const name = value.slice(1).replace(/^\{(.*)\}$/, '$1');
    return env[name] ? { value: env[name]!, source: `${where} → env ${name}` } : null;
  }
  return value ? { value, source: where } : null;
}

export function keychainLookup(account: string, env: NodeJS.ProcessEnv = process.env): Secret | null {
  if (keychainOff(env)) return null;
  for (const service of [KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE]) {
    const value = keychain(service, account);
    if (value) return { value, source: `keychain ${service}/${account}` };
  }
  return null;
}

/** Stores a key with hidden input (security prompts for it, so it never touches argv or shell history). */
export function storeSecret(account: string): boolean {
  const r = spawnSync('security', ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], { stdio: 'inherit' });
  return r.status === 0;
}

/** Deletes the key from both services (applebox and pibox's old one); true when one was there. */
export function deleteSecret(account: string): boolean {
  let any = false;
  for (const service of [KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE]) {
    if (spawnSync('security', ['delete-generic-password', '-s', service, '-a', account], { stdio: 'ignore' }).status === 0) any = true;
  }
  return any;
}
