#!/bin/sh
# html5lib-tests at a pinned commit: the tokenizer suite (test/tokenizer.test.ts) and the benchmark corpus.
set -e
cd "$(dirname "$0")/.."
fetch() {
  [ -d "vendor/$1" ] || git clone -q "https://github.com/$2" "vendor/$1"
  [ "$(git -C "vendor/$1" rev-parse HEAD)" = "$3" ] && return
  git -C "vendor/$1" fetch -q --depth 1 origin "$3"
  git -C "vendor/$1" checkout -q "$3"
}
fetch html5lib-tests html5lib/html5lib-tests c5495c539ca8a79c3c5107f5f14010bcff9a35d5
# The named character reference table (scripts/gen/entities.mjs). The URL is unversioned, so pin its hash.
ENT=vendor/entities.json
ENT_SHA=d741d877ac77c4194c4ad526b5b4a19aef8dfe411ab840a466891cdbb9f362e6
if [ ! -f $ENT ] || [ "$(shasum -a 256 $ENT | cut -d' ' -f1)" != $ENT_SHA ]; then
  curl -fsSL -o $ENT https://html.spec.whatwg.org/entities.json
  [ "$(shasum -a 256 $ENT | cut -d' ' -f1)" = $ENT_SHA ] || { echo "vendor: entities.json changed upstream" >&2; exit 1; }
fi
