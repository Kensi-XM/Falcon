#!/bin/bash
# Builds Falcon's Matrix library bundle (Falcon/wwwroot/js/vendor/matrix/). Only needed when
# updating matrix-js-sdk: the result is committed, so Falcon's own build never needs Node.js.
#
#   bash tools/matrix-bundle/build.sh            the versions in package-lock.json
#   bash tools/matrix-bundle/build.sh --update   newest matrix-js-sdk and esbuild (rewrites the lock)
#
# Needs Node.js 20+ and npm (e.g. in WSL: sudo apt install nodejs npm). The work happens in a
# folder of its own (~/.cache/falcon-matrix-bundle): node_modules never lands in the repository.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
out=$repo/Falcon/wwwroot/js/vendor/matrix
work=${XDG_CACHE_HOME:-$HOME/.cache}/falcon-matrix-bundle

command -v node >/dev/null || { echo "!! Node.js is needed (sudo apt install nodejs npm)"; exit 1; }
echo "== Node $(node -v), npm $(npm -v); working in $work"
mkdir -p "$work"
cp "$here/package.json" "$here/entry.js" "$here/build.mjs" "$work/"
[ -f "$here/package-lock.json" ] && cp "$here/package-lock.json" "$work/"
cd "$work"

if [ "${1:-}" = "--update" ] || [ ! -f package-lock.json ]; then
  echo "== Installing the newest versions"
  rm -f package-lock.json
  npm install --no-audit --no-fund
  cp package-lock.json "$here/package-lock.json"
else
  echo "== Installing the locked versions"
  npm ci --no-audit --no-fund
fi
echo "   matrix-js-sdk $(node -p "require('./node_modules/matrix-js-sdk/package.json').version")," \
     "crypto $(node -p "require('./node_modules/@matrix-org/matrix-sdk-crypto-wasm/package.json').version")"

echo "== Bundling into $out"
node build.mjs "$out"
echo "== Done:"
du -sh "$out"/* | sort -h | tail -8
