#!/usr/bin/env bash
# npm on tar 8 (npm-tar-compat): exercises every npm call site of tar against the public npm registry.
#   test/npm-tar8/run.sh <workdir>        (npm and node on PATH; network to registry.npmjs.org and github.com)
# Extract (pacote fetcher): npm install / npm ci from registry tarballs, nested dependencies, bin modes.
# Create (pacote dir): npm pack, npm install ./<tgz>, a git dependency (clone, pack, extract).
# List (lib/utils/tar.js): npm pack --json file list. libnpmdiff (create + list): npm diff.
# node-gyp (extract from a stream): node-gyp install of the Node.js headers.
set -euo pipefail
work=$(mkdir -p "$1" && cd "$1" && pwd)
export npm_config_cache="$work/cache" npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
ok() { echo "OK   $*"; }

echo "npm $(npm --version) on node $(node --version)"
tarv=$(node -p "require(\"$(npm root -g)/npm/node_modules/tar/node_modules/tar/package.json\").version" 2>/dev/null || echo none)
echo "npm tar: compat shim over tar $tarv"

# 1. registry install with a lockfile, nested deps (debug -> ms), a bin (semver), then npm ci
app="$work/app"; rm -rf "$app"; mkdir -p "$app"; cd "$app"
printf '{ "name": "app", "version": "1.0.0", "private": true, "dependencies": { "debug": "4.4.1", "semver": "7.7.2", "chalk": "4.1.2" } }\n' > package.json
npm install --no-audit --no-fund >/dev/null
test -f node_modules/ms/package.json && test -f node_modules/supports-color/package.json
test -x node_modules/semver/bin/semver.js
ok "npm install: $(ls node_modules | wc -l) packages, nested deps present, bin executable"
rm -rf node_modules
npm ci >/dev/null
node -e 'require("debug"); require("chalk"); console.log(require("semver").satisfies("1.2.3", "^1"))' | grep -qx true
test "$(node_modules/.bin/semver 1.2.3 -i minor)" = 1.3.0
ok "npm ci from package-lock.json: modules load, bin runs"

# 2. npm pack (create + list), then install the tarball elsewhere. Expected values are npm 11.21.3 on
#    tar 7 (same file list and modes; on Node 22 the tarball was byte-identical, same integrity).
lib="$work/lib"; rm -rf "$lib"; mkdir -p "$lib/bin" "$lib/sub"
printf '{ "name": "tar8-probe", "version": "1.0.0", "bin": { "tar8-probe": "bin/cli.js" }, "dependencies": { "ms": "2.1.3" } }\n' > "$lib/package.json"
printf '#!/usr/bin/env node\nconsole.log(require("ms")(60000))\n' > "$lib/bin/cli.js"
printf 'module.exports = 42\n' > "$lib/sub/index.js"
printf 'node_modules\n' > "$lib/.gitignore"
cd "$lib"
files=$(npm pack --json | node -e 'const j = JSON.parse(require("fs").readFileSync(0, "utf8"))[0]; console.log(j.filename, j.entryCount, j.files.map((f) => f.path + ":" + f.mode.toString(8)).sort().join(","))')
echo "$files" | grep -q 'tar8-probe-1.0.0.tgz 3 bin/cli.js:644,package.json:644,sub/index.js:644' || { echo "unexpected pack: $files"; exit 1; }
ok "npm pack: $files"
use="$work/use"; rm -rf "$use"; mkdir -p "$use"; cd "$use"
printf '{ "name": "use", "version": "1.0.0", "private": true }\n' > package.json
npm install "$lib/tar8-probe-1.0.0.tgz" >/dev/null
test "$(node_modules/.bin/tar8-probe)" = 1m
test "$(node -p 'require("tar8-probe/sub")')" = 42
ok "npm install ./tar8-probe-1.0.0.tgz: bin runs, files extracted"

# 3. git dependency (pacote: clone, pack with tar.c, extract with tar.x)
if [ "${SKIP_GIT:-}" != 1 ]; then
  npm install "github:isaacs/once#v1.4.0" >/dev/null
  test "$(node -p 'require("once/package.json").version')" = 1.4.0
  ok "npm install github:isaacs/once#v1.4.0"
fi

# 4. npm diff (libnpmdiff: tarballs listed, file bodies read in the filter)
d=$(npm diff --diff=ms@2.1.2 --diff=ms@2.1.3 --diff-name-only)
echo "$d" | grep -qx package.json
ok "npm diff ms@2.1.2..2.1.3: $(echo "$d" | tr '\n' ' ')"
npm diff --diff=ms@2.1.2 --diff=ms@2.1.3 -- package.json | grep -q '^+  "version": "2.1.3"'
ok "npm diff body: version line changed"

# 5. node-gyp install (download the headers tarball and pipe it into tar.extract)
gyp="$(npm root -g)/npm/node_modules/node-gyp/bin/node-gyp.js"
[ -f "$gyp" ] || gyp="$(dirname "$(command -v npm)")/../lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js"
node "$gyp" install --devdir="$work/gyp" >/dev/null 2>&1
test -f "$work/gyp/$(node -p 'process.versions.node')/include/node/node_api.h"
ok "node-gyp install: headers extracted ($(node -p 'process.versions.node'))"

# 6. a truncated tarball fails cleanly (error, no hang)
cd "$use"; size=$(wc -c < "$lib/tar8-probe-1.0.0.tgz"); head -c $((size / 2)) "$lib/tar8-probe-1.0.0.tgz" > "$work/broken.tgz"
if npm install "$work/broken.tgz" >/dev/null 2>&1; then echo "broken tarball installed"; exit 1; fi
ok "truncated tarball rejected"
echo "ALL OK"
