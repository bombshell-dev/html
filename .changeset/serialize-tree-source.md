---
'@bomb.sh/html': minor
---
Adds `serialize()` and `serializeOuter()`, which write a tree back to HTML the way the `innerHTML` and `outerHTML` getters do

`@bomb.sh/html` exports them for its plain-object tree. `@bomb.sh/html/sink` exports them for any host DOM, which a `TreeSource` reads. `TreeSource` is the read-side counterpart of `TreeSink`, with six required methods. Serializing loads no WebAssembly, handles any nesting depth, and follows the current spec, including processing instructions and the escaping of `<` and `>` in attribute values.

```ts
import { parseFragment, serialize } from '@bomb.sh/html';

serialize(parseFragment('<p title="a<b">x<br>', { context: 'div' })); // '<p title="a&lt;b">x<br></p>'
```
