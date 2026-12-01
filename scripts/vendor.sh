#!/bin/sh
# Test suites at pinned commits: html5lib-tests' tokenizer suite (test/tokenizer.test.ts) and WPT's tree-construction
# .dat files (test/tree.test.ts), which moved there from html5lib-tests in 224991e.
set -e
cd "$(dirname "$0")/.."
fetch() {
  [ -d "vendor/$1" ] || git clone -q "https://github.com/$2" "vendor/$1"
  [ "$(git -C "vendor/$1" rev-parse HEAD)" = "$3" ] && return
  git -C "vendor/$1" fetch -q --depth 1 origin "$3"
  git -C "vendor/$1" checkout -q "$3"
}
fetch html5lib-tests html5lib/html5lib-tests c5495c539ca8a79c3c5107f5f14010bcff9a35d5
# WPT is large, so take only the .dat files: a blobless, sparse, depth-1 fetch of the pinned commit.
WPT=vendor/wpt
WPT_SHA=c35a683eb965797c96b7dd85eda5bb9c71b4a148
if [ "$(git -C $WPT rev-parse HEAD 2>/dev/null)" != $WPT_SHA ]; then
  [ -d $WPT/.git ] || git init -q $WPT
  git -C $WPT remote get-url origin >/dev/null 2>&1 || git -C $WPT remote add origin https://github.com/web-platform-tests/wpt
  git -C $WPT sparse-checkout set --no-cone '/html/syntax/parsing/resources/*.dat'
  git -C $WPT fetch -q --depth 1 --filter=blob:none origin $WPT_SHA
  git -C $WPT checkout -q $WPT_SHA
fi
# The named character reference table (scripts/gen/entities.mjs). The URL is unversioned, so pin its hash.
ENT=vendor/entities.json
ENT_SHA=d741d877ac77c4194c4ad526b5b4a19aef8dfe411ab840a466891cdbb9f362e6
if [ ! -f $ENT ] || [ "$(shasum -a 256 $ENT | cut -d' ' -f1)" != $ENT_SHA ]; then
  curl -fsSL -o $ENT https://html.spec.whatwg.org/entities.json
  [ "$(shasum -a 256 $ENT | cut -d' ' -f1)" = $ENT_SHA ] || { echo "vendor: entities.json changed upstream" >&2; exit 1; }
fi
