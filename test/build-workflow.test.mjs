// The collect job of build.yml must end in failure when an image job failed, was skipped, or left no ok
// result. The repository has no YAML dependency: the job is read as text, and its check step is executed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../scripts/lib.mjs';

const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/build.yml'), 'utf8');
const collect = (workflow.match(/^ {2}collect:\n((?: {4}.*\n|\n)+)/m) || [])[1] || '';
const steps = collect.split(/^ {6}- /m).slice(1);
const check = steps.find((s) => s.startsWith('name: Fail unless every image job succeeded')) || '';
const script = (check.split(/^ {8}run: \|\n/m)[1] || '').replace(/^ {10}/gm, '');

test('build.yml: collect needs the image job, always runs, and ends with the failing check', () => {
  assert.match(collect, /^ {4}needs: \[matrix, image\]$/m);
  assert.match(collect, /^ {4}if: always\(\)$/m);
  assert.doesNotMatch(collect, /continue-on-error/);
  assert.equal(steps.at(-1), check, 'the check is the last step, after the results output');
  assert.match(check, /^ {8}if: always\(\)$/m);
  assert.match(check, /MATRIX_RESULT: \$\{\{ needs\.matrix\.result \}\}/);
  assert.match(check, /IMAGE_RESULT: \$\{\{ needs\.image\.result \}\}/);
  assert.match(check, /EXPECTED: \$\{\{ needs\.matrix\.outputs\.images \}\}/);
  assert.match(script, /exit "\$bad"/);
});

test('build.yml: the collect check exits 0 only when every job and result is ok', (t) => {
  const ok = { a: '{"image":"a","ok":true}', b: '{"image":"b","ok":true}' };
  const cases = [
    ['all ok', 0, {}],
    ['image failed', 1, { image: 'failure' }],
    ['image skipped', 1, { image: 'skipped' }],
    ['image cancelled', 1, { image: 'cancelled' }],
    ['matrix failed', 1, { matrix: 'failure', image: 'skipped', expected: '', results: {} }],
    ['empty matrix', 1, { expected: '[]', results: {} }],
    ['unreadable matrix', 1, { expected: '[' }],
    ['no result at all', 1, { results: {} }],
    ['one result missing', 1, { results: { a: ok.a } }],
    ['empty result file', 1, { results: { ...ok, b: '' } }],
    ['invalid result file', 1, { results: { ...ok, b: '{' } }],
    ['ok=false', 1, { results: { ...ok, b: '{"image":"b","ok":false}' } }],
    ['ok absent', 1, { results: { ...ok, b: '{"image":"b"}' } }],
    ['ok is a string', 1, { results: { ...ok, b: '{"image":"b","ok":"true"}' } }],
  ];
  for (const [label, status, { matrix = 'success', image = 'success', expected = '["a","b"]', results = ok }] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collect-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'results'));
    for (const [n, body] of Object.entries(results)) fs.writeFileSync(path.join(dir, 'results', `${n}.json`), body);
    const r = spawnSync('bash', ['-e', '-c', script], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, MATRIX_RESULT: matrix, IMAGE_RESULT: image, EXPECTED: expected },
    });
    assert.equal(r.status, status, `${label}: ${r.stdout}${r.stderr}`);
    if (status) assert.match(r.stdout, /::error::/, label);
  }
});
