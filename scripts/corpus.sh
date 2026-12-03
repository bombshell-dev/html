#!/bin/sh
# The benchmark corpus (scripts/bench.ts): large public pages, fetched once into vendor/corpus/. The pages change
# upstream, so docs/decisions.md records the corpus size each measurement used.
set -e
cd "$(dirname "$0")/.."
mkdir -p vendor/corpus
get() { [ -s "vendor/corpus/$1" ] || curl -fsSL -A "Mozilla/5.0 (compatible; html-bench)" -o "vendor/corpus/$1" "$2"; }
get whatwg-parsing.html https://html.spec.whatwg.org/multipage/parsing.html
get whatwg-named-characters.html https://html.spec.whatwg.org/multipage/named-characters.html
get whatwg-syntax.html https://html.spec.whatwg.org/multipage/syntax.html
get wikipedia-html.html https://en.wikipedia.org/wiki/HTML
get wikipedia-unicode.html https://en.wikipedia.org/wiki/Unicode
get mdn-elements.html https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements
