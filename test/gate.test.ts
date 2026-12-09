import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { addAuthorizedKey, authorizedLine, gatePaths, launchdPlist, removeAuthorizedKey, setupGate, shimScript, sshdConfig, writeBoxGate } from '../src/gate.ts';
import { forwardPort } from '../src/proxy.ts';
import { cleanEnv, tmp, write } from './helpers.ts';

const gateCfg = (env: NodeJS.ProcessEnv) => {
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'gate: { simulator: { clone: "iPhone 17" } }\n');
  return loadConfig(dir, undefined, env).gate!;
};

test('sshd_config: loopback, keys only, no TTY, no forwarding, only this user', () => {
  const env = cleanEnv();
  const p = gatePaths(env.APPLEBOX_HOME!, env);
  const text = sshdConfig(gateCfg(env), p, 'alice');
  for (const line of ['Port 2222', 'ListenAddress 127.0.0.1', `AuthorizedKeysFile ${p.authorizedKeys}`, 'AllowUsers alice', 'PasswordAuthentication no', 'PermitTTY no', 'AllowTcpForwarding no', 'PermitUserEnvironment no', 'X11Forwarding no'])
    assert.match(text, new RegExp(`^${line}$`, 'm'), line);
  const plist = launchdPlist(p);
  assert.match(plist, /<string>\/usr\/sbin\/sshd<\/string>/);
  assert.ok(plist.includes(`<string>${p.sshdConfig}</string>`));
});

test('gate setup writes a host key, an empty authorized_keys, sshd_config and the LaunchAgent; a second run keeps the key', () => {
  const env = cleanEnv();
  const s = setupGate(gateCfg(env), env.APPLEBOX_HOME!, env);
  const key = fs.readFileSync(`${s.paths.hostKey}.pub`, 'utf8');
  assert.match(key, /^ssh-ed25519 /);
  assert.equal(fs.readFileSync(s.paths.authorizedKeys, 'utf8'), '');
  assert.ok(s.paths.plist.startsWith(env.HOME!));
  assert.ok(fs.existsSync(s.paths.plist));
  assert.deepEqual(s.load[1], ['launchctl', 'bootstrap', `gui/${os.userInfo().uid}`, s.paths.plist]);
  setupGate(gateCfg(env), env.APPLEBOX_HOME!, env);
  assert.equal(fs.readFileSync(`${s.paths.hostKey}.pub`, 'utf8'), key);
});

test('authorized_keys: one restricted line per box, replaced and removed by id', () => {
  const file = path.join(tmp(), 'authorized_keys');
  const line = authorizedLine('/usr/local/libexec/agent-gate', 'abc123', 'ssh-ed25519 AAAAkey applebox-abc123\n');
  assert.equal(line, 'restrict,command="/usr/local/libexec/agent-gate --box abc123" ssh-ed25519 AAAAkey applebox-abc123');
  addAuthorizedKey(file, line, 'abc123');
  addAuthorizedKey(file, authorizedLine('/g', 'def456', 'ssh-ed25519 BBBB'), 'def456');
  addAuthorizedKey(file, line, 'abc123');
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 2);
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.equal(removeAuthorizedKey(file, 'abc123'), true);
  assert.equal(removeAuthorizedKey(file, 'abc123'), false);
  assert.match(fs.readFileSync(file, 'utf8'), /--box def456/);
  assert.throws(() => authorizedLine('/g', 'ABC; rm', 'ssh-ed25519 K'), /Bad box id/);
  assert.throws(() => authorizedLine('/g" evil', 'abc123', 'ssh-ed25519 K'), /quotes/);
  assert.throws(() => authorizedLine('/g', 'abc123', ''), /public key/);
});

test('a box gate folder: its own key, the host key under the alias, shims for each tool and agent-gate', () => {
  const env = cleanEnv();
  const gate = gateCfg(env);
  const dir = path.join(tmp(), 'gate');
  assert.throws(() => writeBoxGate(dir, 'abc123', gate, env.APPLEBOX_HOME!, env), /not set up/);
  setupGate(gate, env.APPLEBOX_HOME!, env);
  const { publicKey } = writeBoxGate(dir, 'abc123', gate, env.APPLEBOX_HOME!, env);
  assert.match(publicKey, /^ssh-ed25519 \S+ applebox-abc123/);
  assert.match(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8'), /^agent-gate ssh-ed25519 \S+\n$/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'bin')).sort(), ['adb', 'agent-gate', 'gradle-host', 'xcodebuild', 'xcrun']);
  assert.match(fs.readFileSync(path.join(dir, 'bin', 'gradle-host'), 'utf8'), /q gradle; /);
});

test('a shim quotes every argument so the gate gets them back exactly, and talks to the gate only', () => {
  const dir = tmp();
  const bin = path.join(dir, 'bin');
  const gateDir = path.join(dir, 'gate');
  write(path.join(gateDir, 'gate_key'), 'KEY');
  // A fake ssh that saves its arguments
  write(path.join(bin, 'ssh'), `#!/bin/bash\nfor a in "$@"; do printf '%s\\0' "$a"; done > "${dir}/ssh-args"\n`);
  fs.chmodSync(path.join(bin, 'ssh'), 0o755);
  const shim = shimScript('xcodebuild').replaceAll('/applebox/gate', gateDir).replaceAll('/tmp/.applebox-gate', path.join(dir, 'tmpgate'));
  write(path.join(bin, 'xcodebuild'), shim);
  fs.chmodSync(path.join(bin, 'xcodebuild'), 0o755);
  const tricky = ['-scheme', "My App's", 'a"b', '$(touch /tmp/pwned)', '', 'x y', '`id`;ls'];
  execFileSync(path.join(bin, 'xcodebuild'), tricky, { env: { PATH: `${bin}:/usr/bin:/bin`, APPLEBOX_GATE: '10.213.1.1:2222', APPLEBOX_GATE_USER: 'alice' } });
  const args = fs.readFileSync(path.join(dir, 'ssh-args'), 'utf8').split('\0').slice(0, -1);
  assert.ok(args.includes('alice@10.213.1.1'));
  assert.deepEqual(args.slice(args.indexOf('-p'), args.indexOf('-p') + 2), ['-p', '2222']);
  for (const o of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'HostKeyAlias=agent-gate', `UserKnownHostsFile=${gateDir}/known_hosts`]) assert.ok(args.includes(o), o);
  assert.equal(fs.statSync(path.join(dir, 'tmpgate', 'key')).mode & 0o077, 0, 'the key copy is private');
  // What the gate's shell-word parser sees: split the line back with a shell (no command runs: all single-quoted)
  const line = args.at(-1)!;
  const back = execFileSync('/bin/bash', ['-c', `eval "set -- $1"; printf '%s\\0' "$@"`, '_', line], { encoding: 'utf8' }).split('\0').slice(0, -1);
  assert.deepEqual(back, ['xcodebuild', ...tricky]);
  assert.ok(!fs.existsSync('/tmp/pwned'));
});

test('the gate relay serves only the box it belongs to', async () => {
  const sshd = net.createServer((s) => s.end('SSH-2.0-fake\r\n'));
  await new Promise<void>((r) => sshd.listen(0, '127.0.0.1', () => r()));
  const sshdPort = (sshd.address() as net.AddressInfo).port;
  const read = (port: number) =>
    new Promise<string>((resolve) => {
      const c = net.connect(port, '127.0.0.1');
      let data = '';
      c.on('data', (d) => (data += d));
      c.on('close', () => resolve(data));
      c.on('error', () => resolve(data));
    });
  const open = await forwardPort('127.0.0.1', 0, () => '127.0.0.1', sshdPort, (remote) => remote === '127.0.0.1');
  const closed = await forwardPort('127.0.0.1', 0, () => '127.0.0.1', sshdPort, (remote) => remote === '10.213.1.2');
  try {
    assert.match(await read((open.address() as net.AddressInfo).port), /^SSH-2\.0/);
    assert.equal(await read((closed.address() as net.AddressInfo).port), '');
  } finally {
    open.close();
    closed.close();
    sshd.close();
  }
});
