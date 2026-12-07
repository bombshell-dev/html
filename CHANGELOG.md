# @bomb.sh/html

## 0.2.0

### Minor Changes

- 750415f: Adds `serialize()` and `serializeOuter()`, which write a tree back to HTML the way the `innerHTML` and `outerHTML` getters do
  
  `@bomb.sh/html` exports them for its plain-object tree. `@bomb.sh/html/sink` exports them for any host DOM, which a `TreeSource` reads. `TreeSource` is the read-side counterpart of `TreeSink`, with six required methods. Serializing loads no WebAssembly, handles any nesting depth, and follows the current spec, including processing instructions and the escaping of `<` and `>` in attribute values.
  
  ```ts
  import { parseFragment, serialize } from '@bomb.sh/html';
  
  serialize(parseFragment('<p title="a<b">x<br>', { context: 'div' })); // '<p title="a&lt;b">x<br></p>'
  ```

## 0.1.0

### Minor Changes

- 6625e62: Adds `@bomb.sh/html`, a spec-conformant HTML parser compiled to WebAssembly. `parse(html)` returns a document tree of plain objects, and `parseFragment(html, { context: 'div' })` parses a fragment the way `innerHTML` does. Both take a string, UTF-8 bytes, or an iterable of either, and return synchronously; given an async iterable or a `ReadableStream`, they return a promise.
  
  `@bomb.sh/html/sink` parses into any DOM through a `TreeSink`, and `@bomb.sh/html/log` returns the engine's op log and `replay()`s it. `limits: { nodes, logBytes }` stops a parse that builds more than its budget with a `LimitError`, before a sink sees any of it. The engine is embedded in the package, seeds its hash tables per instance, and compiles on the first parse.
