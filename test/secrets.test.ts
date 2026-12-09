import assert from 'node:assert/strict';
import { test } from 'vitest';
import { keychainLookup, resolvePiKey, resolveRef, SecretError } from '../src/secrets.ts';

test('env: and cmd: references', () => {
  assert.deepEqual(resolveRef('env:K', { K: 'v' }), { value: 'v', source: 'env K' });
  assert.throws(() => resolveRef('env:K', {}), /K is not set/);
  assert.deepEqual(resolveRef('cmd:printf secret', {}), { value: 'secret', source: 'command' });
  assert.throws(() => resolveRef('cmd:exit 3', {}), (e: Error) => e instanceof SecretError && /command for a key failed/.test(e.message));
});

test('unknown references are refused with the forms that work', () => {
  assert.throws(() => resolveRef('sk-literal', {}), /use keychain:<name>, env:<NAME> or cmd:<command>/);
  assert.throws(() => resolveRef('vault:x', {}), /Unknown secret reference "vault:x"/);
});

test('the Keychain can be turned off', () => {
  const off = { APPLEBOX_KEYCHAIN: 'off' };
  assert.equal(keychainLookup('openai', off), null);
  assert.throws(() => resolveRef('keychain:openai', off), /Keychain is off/);
  assert.equal(keychainLookup('openai', { PIBOX_KEYCHAIN: 'off' }), null);
});

test("pi's own key syntax: $NAME, ${NAME}, !command, literal", () => {
  assert.deepEqual(resolvePiKey('$K', 'm', { K: 'v' }), { value: 'v', source: 'm → env K' });
  assert.deepEqual(resolvePiKey('${K}', 'm', { K: 'v' }), { value: 'v', source: 'm → env K' });
  assert.equal(resolvePiKey('$K', 'm', {}), null);
  assert.deepEqual(resolvePiKey('!printf x', 'm', {}), { value: 'x', source: 'm (command)' });
  assert.deepEqual(resolvePiKey('sk-1', 'm', {}), { value: 'sk-1', source: 'm' });
  assert.equal(resolvePiKey('', 'm', {}), null);
});
