#!/bin/sh
set -eu
cd /app
case "$1" in
  upstream) npm test ;;
  regression) node /verify/regression.mjs ;;
  readme-cross-realm) node /verify/readme.mjs cross-realm ;;
  readme-class-instances) node /verify/readme.mjs class-instances ;;
  named-export) node /verify/named-export.mjs ;;
  named-types) node node_modules/typescript/bin/tsc --noEmit --strict --skipLibCheck --moduleResolution node --target ES2020 /verify/named-types.ts ;;
  named-readme) node /verify/named-readme.mjs ;;
  default-types-preserved) node /verify/default-types-preserved.mjs ;;
  named-identity) node /verify/named-readme.mjs identity ;;
  *) exit 64 ;;
esac
