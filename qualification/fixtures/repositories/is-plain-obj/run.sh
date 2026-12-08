#!/bin/sh
set -eu
cd /app
case "$1" in
  upstream) npm test ;;
  regression) node /verify/regression.mjs ;;
  readme-cross-realm) node /verify/readme.mjs cross-realm ;;
  readme-class-instances) node /verify/readme.mjs class-instances ;;
  *) exit 64 ;;
esac