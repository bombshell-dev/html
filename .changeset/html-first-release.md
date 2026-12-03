---
'@bomb.sh/html': minor
---

Adds `@bomb.sh/html`, a spec-conformant HTML parser compiled to WebAssembly. `parse()` turns a document or a fragment in a context element into an op log, and `replay()` applies it to any DOM through a `TreeSink`. `parse(html, { limits: { nodes, logBytes } })` stops a parse that builds more than its budget with a `LimitError`. The engine is embedded in the package, seeds its hash tables per instance, and compiles on the first parse.
