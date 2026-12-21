#!/usr/bin/env node
// Rollout dispatcher: finds stale ghcr.io/rhanka/base/<image>[:tag]@sha256:<digest> references in one
// tenant repository checkout and either prints (--dry-run) or applies (--apply) the digest bumps.
//
// Run by a tenant repository (reusable workflows .github/workflows/dispatch.yml for dry-run and
// .github/workflows/dispatch-apply.yml for apply) on its own checkout, with
// its own GITHUB_TOKEN: the base repository never lists or names tenant repositories.
//
//   node scripts/dispatch.mjs --root <tenant checkout> --rollout <rollout.json path or URL> --dry-run [--out <plan.json>]
//   node scripts/dispatch.mjs --root <tenant checkout> --rollout <rollout.json path or URL> --apply [--out <plan.json>]
//
// In --apply mode, matching references are rewritten in place (tags kept, everything else untouched) and
// a machine-readable JSON plan is written to --out (or stdout if --out is omitted) so the workflow can
// open or update ONE pull request per repository per rollout.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const usage = 'usage: dispatch.mjs --root <dir> --rollout <file|url> (--dry-run | --apply) [--out <file>]';
function opt(k, d) {
  const i = args.indexOf(k);
  if (i === -1) return d;
  const v = args[i + 1];
  if (!v || v.startsWith('--')) { console.error(`dispatch.mjs: missing value for ${k}\n${usage}`); process.exit(2); }
  return v;
}
const root = path.resolve(opt('--root', '.'));
const source = opt('--rollout');
const outPath = opt('--out');
const dryRun = args.includes('--dry-run');
const apply = args.includes('--apply');
if (!source) { console.error(usage); process.exit(2); }
if (dryRun === apply) {
  console.error(`dispatch.mjs: pass exactly one of --dry-run or --apply.\n${usage}`);
  process.exit(2);
}

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
function writePlan(plan) {
  const json = `${JSON.stringify(plan, null, 2)}\n`;
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, json, 'utf8');
  } else if (apply) {
    process.stdout.write(json);
  }
}

const rollout = /^https?:\/\//.test(source)
  ? JSON.parse(execFileSync('curl', ['-sSfL', '--retry', '3', source], { encoding: 'utf8' }))
  : JSON.parse(fs.readFileSync(source, 'utf8'));
const registry = rollout.registry;
const current = rollout.current && typeof rollout.current === 'object' ? rollout.current : {};
const last = rollout.rollouts.at(-1);
if (!last) {
  writePlan({ changed: false, rollout: null, unknown: [] });
  if (dryRun || outPath) console.log('dispatch: no rollout recorded yet');
  process.exit(0);
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'vendor', '.work']);
function files(dir) {
  try {
    const tracked = execFileSync('git', ['-C', dir, 'ls-files', '-z'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 })
      .split('\0').filter(Boolean).map((f) => path.join(dir, f));
    if (!tracked.length) throw new Error('no tracked files');
    return tracked;
  } catch {
    const outList = [];
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(d, e.name)); } else if (e.isFile()) outList.push(path.join(d, e.name));
      }
    })(dir);
    return outList;
  }
}

const esc = registry.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const REF = new RegExp(`(?<![A-Za-z0-9._-])${esc}/([a-z0-9][a-z0-9-]*)(:[A-Za-z0-9._-]+)?@sha256:([a-f0-9]{64})`, 'g');
const edits = [];
const unknown = [];
const rewrites = [];
for (const f of files(root)) {
  let st;
  try { st = fs.lstatSync(f); } catch { continue; }
  if (!st.isFile() || st.size > 2e6) continue;
  const text = fs.readFileSync(f, 'utf8');
  if (!text.includes(registry) || text.includes('\0')) continue;
  const rel = path.relative(root, f);
  const lines = text.split('\n');
  let fileChanged = false;
  lines.forEach((line, i) => {
    for (const m of line.matchAll(REF)) {
      const [, image, tag, digest] = m;
      const cur = Object.hasOwn(current, image) ? current[image] : undefined;
      if (!cur) {
        unknown.push({ file: rel, line: i + 1, image, tag: tag || '', digest: `sha256:${digest}` });
        continue;
      }
      if (!DIGEST_RE.test(cur.digest)) {
        console.error(`dispatch.mjs: invalid digest for image "${image}" in rollout.current: ${cur.digest}`);
        process.exit(2);
      }
      if (`sha256:${digest}` === cur.digest) continue;
      fileChanged = true;
      edits.push({ file: rel, line: i + 1, image, tag: tag || '', from: `sha256:${digest}`, to: cur.digest });
    }
  });
  if (fileChanged && apply) rewrites.push({ path: f, text });
}

if (unknown.length) {
  const names = [...new Set(unknown.map((u) => u.image))];
  console.error(`dispatch: WARNING ${unknown.length} reference(s) to unknown base image(s) not in rollout.current: ${names.join(', ')}`);
  for (const u of unknown) {
    console.error(`  ${u.file}:${u.line} ${registry}/${u.image}${u.tag}@${u.digest} (absent from rollout.current)`);
  }
}

const touched = [...new Set(edits.map((e) => e.image))];
if (!edits.length) {
  writePlan({ changed: false, rollout: last.id, unknown });
  if (dryRun) {
    console.log(`dispatch (dry-run): ${path.basename(root)} already on rollout ${last.id} for every referenced base image; no PR.`);
  } else if (outPath) {
    console.log(`dispatch (apply): ${path.basename(root)} already on rollout ${last.id} for every referenced base image; no changes.`);
  }
  process.exit(0);
}

const changedFiles = [...new Set(edits.map((e) => e.file))];
const branch = `base-images/rollout-${last.id}`;
const title = `chore(base): roll out base images ${last.id} (${touched.join(', ')})`;
const labels = ['base-images', ...(last.lane === 'security' ? ['security'] : [])];
const lane = last.lane === 'security' ? `security (deadline ${last.deadline})` : 'routine';
const body = [
  `Base image rollout ${last.id} (${last.reason || 'n/a'}), lane: ${lane}.`,
  '',
  '| image | from | to |',
  '|---|---|---|',
  ...touched.map((i) => `| ${registry}/${i} | ${edits.find((e) => e.image === i).from.slice(0, 19)} | ${current[i].digest.slice(0, 19)} |`),
  '',
  last.ids?.length ? `Fixed advisories (Wolfi secfixes): ${last.ids.join(', ')}` : 'No advisory in this rollout (monthly floor, new image or configuration change).',
  '',
  'Verify before merge:',
  ...touched.map((i) => `- \`cosign verify ${registry}/${i}@${current[i].digest} --certificate-identity https://github.com/rhanka/base-images/.github/workflows/build.yml@refs/heads/main --certificate-oidc-issuer https://token.actions.githubusercontent.com\``),
  '',
  'Merge rule: auto-merge on green CI deploys preprod only; production waits for the owner GO of this rollout.',
].join('\n');

const plan = {
  changed: true,
  rollout: last.id,
  lane: last.lane,
  deadline: last.deadline ?? null,
  branch,
  title,
  labels,
  body,
  files: changedFiles,
  images: touched.map((image) => ({
    image,
    ref: `${registry}/${image}`,
    from: edits.find((e) => e.image === image).from,
    to: current[image].digest,
  })),
  edits,
  ids: last.ids || [],
  unknown,
};

if (apply) {
  for (const r of rewrites) {
    const updated = r.text.replace(REF, (full, image, tag, digest) => {
      const cur = Object.hasOwn(current, image) ? current[image] : undefined;
      if (!cur || `sha256:${digest}` === cur.digest) return full;
      return `${registry}/${image}${tag || ''}@${cur.digest}`;
    });
    fs.writeFileSync(r.path, updated, 'utf8');
  }
  writePlan(plan);
  if (outPath) {
    console.log(`dispatch (apply): updated ${edits.length} reference(s) across ${changedFiles.length} file(s) in ${path.basename(root)} (plan: ${outPath})`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const unknownNote = unknown.length ? `\n\n> Warning: unknown image(s) not in rollout.current: ${[...new Set(unknown.map((u) => u.image))].join(', ')}` : '';
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Dispatcher apply: ${edits.length} reference(s) updated\n\n**${title}**\n\n${body}\n\nEdits:\n${edits.map((e) => `- \`${e.file}:${e.line}\` ${e.image}`).join('\n')}${unknownNote}\n`);
  }
  process.exit(0);
}

writePlan(plan);
console.log(`dispatch (dry-run): WOULD OPEN 1 pull request in ${path.basename(root)}`);
console.log(`  branch: ${branch}`);
console.log(`  title:  ${title}`);
console.log(`  labels: ${labels.join(', ')}`);
console.log(`  edits (${edits.length}):`);
for (const e of edits) console.log(`    ${e.file}:${e.line} ${e.image}${e.tag} ${e.from.slice(0, 19)}… -> ${e.to.slice(0, 19)}…`);
console.log('  body:');
console.log(body.split('\n').map((l) => `    ${l}`).join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) {
  const unknownNote = unknown.length ? `\n\n> Warning: unknown image(s) not in rollout.current: ${[...new Set(unknown.map((u) => u.image))].join(', ')}` : '';
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Dispatcher dry-run: would open 1 PR\n\n**chore(base): roll out base images ${last.id}**\n\n${body}\n\nEdits:\n${edits.map((e) => `- \`${e.file}:${e.line}\` ${e.image}`).join('\n')}${unknownNote}\n`);
}
