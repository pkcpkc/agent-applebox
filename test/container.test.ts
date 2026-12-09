import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import * as container from '../src/container.ts';
import { cleanEnv, fakeContainer, tmp, withEnv } from './helpers.ts';

const onPath = (dir: string) => ({ PATH: `${dir}:${process.env.PATH}` });

test('ensureBoxNetwork makes a host-only network from the pool, labelled, then reuses it', async () => {
  const fake = fakeContainer();
  await withEnv(onPath(fake.dir), async () => {
    const net = await container.ensureBoxNetwork('abc123');
    assert.deepEqual(net, { name: 'applebox-abc123', gateway: '10.213.1.1', subnet: '10.213.1.0/24', hostOnly: true, nat: false, labels: { 'applebox.box': 'abc123' } });
    await container.ensureBoxNetwork('abc123');
    const other = await container.ensureBoxNetwork('def456');
    assert.equal(other.subnet, '10.213.2.0/24');
    assert.equal((await container.listNetworks()).length, 2);
    await container.deleteNetwork('applebox-abc123');
    assert.equal(await container.inspectNetwork('applebox-abc123'), null);
  });
  const creates = fake.calls().filter((c) => c.startsWith('network create'));
  assert.deepEqual(creates, [
    'network create --internal --subnet 10.213.1.0/24 --label applebox.box=abc123 applebox-abc123',
    'network create --internal --subnet 10.213.2.0/24 --label applebox.box=def456 applebox-def456',
  ]);
});

test('freeSubnet skips used ones; the pool moves with APPLEBOX_SUBNET_POOL', () => {
  assert.equal(container.freeSubnet([], '10.213'), '10.213.1.0/24');
  assert.equal(container.freeSubnet(['10.213.1.0/24', '10.213.3.0/24'], '10.213'), '10.213.2.0/24');
  assert.throws(() => container.freeSubnet(Array.from({ length: 254 }, (_, i) => `10.213.${i + 1}.0/24`), '10.213'), /No free/);
  assert.equal(container.subnetPool({ APPLEBOX_SUBNET_POOL: '10.99' }), '10.99');
  assert.throws(() => container.subnetPool({ APPLEBOX_SUBNET_POOL: '10' }), /two octets/);
});

test('a box network that is not host-only is refused; pre-0.12 JSON (config) is read too', async () => {
  const fake = fakeContainer();
  fake.net('applebox-abc123', { mode: 'nat' });
  fake.net('applebox-old', { legacy: true, subnet: '10.213.9.0/24' });
  await withEnv(onPath(fake.dir), async () => {
    await assert.rejects(container.ensureBoxNetwork('abc123'), /not host-only/);
    const old = await container.inspectNetwork('applebox-old');
    assert.deepEqual([old?.hostOnly, old?.gateway], [true, '10.213.9.1']);
  });
});

test('version, imageExists, containerAddress, stop', async () => {
  const fake = fakeContainer();
  fake.set('image-applebox/x:1');
  await withEnv(onPath(fake.dir), async () => {
    assert.match(await container.version(), /0\.11\.0/);
    assert.equal(await container.imageExists('applebox/x:1'), true);
    assert.equal(await container.imageExists('applebox/x:2'), false);
    assert.equal(await container.containerAddress('box'), '192.168.99.8');
    fake.set('legacy-inspect');
    assert.equal(await container.containerAddress('box'), '192.168.99.7');
    await container.stop('box');
    await container.build('applebox/x:3', '/tmp/Dockerfile', '/tmp', true);
  });
  assert.ok(fake.calls().includes('build -t applebox/x:3 -f /tmp/Dockerfile --no-cache /tmp'));
});

test('a stopped service and a missing CLI give errors that say what to do', async () => {
  const fake = fakeContainer();
  fake.set('down');
  await withEnv(onPath(fake.dir), async () => {
    await assert.rejects(container.inspectNetwork('applebox-x'), /container system start/);
    await assert.rejects(container.imageExists('x'), /container system start/);
  });
  await withEnv({ PATH: tmp() }, () => assert.rejects(container.version(), /not installed/));
});

test('runArgs: read-only root, binds by --mount, env by name or value, tty only when asked', () => {
  const cfg = loadConfig(tmp(), undefined, cleanEnv());
  const spec: container.RunSpec = {
    name: 'applebox-x',
    image: 'applebox/base:1',
    network: 'applebox-r1',
    tty: false,
    binds: [
      { host: '/a', at: '/applebox/agent', mode: 'rw' },
      { host: '/p q', at: '/p q', mode: 'ro' },
    ],
    cwd: '/p q',
    env: { A: '1' },
    envFromParent: ['APPLEBOX_TOKEN'],
    command: ['pi', '-p', 'hi'],
  };
  const args = container.runArgs(cfg, spec);
  assert.deepEqual(args.slice(0, 6), ['run', '--rm', '-i', '--name', 'applebox-x', '--network']);
  for (const s of ['--read-only', '--tmpfs', 'type=bind,source=/a,target=/applebox/agent', 'type=bind,source=/p q,target=/p q,readonly', 'A=1', 'APPLEBOX_TOKEN']) assert.ok(args.includes(s), s);
  assert.deepEqual(args.slice(-4), ['applebox/base:1', 'pi', '-p', 'hi']);
  assert.ok(!args.includes('-t'));
  assert.ok(container.runArgs(cfg, { ...spec, tty: true }).includes('-t'));
  assert.equal(args[args.indexOf('-w') + 1], '/p q');
  assert.equal(path.basename(container.IN.agent), 'agent');
});

test('egress: open uses a shared NAT network, made without --internal; a host-only one is refused for it', async () => {
  const fake = fakeContainer();
  await withEnv(onPath(fake.dir), async () => {
    const net = await container.ensureOpenNetwork();
    assert.deepEqual([net.nat, net.hostOnly], [true, false]);
  });
  assert.ok(fake.calls().includes(`network create ${container.OPEN_NETWORK}`));
  const hostOnly = fakeContainer();
  hostOnly.net(container.OPEN_NETWORK);
  await withEnv(onPath(hostOnly.dir), () => assert.rejects(container.ensureOpenNetwork(), /not a NAT network/));
});

test('listContainers and removeContainer', async () => {
  const fake = fakeContainer();
  fake.set('containers', 'applebox-abc123-x\nbuildkit\n');
  await withEnv(onPath(fake.dir), async () => {
    assert.deepEqual(await container.listContainers(), ['applebox-abc123-x', 'buildkit']);
    await container.removeContainer('applebox-abc123-x');
  });
  assert.ok(fake.calls().includes('delete --force applebox-abc123-x'));
});
