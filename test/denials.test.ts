import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test, vi } from 'vitest';
import { DenialReporter, egressLogPath, readDenials } from '../src/denials.ts';
import type { EgressEvent } from '../src/proxy.ts';
import { tmp } from './helpers.ts';

const event = (action: EgressEvent['action'], host: string, port = 443, time = new Date().toISOString()): EgressEvent => ({ time, action, method: 'CONNECT', host, port });

test('every event is logged; denials are summed up once per destination', () => {
  const dir = tmp();
  const r = new DenialReporter(dir, 'off');
  r.record(event('allow', 'pypi.org'));
  r.record(event('deny', 'example.com'));
  r.record(event('deny', 'example.com'));
  r.record(event('deny', 'db.local', 5432));
  assert.equal(fs.readFileSync(egressLogPath(dir), 'utf8').trim().split('\n').length, 4);
  const text = r.summary();
  assert.match(text, /blocked 2 destinations/);
  assert.match(text, /example\.com {2}\(2×\)/);
  assert.match(text, /applebox allow example\.com db\.local:5432/);
  assert.equal(new DenialReporter(tmp(), 'off').summary(), '');
});

test('the summary leaves out what is allowed by now', () => {
  const r = new DenialReporter(tmp(), 'off');
  r.record(event('deny', 'example.com'));
  r.record(event('deny', 'pypi.org'));
  assert.doesNotMatch(r.summary((e) => e === 'example.com'), /example\.com/);
  assert.equal(r.summary(() => true), '');
});

test('in stderr mode each destination is reported once, as it happens', () => {
  const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const r = new DenialReporter(tmp(), 'stderr');
    r.record(event('deny', 'example.com'));
    r.record(event('deny', 'example.com'));
    r.record(event('allow', 'pypi.org'));
    const lines = write.mock.calls.map((c) => String(c[0]));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /Blocked example\.com:443\. Allow it: applebox allow example\.com/);
  } finally {
    write.mockRestore();
  }
});

test('readDenials: newest first, counted, since a time, broken lines skipped', () => {
  const dir = tmp();
  const r = new DenialReporter(dir, 'off');
  r.record(event('deny', 'old.example', 443, '2026-01-01T00:00:00.000Z'));
  r.record(event('deny', 'new.example', 443, '2026-06-01T00:00:00.000Z'));
  r.record(event('deny', 'new.example', 443, '2026-06-02T00:00:00.000Z'));
  fs.appendFileSync(egressLogPath(dir), 'not json\n');
  assert.deepEqual(readDenials(dir), [
    { entry: 'new.example', count: 2, last: '2026-06-02T00:00:00.000Z' },
    { entry: 'old.example', count: 1, last: '2026-01-01T00:00:00.000Z' },
  ]);
  assert.deepEqual(readDenials(dir, Date.parse('2026-03-01')).map((d) => d.entry), ['new.example']);
  assert.deepEqual(readDenials(tmp()), []);
});
