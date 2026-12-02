---
title: Trying MDReader
tags: [demo, markdown]
---

# Trying MDReader

Click anywhere in this paragraph and **start typing**. Only the passage you change is written back to the file; the rest keeps its exact bytes, including this front matter.

<!-- Comments like this one survive every edit. -->

## Things to try

1. Fix a word in this sentence, then save. Open the file in a text editor: one line changed.
2. Select a word and press **Ctrl+B**.
3. Use the toolbar to turn a paragraph into a heading, or to insert a table.
4. Press **Ctrl+E** to see the raw text, and back.

- [x] A task that is done
- [ ] A task you can tick with a click

## A table

| Feature | Status |
|---|---|
| Edit the rendered document | yes |
| Rewrite the whole file on save | never |
| Network access | none |

> A file you did not change is never rewritten, not even by "Save".

```js
// Code blocks keep their language and their exact content.
console.log("hello");
```

Links open only on **Ctrl+click**, after a confirmation that shows the full address: [example.org](https://example.org).
