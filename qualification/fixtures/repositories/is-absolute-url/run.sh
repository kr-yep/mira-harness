#!/bin/sh
set -eu
cd /app
case "$1" in
  upstream) mkdir -p /tmp/xo-cache /tmp/ava-cache; npm test ;;
  regression) node /verify/regression.mjs ;;
  named-export) node /verify/named-export.mjs ;;
  named-types) node node_modules/typescript/bin/tsc --noEmit --strict --skipLibCheck --moduleResolution bundler --module esnext --target ES2020 /verify/named-types.ts ;;
  named-readme) node /verify/named-readme.mjs ;;
  test-preserved) node /verify/test-preserved.mjs ;;
  *) exit 64 ;;
esac
