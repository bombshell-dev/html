# @bomb.sh/html

## 0.3.0

### Minor Changes

- 507d5a6: Changes the minimum Node.js version to 22.19 on Node.js 22 and 24.15 on Node.js 24 (Node.js 26 works). The engine now uses WebAssembly's `exnref` exception handling, which older releases fail to compile without `--experimental-wasm-exnref`.
- ce8e45f: Adds a `locations` option that records where each node came from in the input
  
  With `locations: true`, every element, text node, comment, doctype and processing instruction parsed from the input gets a `location` with `start` and `end` offsets, in UTF-16 code units of the decoded input, so `html.slice(start, end)` gives a node's source. An element's location also has `startTag` and, when an end tag with its name closed it, `endTag`. Elements the parser inserts without a tag, such as an implied `body`, have no location. A `TreeSink` receives locations through an optional `setLocation(node, location)` method.
  
  ```js
  import { parseFragment } from '@bomb.sh/html';
  
  const html = '<p>Hello, <b>world</b></p>';
  const p = parseFragment(html, { context: 'div', locations: true }).children[0];
  p.location; // { start: 0, end: 26, startTag: { start: 0, end: 3 }, endTag: { start: 22, end: 26 } }
  ```
  
  Parsing without the option builds the same tree as before.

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
