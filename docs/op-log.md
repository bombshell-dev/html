# Op log format

`build/html.wasm` does not build a tree. Tree construction appends operations to a log in linear memory, and a host
applies them to its own nodes. `replay()` in `src/engine.ts`, exported from `@bomb.sh/html/log`, is the reference consumer.

The log is append-only, so a later streaming parser can hand out a prefix of it while parsing continues. The
adoption agency algorithm and foster parenting move nodes that earlier records already placed, so the log has
records for removing and moving nodes as well as for creating them.

## Encoding

The log is a sequence of records. Every field is a little-endian `i32`, so a host reads the log through an
`Int32Array`. The low byte of a record's first word is its op code.

- **Node ids.** Each record that creates a node gives it the next id, starting at 1. Node 0 exists before the first
  record: it is the document, or the fragment in a fragment parse.
- **Strings.** A string is an `(offset, length)` pair. The offset counts bytes from the start of the input buffer
  (the address `inbuf()` returns), and the bytes are UTF-8. Strings point into the input itself where the input
  holds the exact text, and into the arena after the input otherwise, for example after a character reference.
  Every string lies in `[inbuf(), textEnd())`, so a host that copies that range keeps every string valid after the
  engine parses again. A length of -1 means the string is missing, as for a DOCTYPE without a public identifier.
- **Names.** An element or attribute name is an atom id, or 0 with the name in the string that follows. Prefer the
  atom when it is not 0. The string then holds the lowercase bytes from the tag, and the atom holds the spelling the
  element or attribute gets, such as `foreignObject` or `viewBox`. The engine exports `atomText(id)` and
  `atomLen(id)`, and ids are stable across versions (`test/atoms.json`).
- **Parents.** A creating record's second word is the parent the node is appended to, or -1 when the node starts
  detached. The engine folds "create, then append" into one record. A node that is inserted before a sibling, or
  that never gets inserted, starts detached.

## Records

| Code | Record | Words |
| --- | --- | --- |
| 1 | Element: `1 \| ns << 8`, parent, atom, name, name length, attribute count, then the attributes | 6 + 5n |
| 2 | Text: `2`, parent, data, data length | 4 |
| 3 | Comment: `3`, parent, data, data length | 4 |
| 4 | DOCTYPE: `4`, parent, name, name length, public id, its length, system id, its length | 8 |
| 5 | Processing instruction: `5`, parent, target, target length, data, data length | 6 |
| 6 | Template contents: `6`, template. Creates the template's contents fragment. | 2 |
| 7 | Insert: `7`, parent, child, reference child (-1 to append) | 4 |
| 8 | Remove: `8`, child | 2 |
| 9 | Move children: `9`, from, to. Appends every child of `from`, in order, to `to`. | 3 |
| 10 | Append text: `10`, text node, data, data length | 4 |
| 11 | Add attributes: `11`, element, link, attribute count, then the attributes | 4 + 5n |
| 12 | Quirks mode: `12`, mode (1 limited quirks, 2 quirks) | 2 |

An element's namespace (`ns`) is 0 for HTML, 1 for SVG, and 2 for MathML.

An attribute is five words: `atom | ns << 16`, name, name length, value, value length. The attribute namespace is 0
for none, 1 for XLink, 2 for XML, and 3 for XMLNS. A namespaced attribute's atom names it with its prefix, such as
`xlink:href`, so a host splits the prefix at the colon.

## Rules a host can rely on

- Insert only ever names a detached child. When the algorithm moves a node that has a parent, a Remove record comes
  first.
- A template's Template contents record follows the template's Element record directly, so the contents fragment's
  id is the template's id plus one. Nodes parsed inside the template are inserted into that fragment.
- Add attributes only targets the `html` and `body` elements, and lists only attributes the element lacks. Its link
  word is the byte offset in the log of the previous Add attributes record for the same element, or -1. The engine
  uses the link to check for existing names. A host ignores it.
- Append text extends a text node. The engine also lengthens the last record in place when the next run of text
  continues it in the input, so a host never sees two records for contiguous bytes.
- Quirks mode appears at most once, before the first element, and only for document parses.
- A fragment parse never mentions the context element or the root `html` element the algorithm keeps on its stack.
  Nodes the algorithm appends to that root are appended to node 0.

## Example

`<p class=x>Hi</p>` parsed as a document gives this log, one record per line:

```
12 2                                quirks mode (no DOCTYPE)
1  0  60 0 0 0                      element 1: html (atom 60), appended to node 0
1  1  56 0 0 0                      element 2: head, appended to 1
1  1  19 0 0 0                      element 3: body, appended to 1
1  3  93 1 1 1  222 3 5 9 1         element 4: p, class="x", appended to 3
2  4  11 2                          text 5: "Hi" (input bytes 11-12), appended to 4
```

The `html`, `head` and `body` elements come from the algorithm, not the input, so their name strings are empty and
only their atoms name them.

## What the engine keeps besides the log

Tree construction asks questions of the tree it has built: whether the node before an insertion point is text,
which node is a table's parent, and which children to move. The engine keeps a mirror of each node in linear memory
for those questions: parent, first and last child, siblings, kind, qualified atom (`atom | ns << 16`), category word,
and where its name and attributes are in the log. The stack of open elements, the list of active formatting
elements, and the stack of template insertion modes hold node ids. A parse resets all of them by setting their
lengths to zero.
