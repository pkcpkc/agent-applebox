import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'vitest';
import { anchorRules, firewallStatus, installSteps, PF_CONF_LINES, uninstallSteps } from '../src/firewall.ts';
import { tmp, write } from './helpers.ts';

const spec = { pool: '10.213', proxyPort: 47100, gatePort: 2222 };

test('the anchor: box networks reach only the gateways on the proxy and gate ports; the rest is dropped', () => {
  const rules = anchorRules(spec);
  assert.match(rules, /^table <applebox_boxes> const \{ 10\.213\.0\.0\/16 \}$/m);
  assert.match(rules, /^pass in quick proto tcp from <applebox_boxes> to <applebox_gateways> port \{ 47100, 2222 \} flags S\/SA keep state$/m);
  assert.match(rules, /^block drop in quick from <applebox_boxes> to any$/m);
  assert.ok(rules.indexOf('pass in quick') < rules.indexOf('block drop'));
  const gateways = rules.match(/10\.213\.\d+\.1\b/g)!;
  assert.equal(gateways.length, 254);
  assert.ok(gateways.includes('10.213.1.1') && gateways.includes('10.213.254.1'));
  assert.ok(!/10\.213\.\d+\.2\b/.test(rules), 'no box address is a destination');
});

test('install appends to pf.conf only what is missing; uninstall takes it out again', () => {
  const fresh = installSteps(spec, 'scrub-anchor "com.apple/*"\nanchor "com.apple/*"\n');
  assert.deepEqual(fresh.map((s) => s.argv.slice(0, 3)), [
    ['sudo', 'tee', '/etc/pf.anchors/applebox'],
    ['sudo', 'chmod', '0644'],
    ['sudo', 'tee', '-a'],
    ['sudo', 'pfctl', '-f'],
    ['sudo', 'pfctl', '-E'],
  ]);
  assert.equal(fresh[0]!.stdin, anchorRules(spec));
  assert.ok(PF_CONF_LINES.every((l) => fresh[2]!.stdin!.includes(l)));
  const again = installSteps(spec, `anchor "com.apple/*"\n${PF_CONF_LINES.join('\n')}\n`);
  assert.ok(!again.some((s) => s.argv.includes('-a')));
  const un = uninstallSteps(`anchor "com.apple/*"\n# applebox\n${PF_CONF_LINES.join('\n')}\n`);
  assert.equal(un[0]!.stdin, 'anchor "com.apple/*"\n');
});

test('status: missing, outdated or current, and whether pf.conf names it', () => {
  const dir = tmp();
  const files = { anchor: path.join(dir, 'anchor'), pfConf: path.join(dir, 'pf.conf') };
  assert.deepEqual(firewallStatus(spec, files), { anchorFile: 'missing', inPfConf: false });
  write(files.anchor, 'old rules\n');
  write(files.pfConf, PF_CONF_LINES.join('\n') + '\n');
  assert.deepEqual(firewallStatus(spec, files), { anchorFile: 'outdated', inPfConf: true });
  write(files.anchor, anchorRules(spec));
  assert.equal(firewallStatus(spec, files).anchorFile, 'current');
});
