---
'@bomb.sh/html': minor
---
Adds a `locations` option that records where each node came from in the input

With `locations: true`, every element, text node, comment, doctype and processing instruction parsed from the input gets a `location` with `start` and `end` offsets, in UTF-16 code units of the decoded input, so `html.slice(start, end)` gives a node's source. An element's location also has `startTag` and, when an end tag with its name closed it, `endTag`. Elements the parser inserts without a tag, such as an implied `body`, have no location. A `TreeSink` receives locations through an optional `setLocation(node, location)` method.

```js
import { parseFragment } from '@bomb.sh/html';

const html = '<p>Hello, <b>world</b></p>';
const p = parseFragment(html, { context: 'div', locations: true }).children[0];
p.location; // { start: 0, end: 26, startTag: { start: 0, end: 3 }, endTag: { start: 22, end: 26 } }
```

Parsing without the option builds the same tree as before.
