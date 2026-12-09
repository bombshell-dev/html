---
'@bomb.sh/html': minor
---
Changes the minimum Node.js version to 22.19 on Node.js 22 and 24.15 on Node.js 24 (Node.js 26 works). The engine now uses WebAssembly's `exnref` exception handling, which older releases fail to compile without `--experimental-wasm-exnref`.
