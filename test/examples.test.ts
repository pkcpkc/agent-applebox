import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { agentImage, composeDockerfile, planImage } from '../src/image.ts';
import { cleanEnv } from './helpers.ts';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'examples');
const examples = fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory());

test('there are examples', () => assert.ok(examples.length >= 5));

for (const name of examples) {
  test(`example ${name}: a README, a config that loads, its own Dockerfile on the base image`, () => {
    const dir = path.join(root, name);
    assert.ok(fs.existsSync(path.join(dir, 'README.md')), 'README.md');
    const cfg = loadConfig(dir, undefined, cleanEnv({ APP_TOKEN: 'x' }));
    assert.equal(cfg.dockerfile, path.join(dir, 'Dockerfile'));
    assert.doesNotThrow(() => composeDockerfile(agentImage(cfg), fs.readFileSync(cfg.dockerfile!, 'utf8')));
    assert.match(planImage(cfg).tag, new RegExp(`^applebox/${cfg.name}:[0-9a-f]{12}$`));
  });
}
