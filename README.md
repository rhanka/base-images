# base-images

Hardened, minimal base images built with [apko](https://github.com/chainguard-dev/apko) from
[Wolfi](https://github.com/wolfi-dev) packages, plus a small [melange](https://github.com/chainguard-dev/melange)
workshop for the few packages Wolfi does not provide the way we need them. Published to the public GHCR under
`ghcr.io/rhanka/base/*`: anonymous pull, no pull secret. Every published digest is signed with cosign
(keyless, GitHub OIDC), carries SPDX SBOM attestations, and has a GitHub (SLSA) provenance attestation.

## Images

| image | tag (moving) | kind | content |
|---|---|---|---|
| `ghcr.io/rhanka/base/node` | `26` | runtime | glibc + the official nodejs.org Node.js 26 binary, CA, tzdata; entrypoint `/usr/bin/node`, workdir `/app` |
| `ghcr.io/rhanka/base/node-poppler` | `26` | runtime | `node` + `poppler-utils` |
| `ghcr.io/rhanka/base/node-poppler-jobs` | `26` | jobs, tenant variant | `node-poppler` + busybox (`sh`, `flock`, `cp`, `chmod`, `mkdir`, `mktemp`, `find`, `grep`, `sed`, `tail`, ...) for Jobs whose command is a shell script |
| `ghcr.io/rhanka/base/web` | `mainline` | runtime | nginx mainline on port 8080, pid and temp files under `/tmp`, logs to stdout/stderr |
| `ghcr.io/rhanka/base/cc` | `glibc` | runtime | glibc, libgcc, libstdc++, libatomic, CA, tzdata (Rust, C, C++ binaries) |
| `ghcr.io/rhanka/base/toolbox` | `1` | jobs | busybox, s5cmd, `postgresql-18-client`, curl, jq, `kubectl` 1.37 (Jobs, init containers, `kubectl debug`) |
| `ghcr.io/rhanka/base/toolbox-bash` | `1` | jobs, tenant variant | busybox, bash 5, libgcc, curl, jq, CA, tzdata (no s5cmd, psql or kubectl) for Jobs that run bash scripts and glibc binaries linked against `libgcc_s` (Rust) |
| `ghcr.io/rhanka/base/node-dev` | `26` | dev | `node` + npm, busybox, bash, git, apk-tools (build stages, CI, dev containers) |
| `ghcr.io/rhanka/base/geo-gdal` | `26` | runtime, tenant variant (geo) | `node` + `gdal-tools-geo` (`ogr2ogr`, `ogrinfo`, `gdalinfo`, `gdal_translate`, `gdalsrsinfo`) + the Wolfi `gdal` library; no shell |
| `ghcr.io/rhanka/base/geo-gdal37` | `26` | runtime, tenant variant (geo) | `node` + `gdal-tools-geo-3.7` (source-built GDAL 3.7.3: `ogr2ogr`, `ogrinfo`, `gdalinfo`, `gdal_translate`, `gdalsrsinfo` + `libgdal` + data); no shell |
| `ghcr.io/rhanka/base/e2e` | `26` | dev | `node-dev` + the shared libraries and fonts Chromium headless needs; the browser comes from your Playwright version |

Common contract: uid/gid 65532, no setuid/setgid file, read-only root filesystem compatible (write under
`/tmp`), `/etc/os-release` and the apk database kept so scanners match the Wolfi feed, `linux/amd64` and
`linux/arm64`. Runtime images contain no shell and no package manager; jobs images (`toolbox`, `node-poppler-jobs`) have busybox only, `toolbox-bash` busybox and bash; dev images
are never long-running services. No image contains a Python interpreter, `libpython` or a `*.py` file
outside a short allowlist of inert files (gdb helpers; npm's `node-gyp/gyp` in dev images only, no longer
shipped since npm moved to tar 8 in the workshop package; see "Native addons").

Consume by digest; the tag is for humans:

```dockerfile
FROM ghcr.io/rhanka/base/node-dev:26@sha256:<digest> AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM ghcr.io/rhanka/base/node:26@sha256:<digest>
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
CMD ["dist/index.js"]
```

The digest that tenants should use for each image is in [`rollout.json`](rollout.json)
(`current.<image>.digest`).

### Jobs vs services

Services (Deployments) run on a runtime image: no shell, so no `sh -c` command, no entrypoint script and no
`exec` probe that calls a shell. Jobs and CronJobs whose command is a shell script run on a jobs image:
`toolbox` (data and cluster tooling) or `node-poppler-jobs` (the `node-poppler` content plus busybox). A Job
whose scripts are `#!/usr/bin/env bash` (arrays, `<<<`, `$EPOCHREALTIME`) runs on `toolbox-bash`. When a
script only chains a few commands, calling `node` directly (`command: ["node", "dist/cli.js", ...]`) keeps the
Job on a runtime image.

### Native addons

No base image has a compiler, `make` or Python, `node-dev` included (its npm ships without the Python half of
node-gyp): a `node-gyp` source build stops at "find Python" by design. Every native dependency needs a prebuilt
binary for Linux glibc and the Node.js 26 ABI (`NODE_MODULE_VERSION` 147), on amd64 and arm64. Known good:
`isolated-vm` 7.0.2. `isolated-vm` 6.x fails (no Node 26 prebuild). A package without such a prebuild is a
tenant decision (another package, or a build stage of the tenant's own).

### Healthcheck pattern

`node` has no shell and no curl. In Kubernetes prefer an `httpGet` probe; for an `exec` probe or a Docker
`HEALTHCHECK`, let `node` do the request:

```dockerfile
HEALTHCHECK CMD ["node", "-e", "require('http').get('http://127.0.0.1:PORT/healthz',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]
```

## Verify an image from a clean machine

You need [cosign](https://github.com/sigstore/cosign/releases) (tested with v3.1.4), `jq` and
[crane](https://github.com/google/go-containerregistry/releases). No registry login and no GitHub account:
the images and their signatures and attestations are public.

```bash
IMAGE=ghcr.io/rhanka/base/node
DIGEST=$(curl -sSfL https://raw.githubusercontent.com/rhanka/base-images/main/rollout.json | jq -r '.current.node.digest')
IDENTITY=https://github.com/rhanka/base-images/.github/workflows/build.yml@refs/heads/main
ISSUER=https://token.actions.githubusercontent.com

# 1. Signature: made by this repository's build workflow on main, logged in the public Rekor log.
cosign verify "$IMAGE@$DIGEST" --certificate-identity "$IDENTITY" --certificate-oidc-issuer "$ISSUER"

# 2. Provenance (SLSA v1, GitHub artifact attestation), stored next to the image in the registry.
#    Prints the workflow that built it.
cosign verify-attestation --type https://slsa.dev/provenance/v1 "$IMAGE@$DIGEST" \
  --certificate-identity "$IDENTITY" --certificate-oidc-issuer "$ISSUER" \
  | head -1 | jq -r '.payload' | base64 -d | jq -r '.predicate.buildDefinition.externalParameters.workflow'

# 3. SBOM attestation (SPDX). The index carries a short SBOM; each architecture manifest carries the full one.
ARCH_DIGEST=$(crane digest --platform linux/amd64 "$IMAGE@$DIGEST")   # or: docker buildx imagetools inspect
cosign verify-attestation --type spdxjson "$IMAGE@$ARCH_DIGEST" \
  --certificate-identity "$IDENTITY" --certificate-oidc-issuer "$ISSUER" \
  | head -1 | jq -r '.payload' | base64 -d | jq '.predicate.packages | length'
```

The same provenance can be checked with the GitHub CLI (v2.49 or later, needs `gh auth login` with any
account because it calls the GitHub API):

```bash
gh attestation verify "oci://$IMAGE@$DIGEST" --repo rhanka/base-images \
  --signer-workflow rhanka/base-images/.github/workflows/build.yml
```

### Rebuild it and compare the digest

The image is reproducible from the committed lock: same lock, same digest, on any amd64 or arm64 Linux
machine with Node.js and the GitHub CLI.

```bash
git clone https://github.com/rhanka/base-images && cd base-images
git checkout <commit>                         # the commit in the provenance attestation
scripts/install-tools.sh                      # pinned apko, melange, cosign, grype, crane, sha256-checked, into .bin/
export PATH=$PWD/.bin:$PATH
node scripts/apks.mjs fetch --lock images/node/apko.lock.json   # workshop apks from this repository's releases
node scripts/image.mjs build node            # prints the index digest: compare with $DIGEST
```

## How it is built

```
melange/*.yaml ──(once per version)──► release apk-<name>-<version>-r<epoch>   (the workshop apk mirror)
                                                │
images/<name>/apko.yaml + apko.lock.json ───────┴► apko build, both archs, twice (digests must match)
  ► gates: Python, shell, package manager, setuid, apk dependencies, user, size
  ► smoke run (amd64, read-only rootfs, no capabilities) ► grype --only-fixed --fail-on high (both archs)
  ► apko publish (fails unless the pushed digest equals the gated one) ► cosign sign + SBOM attestations
  ► GitHub provenance attestation ► verify ► copy every locked Wolfi apk to release wolfi-mirror-<month>
```

- **Locks.** `apko.lock.json` pins every apk by its signature, control and data checksums.
  `SOURCE_DATE_EPOCH` is the commit time of the lock, and no VCS annotation is written into the image (the
  commit is in the provenance attestation), so the digest depends on the lock only. Same lock, same digest:
  nothing is published.
- **melange workshop.** Each package version is built once, on native amd64 and arm64 runners, and stored as
  an immutable release holding its apks, its per-arch `APKINDEX` and the public halves of the per-arch
  signing keys. The private keys are generated in the build job and destroyed at its end. Image builds never
  rebuild a workshop package: a re-signed apk would not match the lock.
  - `nodejs-26-official`: the official nodejs.org Node.js 26 binary (bundled OpenSSL 3.5 and ICU, the
    upstream-tested build). `scripts/verify-node-release.sh` verifies `SHASUMS256.txt.sig` with gpg against
    the committed [nodejs/release-keys](https://github.com/nodejs/release-keys) keyring (`keys/nodejs/`),
    requires a `VALIDSIG` from a listed primary fingerprint (an expired or revoked key fails even though gpg
    exits 0), and requires the recipe's sha256 values to equal the signed ones. It blocks the melange build.
    The subpackage `nodejs-26-official-npm` ships npm from the npm registry (sha512-pinned, same major as
    bundled; introduced when the npm bundled in Node 26.13.1, 11.20.0, carried fixable High advisories).
    npm's vendored `tar` 7 (High advisories fixed only in tar 8) is replaced by `npm-tar-compat`
    (`melange/nodejs-26-official/npm-tar-compat`: the tar 7 call shapes npm uses, over the unmodified registry
    tar 8 nested under it; checked by `test/npm-tar8/run.sh`), and node-gyp ships without its Python `gyp/`.
  - `gdal-tools-geo`: `ogr2ogr`, `ogrinfo`, `gdalinfo`, `gdal_translate`, `gdalsrsinfo` from the
    sha256-pinned Wolfi `gdal-tools` apk, without its developer `.py` scripts and its `cmd:bash` dependency. Shipped in `geo-gdal`.
  - `at-spi2-core-libatspi`: `libatspi.so.0` without the Python bindings that make Wolfi's `at-spi2-core`
    depend on `python-3.13-base` (Chromium needs the library, through `libatk-bridge`).
  - `nginx-unprivileged-config`: the nginx configuration of `web` (files only).
- **Tools.** apko, melange, cosign, grype, crane: Go binaries pinned by version and sha256
  (`scripts/install-tools.sh`). Scripts are Node.js (standard library only) and bash. No Python anywhere.

## Vulnerability supervision and rollout

Owner rule: « Supervision faille daily. En fonction des failles. Max 1/j min 1/mois ».

- **Daily** (`.github/workflows/daily.yml`). grype `--only-fixed` on every published digest. Fresh locks are
  resolved and compared with the committed ones against the Wolfi security feed (`security.json`
  `secfixes`): a fix is *available* when a version that the fresh lock reaches is listed as fixing an
  advisory for what the committed lock ships. This gate uses no CPE matching, so the NVD-CPE-only matches
  that never get a Wolfi fix (the `glibc` and `sqlite` ones in every image) trigger nothing. The job also
  reports Node.js 26 releases newer than the recipe (`security: true` flagged) and newer Wolfi builds of the
  apks the workshop repackages, and keeps one issue open while a published base has a fixable High/Critical.
- **Rollout** (`scripts/rollout.mjs`). An image rolls out when a fix is available, when it is new, or when
  its committed lock was published but not rolled out; at most one rollout per day; an image whose lock
  changed rolls out at least every 28 days even without a fix. The lane is `security` (72 h target) when a
  published digest has a High/Critical with a fix, else `routine`. An image that fails a build gate is not
  published and keeps its current digest; the images that passed are still recorded (the run stays red).
  Production: each rollout that is green in preprod gets its own owner GO.
- **Dispatcher** (`.github/workflows/dispatch.yml` and `.github/workflows/dispatch-apply.yml`, reusable, **P3 enabled**).
  A tenant repository calls it on a schedule with its own `GITHUB_TOKEN`; this repository never lists tenant
  repositories. It reads `rollout.json`, finds every `ghcr.io/rhanka/base/<image>[:tag]@sha256:<digest>`
  reference in the tenant checkout (Dockerfiles, Kubernetes manifests, compose files, workflows), and plans
  one pull request per repository per rollout with the fixed advisory ids. Any reference to an image absent
  from `rollout.current` is reported loudly on stderr and in the plan JSON (`unknown`), never silently skipped.
  - **Two reusable workflows** (GitHub validates a called workflow's job permissions against the caller's
    ceiling before any job runs, ignoring `if:`):
    - `.github/workflows/dispatch.yml` — **dry-run only**, `permissions: contents: read`. Keeps P1 callers
      working unchanged (accepts the `dry-run` input for compatibility, ignores it, and always runs in
      dry-run mode). The self-test inside `rhanka/base-images` stays dry-run only.
    - `.github/workflows/dispatch-apply.yml` — **apply mode**, runs `scripts/dispatch.mjs --apply` to
      rewrite stale digests in place (keeping tags untouched), writes a JSON plan, commits on
      `base-images/rollout-<id>`, pushes with the tenant's `GITHUB_TOKEN`, and opens one PR (or updates the
      branch and existing open PR if one already exists). Accepts optional `ci-workflow`.
  - **Branch ownership (`--force-with-lease`):** the rollout branch `base-images/rollout-<id>` is
    dispatcher-owned and is updated with `--force-with-lease`. Any human commits pushed to that branch will
    be overwritten on the next rollout run.
  - **Why `ci-workflow` exists (`GITHUB_TOKEN` caveat):** pull requests opened or pushed with
    `GITHUB_TOKEN` do not trigger `pull_request` (or `push`) workflows in GitHub Actions. Set
    `ci-workflow` (e.g. `ci.yml`) to have the dispatcher trigger it with
    `gh workflow run <ci-workflow> --ref <branch>`; that tenant CI workflow must declare `workflow_dispatch:`.
  - **Permissions required in the tenant workflow (apply mode):** `contents: write` (push branch),
    `pull-requests: write` (open/update PR), and `actions: write` (only needed when `ci-workflow` is set;
    YAML `permissions` cannot be conditional). Dry-run callers using `dispatch.yml` only need
    `contents: read`.
  - **Trust model (`@main` vs pinned SHA):** tenants call `@main` so they receive dispatcher updates from
    this repository automatically, which trusts `rhanka/base-images` `main`. Tenants that want immutable
    workflow definitions may pin the `uses:` reference to a full commit SHA instead (note: the workflow
    itself still reads `rollout.json` and `scripts/dispatch.mjs` from `main`).

  ```yaml
  name: base-images
  on:
    schedule:
      - cron: "41 6 * * *"
    workflow_dispatch: {}

  permissions:
    contents: write
    pull-requests: write
    actions: write # only needed when ci-workflow is set

  jobs:
    dispatch:
      uses: rhanka/base-images/.github/workflows/dispatch-apply.yml@main # or pin a commit SHA
      with:
        ci-workflow: ci.yml
  ```

## Status (phase P1; dispatcher P3 opens PRs)

In place: the images above, the melange workshop and its mirror, the build gates, cosign signatures, SBOM
and provenance attestations, the daily supervision with the fix-available gate and the rollout policy, the
dispatcher (`dispatch.yml` dry-run; `dispatch-apply.yml` opens and updates tenant PRs, P3), the copy of
locked Wolfi apks. Later phases: the
Dependabot preset for third-party images (P3), cluster admission (P2), the other tenant variants
(`geo-gdal` is published, P3), an automated
Node.js bump PR (the daily job reports new releases).

`e2e` is supported: Playwright's own Chromium headless shell renders a page on it (`test/e2e-trial`, run by
the build workflow on amd64 and arm64). Chromium headless shell only; Firefox and WebKit are not covered, and
there are no CJK fonts.

## License

Recipes and scripts in this repository: MIT (see `LICENSE`). Packages and binaries assembled into the published images keep their own licenses (see each image SBOM).
