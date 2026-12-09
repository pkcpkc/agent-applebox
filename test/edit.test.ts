import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { addAllowEntries, removeAllowEntries } from '../src/edit.ts';
import { cleanEnv, tmp, write } from './helpers.ts';

test('allow and disallow keep the file and its comments', () => {
  const dir = tmp();
  const f = path.join(dir, 'applebox.yaml');
  write(f, '# keep me\nname: x\negress:\n  allow:\n    - pypi.org # pip\n');
  assert.deepEqual(addAllowEntries(f, ['registry.npmjs.org', 'pypi.org', 'REGISTRY.npmjs.org']), ['registry.npmjs.org']);
  assert.match(fs.readFileSync(f, 'utf8'), /# keep me[\s\S]*pypi\.org # pip[\s\S]*registry\.npmjs\.org/);
  assert.deepEqual(addAllowEntries(f, ['pypi.org']), []);
  assert.deepEqual(removeAllowEntries(f, ['pypi.org', 'not-there.com']), ['pypi.org']);
  assert.deepEqual(loadConfig(dir, undefined, cleanEnv()).allow, ['registry.npmjs.org']);
});

test('allow makes the file, or fills an empty egress:', () => {
  const dir = tmp();
  const f = path.join(dir, 'applebox.yaml');
  assert.deepEqual(addAllowEntries(f, ['a.com']), ['a.com']);
  assert.deepEqual(loadConfig(dir, undefined, cleanEnv()).allow, ['a.com']);
  write(f, '# mine\negress:\nports:\n');
  assert.deepEqual(addAllowEntries(f, ['example.com']), ['example.com']);
  assert.deepEqual(loadConfig(dir, undefined, cleanEnv()).allow, ['example.com']);
  assert.match(fs.readFileSync(f, 'utf8'), /^# mine/);
});

test('bad entries and broken files are refused; disallow without a file does nothing', () => {
  const dir = tmp();
  const f = path.join(dir, 'applebox.yaml');
  assert.throws(() => addAllowEntries(f, ['https://x.com']), /Not an allowlist entry: https:\/\/x\.com/);
  write(f, 'egress: [broken\n');
  assert.throws(() => addAllowEntries(f, ['a.com']), /applebox\.yaml/);
  assert.deepEqual(removeAllowEntries(path.join(tmp(), 'applebox.yaml'), ['a.com']), []);
});

test('allow refuses to turn egress: open into an allowlist by accident', () => {
  const dir = tmp();
  const f = path.join(dir, 'applebox.yaml');
  write(f, 'egress: open\n');
  assert.throws(() => addAllowEntries(f, ['a.com']), /egress: open/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'egress: open\n');
});
