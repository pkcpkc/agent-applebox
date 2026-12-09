import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { agentImage, baseStage, composeDockerfile, contextFingerprint, copySources, DockerfileError, ENTRY_SCRIPT, planImage, type AgentImage } from '../src/image.ts';

const PI: AgentImage = { name: 'pi', version: '1.6.0', install: 'RUN npm install -g @earendil-works/pi-coding-agent@1.6.0' };
import { cleanEnv, tmp, write } from './helpers.ts';

test('the base stage: node, the agent, ssh for the gate, the entry script, a non-root user', () => {
  const base = baseStage(PI);
  assert.match(base, /^FROM docker\.io\/library\/node:24-bookworm-slim AS applebox$/m);
  assert.match(base, /pi-coding-agent@1\.6\.0/);
  assert.match(base, /openssh-client/);
  assert.match(base, /^CMD \["pi"\]$/m);
  assert.ok(base.includes(Buffer.from(ENTRY_SCRIPT).toString('base64')));
  assert.match(base, /^USER node$/m);
  assert.match(ENTRY_SCRIPT, /APPLEBOX_PROXY_ADDR[\s\S]*exec "\$@"/);
});

test('a user Dockerfile goes on top of the base stage (APPLEBOX_BASE, or pibox\'s PIBOX_BASE)', () => {
  const out = composeDockerfile(PI, 'ARG APPLEBOX_BASE\nFROM ${APPLEBOX_BASE}\nRUN apt-get install -y jq\n');
  assert.match(out, /^FROM applebox$/m);
  assert.doesNotMatch(out, /ARG APPLEBOX_BASE/);
  assert.ok(out.indexOf('AS applebox') < out.indexOf('FROM applebox\n'));
  assert.ok(composeDockerfile(PI, 'FROM python:3.12 AS py\nRUN x\nFROM $APPLEBOX_BASE\nCOPY --from=py /x /x\n').includes('FROM applebox\nCOPY'));
  const old = composeDockerfile(PI, 'ARG PIBOX_BASE\nFROM ${PIBOX_BASE}\nRUN x\n');
  assert.match(old, /^FROM applebox$/m);
  assert.doesNotMatch(old, /ARG PIBOX_BASE/);
  assert.equal(composeDockerfile(PI, null), baseStage(PI));
});

test('the Claude Code image: its npm package with scripts on, managed settings that pin the custom endpoint', () => {
  const dir = tmp();
  write(path.join(dir, 'applebox.yaml'), 'agent: claude\nclaude_version: 2.1.300\n');
  const img = agentImage(loadConfig(dir, undefined, cleanEnv()));
  assert.deepEqual([img.name, img.version], ['claude', '2.1.300']);
  assert.match(img.install, /@anthropic-ai\/claude-code@2\.1\.300/);
  assert.doesNotMatch(img.install, /--ignore-scripts/);
  const managed = JSON.parse(Buffer.from(/echo (\S+) \| base64 -d > \/etc\/claude-code\/managed-settings\.json/.exec(img.install)![1]!, 'base64').toString());
  assert.deepEqual(managed.allowedProviders, ['customEndpoint']);
  assert.equal(managed.env.DISABLE_TELEMETRY, '1');
  assert.match(planImage(loadConfig(dir, undefined, cleanEnv())).tag, /^applebox\/base:claude-2\.1\.300-[0-9a-f]{12}$/);
});

test('a Dockerfile whose last stage is not on the base, or with no FROM, is refused', () => {
  assert.throws(() => composeDockerfile(PI, 'FROM ubuntu\n'), DockerfileError);
  assert.throws(() => composeDockerfile(PI, 'RUN x\n'), /no FROM/);
});

test('copySources: what COPY/ADD take from the context', () => {
  assert.deepEqual(copySources('FROM x\nRUN echo\n'), []);
  assert.deepEqual(copySources('FROM x\nCOPY --chown=node tools/ /opt/tools/\nCOPY --from=py /a /b\nADD ["a b.txt", "/x"]\nCOPY a.sh \\\n  b.sh /bin/\n'), ['tools/', 'a b.txt', 'a.sh', 'b.sh']);
  assert.equal(copySources('FROM x\nCOPY . /app\n'), null);
  assert.equal(copySources('FROM x\nCOPY *.sh /bin/\n'), null);
  assert.equal(copySources('FROM x\nADD https://x/y.tgz /y\n'), null);
});

test('contextFingerprint: changes with the files it covers only', () => {
  const dir = tmp();
  write(path.join(dir, 'tools', 'a.sh'), 'a');
  write(path.join(dir, 'other.txt'), 'o');
  const f1 = contextFingerprint(dir, ['tools/']);
  write(path.join(dir, 'other.txt'), 'changed');
  assert.equal(contextFingerprint(dir, ['tools/']), f1);
  write(path.join(dir, 'tools', 'b.sh'), 'b');
  assert.notEqual(contextFingerprint(dir, ['tools/']), f1);
  assert.notEqual(contextFingerprint(dir, ['missing']), contextFingerprint(dir, []));
});

test('planImage: a base tag without a Dockerfile, a project tag that moves only with its inputs', () => {
  const env = cleanEnv();
  const plain = planImage(loadConfig(tmp(), undefined, env));
  assert.match(plain.tag, /^applebox\/base:pi-1\.6\.0-[0-9a-f]{12}$/);
  assert.match(plain.dockerfile, /pi-coding-agent@1\.6\.0/);

  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'tools'));
  write(path.join(dir, 'Dockerfile'), 'ARG APPLEBOX_BASE\nFROM ${APPLEBOX_BASE}\nCOPY tools/ /opt/tools/\n');
  write(path.join(dir, 'applebox.yaml'), 'name: shop\ndockerfile: ./Dockerfile\n');
  const tag = () => planImage(loadConfig(dir, undefined, env)).tag;
  const t1 = tag();
  assert.match(t1, /^applebox\/shop:[0-9a-f]{12}$/);
  assert.equal(planImage(loadConfig(dir, undefined, env)).context, dir);
  write(path.join(dir, 'applebox.yaml'), 'name: shop\ndockerfile: ./Dockerfile\negress: { allow: [x.com] }\n');
  write(path.join(dir, 'notes.txt'), 'unrelated');
  assert.equal(tag(), t1);
  write(path.join(dir, 'tools', 'new.sh'), 'echo');
  assert.notEqual(tag(), t1);
});
