// Content gate tests for scripts/gates.mjs (synthetic apko tarballs; no apko/docker required).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { ROOT } from '../scripts/lib.mjs';

function buildImageTar(dir, { files = {}, symlinks = {}, apkDb = '' }) {
  const rootfs = path.join(dir, 'rootfs');
  const oci = path.join(dir, 'oci');
  fs.mkdirSync(rootfs, { recursive: true });
  fs.mkdirSync(oci, { recursive: true });

  const allFiles = {
    'etc/os-release': { content: 'ID=wolfi\n' },
    'usr/lib/apk/db/installed': { content: apkDb },
    ...files,
  };
  for (const [rel, spec] of Object.entries(allFiles)) {
    const dest = path.join(rootfs, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, spec.content);
    if (spec.mode) fs.chmodSync(dest, spec.mode);
  }
  for (const [rel, target] of Object.entries(symlinks)) {
    const dest = path.join(rootfs, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(target, dest);
  }

  execFileSync('tar', ['-czf', path.join(oci, 'layer.tar.gz'), '-C', rootfs, '.']);
  fs.writeFileSync(
    path.join(oci, 'config.json'),
    JSON.stringify({ architecture: 'amd64', config: { User: '65532:65532' } }),
  );
  fs.writeFileSync(
    path.join(oci, 'manifest.json'),
    JSON.stringify([{ Config: 'config.json', Layers: ['layer.tar.gz'] }]),
  );

  const tarPath = path.join(dir, 'image.tar');
  execFileSync('tar', ['-cf', tarPath, '-C', oci, 'manifest.json', 'config.json', 'layer.tar.gz']);
  return tarPath;
}

function runGates(name, tarPath, dir, extraArgs = []) {
  const reportPath = path.join(dir, `report-${name}.json`);
  const res = spawnSync(
    'node',
    [path.join(ROOT, 'scripts/gates.mjs'), name, tarPath, '--report', reportPath, ...extraArgs],
    { encoding: 'utf8' },
  );
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, report };
}

const MATCHID_APK_DB = [
  'P:python-3.11',
  'V:3.11.18-r2',
  'D:python-3.11-base=3.11.18-r2',
  '',
  'P:python-3.11-base',
  'V:3.11.18-r2',
  'D:so:libpython3.11.so.1.0 py3-pip-wheel py3-setuptools-wheel',
  '',
  'P:python-matchid-deps',
  'V:1.0.0-r3',
  'D:python-3.11',
  '',
].join('\n');

const MATCHID_FILES = {
  'usr/bin/python3.11': { content: 'ELF', mode: 0o755 },
  'usr/lib/libpython3.11.so.1.0': { content: 'ELF', mode: 0o755 },
  'usr/lib/python3.11/os.py': { content: '#!/usr/bin/python3.11\n', mode: 0o755 },
  'opt/matchid-venv/bin/flask': { content: '#!/opt/matchid-venv/bin/python3.11\n', mode: 0o755 },
  'opt/matchid-venv/lib/python3.11/site-packages/flask/__init__.py': { content: '', mode: 0o644 },
  'opt/matchid-venv/lib/python3.11/site-packages/flask/__pycache__/__init__.cpython-311.pyc': { content: '', mode: 0o644 },
};

const MATCHID_SYMLINKS = {
  'usr/bin/python3': 'python3.11',
  'usr/bin/python': 'python3',
  'opt/matchid-venv/bin/python3.11': '/usr/bin/python3.11',
};

test('gates: python-matchid passes the python gate with its narrow runtime payload', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gates-matchid-ok-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tarPath = buildImageTar(dir, { files: MATCHID_FILES, symlinks: MATCHID_SYMLINKS, apkDb: MATCHID_APK_DB });

  const { status, stdout, report } = runGates('python-matchid', tarPath, dir);
  assert.equal(status, 0, stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.failures, []);
  assert.equal(report.info.amd64.inertPy, 3);
});

test('gates: other images (including python-matchid-* lookalikes) still fail the python gate', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gates-matchid-deny-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tarPath = buildImageTar(dir, { files: MATCHID_FILES, symlinks: MATCHID_SYMLINKS, apkDb: MATCHID_APK_DB });

  for (const otherName of ['other-runtime', 'python-matchid-copy']) {
    const { status, report } = runGates(otherName, tarPath, dir, ['--kind', 'runtime', '--budget', '100']);
    assert.equal(status, 1, `${otherName} must fail the python gate`);
    assert.equal(report.ok, false);
    const pyFailures = report.failures.filter((f) => f.gate === 'python').map((f) => f.detail);
    assert.ok(pyFailures.includes('interpreter usr/bin/python3.11'), `${otherName}: missing interpreter failure`);
    assert.ok(pyFailures.includes('library usr/lib/libpython3.11.so.1.0'), `${otherName}: missing libpython failure`);
    assert.ok(
      pyFailures.includes('file opt/matchid-venv/lib/python3.11/site-packages/flask/__init__.py'),
      `${otherName}: missing site-packages .py failure`,
    );
    assert.ok(
      report.failures.some((f) => f.gate === 'apk-deps'),
      `${otherName}: missing apk-deps failure`,
    );
  }
});

test('gates: python-matchid keeps non-python gates active and rejects unapproved python paths/deps', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gates-matchid-narrow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const extraDb = `${MATCHID_APK_DB}\nP:other-pkg\nV:1.0-r0\nD:python-3.11\n\n`;
  const tarPath = buildImageTar(dir, {
    files: {
      ...MATCHID_FILES,
      'bin/sh': { content: 'ELF', mode: 0o755 },
      'usr/bin/apk': { content: 'ELF', mode: 0o755 },
      'usr/bin/python3.12': { content: 'ELF', mode: 0o755 },
      'app/extra.py': { content: '', mode: 0o644 },
      'usr/local/bin/helper': { content: '#!/usr/bin/python3.11\n', mode: 0o755 },
    },
    symlinks: MATCHID_SYMLINKS,
    apkDb: extraDb,
  });

  const { status, report } = runGates('python-matchid', tarPath, dir);
  assert.equal(status, 1);
  assert.equal(report.ok, false);
  const byGate = (g) => report.failures.filter((f) => f.gate === g).map((f) => f.detail);
  assert.ok(byGate('shell').includes('bin/sh'));
  assert.ok(byGate('pkgmgr').includes('usr/bin/apk'));
  assert.ok(byGate('python').includes('interpreter usr/bin/python3.12'));
  assert.ok(byGate('python').includes('file app/extra.py'));
  assert.ok(byGate('python').some((d) => d.startsWith('shebang usr/local/bin/helper:')));
  assert.ok(byGate('apk-deps').includes('other-pkg depends on python-3.11'));
});

const PYDOC = { 'usr/bin/pydoc3.11': { content: '#!/usr/bin/python3.11\nimport pydoc\n', mode: 0o755 } };
const shebangFailures = (report) => report.failures.filter((f) => f.detail.startsWith('shebang ')).map((f) => f.detail);

test('gates: python-matchid allows the pydoc3.11 entry point of python-3.11-base', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gates-matchid-pydoc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tarPath = buildImageTar(dir, {
    files: { ...MATCHID_FILES, ...PYDOC },
    symlinks: { ...MATCHID_SYMLINKS, 'usr/bin/pydoc3': 'pydoc3.11' },
    apkDb: MATCHID_APK_DB,
  });

  const { status, stdout, report } = runGates('python-matchid', tarPath, dir);
  assert.equal(status, 0, stdout);
  assert.deepEqual(report.failures, []);
});

test('gates: the pydoc3.11 entry point stays blocked in every other image', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gates-pydoc-deny-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tarPath = buildImageTar(dir, { files: PYDOC });

  for (const otherName of ['other-runtime', 'python-matchid-copy']) {
    const { status, report } = runGates(otherName, tarPath, dir, ['--kind', 'runtime', '--budget', '100']);
    assert.equal(status, 1, `${otherName} must fail the python gate`);
    assert.deepEqual(report.failures.map((f) => [f.gate, f.detail]), [['python', 'shebang usr/bin/pydoc3.11: #!/usr/bin/python3.11']]);
  }
});

test('gates: python-matchid still blocks any other python script, and pydoc3.11 with another interpreter', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gates-matchid-evil-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = PYDOC['usr/bin/pydoc3.11'];
  const evil = buildImageTar(path.join(dir, 'evil'), {
    files: { ...MATCHID_FILES, ...PYDOC, 'usr/bin/evil-tool': script, 'usr/bin/pydoc3.11-evil': script, 'usr/local/bin/pydoc3.11': script },
    symlinks: MATCHID_SYMLINKS,
    apkDb: MATCHID_APK_DB,
  });
  const evilRun = runGates('python-matchid', evil, dir);
  assert.equal(evilRun.status, 1);
  assert.equal(evilRun.report.failures.length, 3);
  assert.deepEqual(shebangFailures(evilRun.report).sort(), [
    'shebang usr/bin/evil-tool: #!/usr/bin/python3.11',
    'shebang usr/bin/pydoc3.11-evil: #!/usr/bin/python3.11',
    'shebang usr/local/bin/pydoc3.11: #!/usr/bin/python3.11',
  ]);

  const swapped = buildImageTar(path.join(dir, 'swapped'), {
    files: { ...MATCHID_FILES, 'usr/bin/pydoc3.11': { content: '#!/tmp/python3.11\n', mode: 0o755 } },
    symlinks: MATCHID_SYMLINKS,
    apkDb: MATCHID_APK_DB,
  });
  const swappedRun = runGates('python-matchid', swapped, dir);
  assert.equal(swappedRun.status, 1);
  assert.deepEqual(shebangFailures(swappedRun.report), ['shebang usr/bin/pydoc3.11: #!/tmp/python3.11']);
});
