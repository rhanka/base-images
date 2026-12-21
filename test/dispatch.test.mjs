// node --test test/*.test.mjs  (Node.js built-in test runner, no dependencies)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { ROOT } from '../scripts/lib.mjs';

const DISPATCH = path.join(ROOT, 'scripts/dispatch.mjs');
const d = (c) => `sha256:${c.repeat(64)}`;

function makeTmp(t, prefix = 'dispatch-p3-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFiles(base, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function makeRollout(current, overrides = {}) {
  return {
    registry: 'ghcr.io/rhanka/base',
    current,
    rollouts: [
      {
        id: '2026-12-20',
        date: '2026-12-20',
        reason: 'fix-available',
        lane: 'security',
        deadline: '2026-12-23T00:00:00.000Z',
        ids: ['CVE-2026-9999', 'GHSA-abcd-efgh-ijkl'],
        ...overrides,
      },
    ],
  };
}

function runDispatch(args, env = {}) {
  return spawnSync('node', [DISPATCH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_STEP_SUMMARY: '', ...env },
  });
}

test('dispatcher --apply rewrites Dockerfile, k8s, compose and workflow refs, keeping tags and unrelated digests', (t) => {
  const dir = makeTmp(t);
  const tenant = path.join(dir, 'tenant');
  const rolloutPath = path.join(dir, 'rollout.json');
  const planPath = path.join(dir, 'plan.json');

  const rollout = makeRollout({
    'node-dev': { digest: d('b') },
    node: { digest: d('a') },
    toolbox: { digest: d('3') },
    web: { digest: d('4') },
    cc: { digest: d('5') },
    e2e: { digest: d('6') },
  });
  fs.writeFileSync(rolloutPath, JSON.stringify(rollout));

  const unrelatedAlpine = `docker.io/library/alpine:3.20@${d('f')}`;
  const unrelatedGhcr = `ghcr.io/other-org/app:1@${d('e')}`;
  const unrelatedPg = `postgres:18@${d('d')}`;

  writeFiles(tenant, {
    'api/Dockerfile': [
      `FROM ghcr.io/rhanka/base/node-dev:26@${d('1')} AS build`,
      `FROM ghcr.io/rhanka/base/node:26@${d('2')}`,
      `FROM ghcr.io/rhanka/base/node@${d('2')}`,
      `FROM ${unrelatedAlpine} AS helper`,
      '',
    ].join('\n'),
    'deploy/app.yaml': [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'spec:',
      '  template:',
      '    spec:',
      '      containers:',
      `        - image: ghcr.io/rhanka/base/toolbox:1@${d('7')}`,
      `        - image: ghcr.io/rhanka/base/web:mainline@${d('4')}`,
      `        - image: "${unrelatedGhcr}"`,
      '',
    ].join('\n'),
    'docker-compose.yml': [
      'services:',
      '  worker:',
      `    image: ghcr.io/rhanka/base/cc:glibc@${d('8')}`,
      '  db:',
      `    image: ${unrelatedPg}`,
      '',
    ].join('\n'),
    '.github/workflows/e2e.yml': [
      'jobs:',
      '  e2e:',
      `    container: "ghcr.io/rhanka/base/e2e:26@${d('9')}"`,
      '',
    ].join('\n'),
    'notes/readme.txt': 'no base images here\n',
  });

  const r = runDispatch(['--root', tenant, '--rollout', rolloutPath, '--apply', '--out', planPath]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');

  const dockerfile = fs.readFileSync(path.join(tenant, 'api/Dockerfile'), 'utf8');
  assert.equal(dockerfile, [
    `FROM ghcr.io/rhanka/base/node-dev:26@${d('b')} AS build`,
    `FROM ghcr.io/rhanka/base/node:26@${d('a')}`,
    `FROM ghcr.io/rhanka/base/node@${d('a')}`,
    `FROM ${unrelatedAlpine} AS helper`,
    '',
  ].join('\n'));

  const k8s = fs.readFileSync(path.join(tenant, 'deploy/app.yaml'), 'utf8');
  assert.match(k8s, new RegExp(`ghcr\\.io/rhanka/base/toolbox:1@${d('3')}`));
  assert.match(k8s, new RegExp(`ghcr\\.io/rhanka/base/web:mainline@${d('4')}`));
  assert.match(k8s, new RegExp(unrelatedGhcr));

  const compose = fs.readFileSync(path.join(tenant, 'docker-compose.yml'), 'utf8');
  assert.match(compose, new RegExp(`ghcr\\.io/rhanka/base/cc:glibc@${d('5')}`));
  assert.match(compose, new RegExp(unrelatedPg));

  const workflow = fs.readFileSync(path.join(tenant, '.github/workflows/e2e.yml'), 'utf8');
  assert.match(workflow, new RegExp(`container: "ghcr\\.io/rhanka/base/e2e:26@${d('6')}"`));

  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  assert.equal(plan.changed, true);
  assert.equal(plan.branch, 'base-images/rollout-2026-12-20');
  assert.match(plan.title, /^chore\(base\): roll out base images 2026-12-20 \(/);
  assert.deepEqual(plan.labels, ['base-images', 'security']);
  assert.deepEqual(plan.ids, ['CVE-2026-9999', 'GHSA-abcd-efgh-ijkl']);
  assert.deepEqual(plan.unknown, []);
  assert.deepEqual(
    plan.files.sort(),
    ['.github/workflows/e2e.yml', 'api/Dockerfile', 'deploy/app.yaml', 'docker-compose.yml'],
  );
  assert.equal(plan.edits.length, 6);
  assert.deepEqual(plan.images.find((i) => i.image === 'node'), {
    image: 'node',
    ref: 'ghcr.io/rhanka/base/node',
    from: d('2'),
    to: d('a'),
  });
  assert.match(plan.body, /CVE-2026-9999, GHSA-abcd-efgh-ijkl/);
  assert.match(plan.body, /cosign verify ghcr\.io\/rhanka\/base\/node@/);

  // Re-running --apply must be a no-op with changed: false.
  const secondPlan = path.join(dir, 'plan-2.json');
  const r2 = runDispatch(['--root', tenant, '--rollout', rolloutPath, '--apply', '--out', secondPlan]);
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(secondPlan, 'utf8')), {
    changed: false,
    rollout: '2026-12-20',
    unknown: [],
  });
});

test('dispatcher --apply preserves CRLF endings and rewrites multiple refs on the same line', (t) => {
  const dir = makeTmp(t);
  const tenant = path.join(dir, 'tenant');
  const rolloutPath = path.join(dir, 'rollout.json');
  const planPath = path.join(dir, 'plan.json');
  fs.writeFileSync(rolloutPath, JSON.stringify(makeRollout({
    node: { digest: d('a') },
    cc: { digest: d('b') },
  })));
  writeFiles(tenant, {
    'images.txt': `ghcr.io/rhanka/base/node:26@${d('1')} ghcr.io/rhanka/base/cc:glibc@${d('2')}\r\n`,
  });

  const r = runDispatch(['--root', tenant, '--rollout', rolloutPath, '--apply', '--out', planPath]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    fs.readFileSync(path.join(tenant, 'images.txt'), 'utf8'),
    `ghcr.io/rhanka/base/node:26@${d('a')} ghcr.io/rhanka/base/cc:glibc@${d('b')}\r\n`,
  );
  assert.equal(JSON.parse(fs.readFileSync(planPath, 'utf8')).edits.length, 2);
});

test('dispatcher reports unknown images loudly in both --apply and --dry-run (including prototype names)', (t) => {
  const dir = makeTmp(t);
  const tenant = path.join(dir, 'tenant');
  const rolloutPath = path.join(dir, 'rollout.json');
  const dryPlan = path.join(dir, 'dry-plan.json');
  const applyPlan = path.join(dir, 'apply-plan.json');

  fs.writeFileSync(rolloutPath, JSON.stringify(makeRollout({ node: { digest: d('a') } })));
  const original = [
    `FROM ghcr.io/rhanka/base/node:26@${d('1')}`,
    `FROM ghcr.io/rhanka/base/unknown-img:9@${d('2')}`,
    `FROM ghcr.io/rhanka/base/constructor:1@${d('3')}`,
    '',
  ].join('\n');
  writeFiles(tenant, { Dockerfile: original });

  // Dry-run warns loudly on stderr, writes unknown to plan JSON, does not modify file.
  const dry = runDispatch(['--root', tenant, '--rollout', rolloutPath, '--dry-run', '--out', dryPlan]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /WOULD OPEN 1 pull request/);
  assert.match(dry.stderr, /WARNING.*unknown-img/);
  assert.match(dry.stderr, /constructor/);
  assert.equal(fs.readFileSync(path.join(tenant, 'Dockerfile'), 'utf8'), original);
  const dryJson = JSON.parse(fs.readFileSync(dryPlan, 'utf8'));
  assert.deepEqual(dryJson.unknown.map((u) => u.image), ['unknown-img', 'constructor']);

  // Apply rewrites only the known image, leaves unknown untouched, warns on stderr and records unknown.
  const app = runDispatch(['--root', tenant, '--rollout', rolloutPath, '--apply', '--out', applyPlan]);
  assert.equal(app.status, 0, app.stderr);
  assert.match(app.stderr, /WARNING.*unknown-img/);
  assert.match(app.stderr, /Dockerfile:2/);
  assert.match(app.stderr, /constructor/);
  assert.equal(fs.readFileSync(path.join(tenant, 'Dockerfile'), 'utf8'), [
    `FROM ghcr.io/rhanka/base/node:26@${d('a')}`,
    `FROM ghcr.io/rhanka/base/unknown-img:9@${d('2')}`,
    `FROM ghcr.io/rhanka/base/constructor:1@${d('3')}`,
    '',
  ].join('\n'));
  const appJson = JSON.parse(fs.readFileSync(applyPlan, 'utf8'));
  assert.equal(appJson.changed, true);
  assert.equal(appJson.edits.length, 1);
  assert.deepEqual(appJson.unknown, [
    { file: 'Dockerfile', line: 2, image: 'unknown-img', tag: ':9', digest: d('2') },
    { file: 'Dockerfile', line: 3, image: 'constructor', tag: ':1', digest: d('3') },
  ]);
});

test('dispatcher --apply with only unknown images exits 0 with changed: false and reports unknown', (t) => {
  const dir = makeTmp(t);
  const tenant = path.join(dir, 'tenant');
  const rolloutPath = path.join(dir, 'rollout.json');
  const planPath = path.join(dir, 'plan.json');
  fs.writeFileSync(rolloutPath, JSON.stringify(makeRollout({ node: { digest: d('a') } })));
  const original = `FROM ghcr.io/rhanka/base/ghost:1@${d('2')}\n`;
  writeFiles(tenant, { Dockerfile: original });

  const r = runDispatch(['--root', tenant, '--rollout', rolloutPath, '--apply', '--out', planPath]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /WARNING.*ghost/);
  assert.equal(fs.readFileSync(path.join(tenant, 'Dockerfile'), 'utf8'), original);
  assert.deepEqual(JSON.parse(fs.readFileSync(planPath, 'utf8')), {
    changed: false,
    rollout: '2026-12-20',
    unknown: [{ file: 'Dockerfile', line: 1, image: 'ghost', tag: ':1', digest: d('2') }],
  });
});

test('dispatcher rejects conflicting flags and malformed target digests without touching files', (t) => {
  const dir = makeTmp(t);
  const tenant = path.join(dir, 'tenant');
  const rolloutPath = path.join(dir, 'rollout.json');
  fs.writeFileSync(rolloutPath, JSON.stringify(makeRollout({ node: { digest: 'sha256:not-a-digest' } })));
  const original = `FROM ghcr.io/rhanka/base/node:26@${d('1')}\n`;
  writeFiles(tenant, { Dockerfile: original });

  const both = runDispatch(['--root', tenant, '--rollout', rolloutPath, '--dry-run', '--apply']);
  assert.equal(both.status, 2);

  const badDigest = runDispatch(['--root', tenant, '--rollout', rolloutPath, '--apply']);
  assert.equal(badDigest.status, 2);
  assert.match(badDigest.stderr, /invalid digest/);
  assert.equal(fs.readFileSync(path.join(tenant, 'Dockerfile'), 'utf8'), original);
});

test('dispatcher --apply scopes edits to git-tracked files when --root is a git repository', (t) => {
  const dir = makeTmp(t);
  const tenant = path.join(dir, 'tenant');
  const rolloutPath = path.join(dir, 'rollout.json');
  const planPath = path.join(dir, 'plan.json');
  fs.writeFileSync(rolloutPath, JSON.stringify(makeRollout({ node: { digest: d('a') } })));
  writeFiles(tenant, {
    'tracked.Dockerfile': `FROM ghcr.io/rhanka/base/node:26@${d('1')}\n`,
    'untracked.Dockerfile': `FROM ghcr.io/rhanka/base/node:26@${d('1')}\n`,
  });
  execFileSync('git', ['-C', tenant, 'init', '-q']);
  execFileSync('git', ['-C', tenant, 'add', 'tracked.Dockerfile']);

  const r = runDispatch(['--root', tenant, '--rollout', rolloutPath, '--apply', '--out', planPath]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(tenant, 'tracked.Dockerfile'), 'utf8'), `FROM ghcr.io/rhanka/base/node:26@${d('a')}\n`);
  assert.equal(fs.readFileSync(path.join(tenant, 'untracked.Dockerfile'), 'utf8'), `FROM ghcr.io/rhanka/base/node:26@${d('1')}\n`);
  assert.deepEqual(JSON.parse(fs.readFileSync(planPath, 'utf8')).files, ['tracked.Dockerfile']);
});

test('dispatcher --apply writes JSON plan to stdout when --out is omitted', (t) => {
  const dir = makeTmp(t);
  const tenant = path.join(dir, 'tenant');
  const rolloutPath = path.join(dir, 'rollout.json');
  fs.writeFileSync(rolloutPath, JSON.stringify(makeRollout({ node: { digest: d('a') } })));
  writeFiles(tenant, { Dockerfile: `FROM ghcr.io/rhanka/base/node:26@${d('a')}\n` });

  const r = runDispatch(['--root', tenant, '--rollout', rolloutPath, '--apply']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).changed, false);
});

test('reusable workflows split read-only dry-run from write-permission apply', () => {
  const dryYml = fs.readFileSync(path.join(ROOT, '.github/workflows/dispatch.yml'), 'utf8');
  const applyYml = fs.readFileSync(path.join(ROOT, '.github/workflows/dispatch-apply.yml'), 'utf8');

  // Dry-run workflow must stay strictly contents: read so P1 callers are never rejected.
  assert.match(dryYml, /\bdry-run:\s*\n/);
  assert.match(dryYml, /contents:\s*read/);
  assert.doesNotMatch(dryYml, /^\s*(contents|pull-requests|actions):\s*write\b/m);
  assert.match(dryYml, /--dry-run\b/);
  assert.doesNotMatch(dryYml, /--apply\b/);

  // Apply workflow carries write permissions, optional ci-workflow, and guards rhanka/base-images.
  assert.match(applyYml, /\bci-workflow:\s*\n/);
  assert.match(applyYml, /^\s*contents:\s*write\b/m);
  assert.match(applyYml, /^\s*pull-requests:\s*write\b/m);
  assert.match(applyYml, /^\s*actions:\s*write\b/m);
  assert.match(applyYml, /github\.repository\s*!=\s*'rhanka\/base-images'/);
  assert.match(applyYml, /--apply\b/);
  assert.match(applyYml, /--force-with-lease=/);
});
