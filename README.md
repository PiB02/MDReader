# MDReader

**A Markdown editor for Windows where you click and type like in Word, and your file is never rewritten behind your back.**

[Français](README.fr.md) · [Download](../../releases/latest) · [Security](SECURITY.md)

<p align="center"><img src="docs/screenshot-light.png" alt="MDReader showing a document, with the formatting toolbar" width="760"></p>

## Why

Most "WYSIWYG Markdown" editors parse your file, then write the whole thing back from their own model. Open a file, fix one word, save: your front matter is mangled, your lists are renumbered, your tables are re-aligned, your diff is 400 lines long.

MDReader does the opposite.

- **You edit the rendered document directly.** Click, type, add a heading, a table, a list, a link, an image. No Read/Edit switch.
- **Only the passage you changed is rewritten.** The rest of the file keeps its text: spacing, comments, front matter, byte-order mark, the way you wrote your lists. One exception: a file that mixes line endings is aligned on the most common one at your first change, and the app tells you.
- **A file you did not change is never rewritten**, not even by a "Save".
- **If a change cannot be written back safely, the whole gesture is undone and you are told**, instead of guessing. This happens for instance when pressing Enter or Backspace next to a link with a title or inline HTML. The raw text is one click away ("Raw text").

## Also

- **Small and fast**: a 2 MB installer, no Electron, no background service. Written in Rust (Tauri 2) with the system WebView2.
- **Safe with files from strangers.** A Markdown file can carry HTML. The document is shown inside an isolated frame that cannot run scripts, with a second filter behind it, and web links, e-mail links and documents outside the folder ask for your confirmation; images from the network are blocked. See [SECURITY.md](SECURITY.md).
- **Offline.** No telemetry, no account, no network requests for your documents.
- Interface in English or French, following the language of Windows.
- Tabs, search (Ctrl+F), light and dark themes, printing, pasted and dropped images (saved next to the document), UTF-8 safety (other encodings open read-only rather than being damaged).

## Known limits

This is young software. **Keep backups, or use it on files under version control.**

- Files are saved through a temporary copy that then replaces the original. Where a folder does not allow that, MDReader writes into the file directly and tells you afterwards; an interruption at that moment could damage it.
- Another program replacing the same file at the very instant you save can still win.
- A pasted or dropped image is written next to the document at once, even if you then discard your changes; "Save as" into another folder does not move the images.
- Reference-style links (`[text][id]`) are shown as plain text.

## Install

Download `MDReader_x.y.z_x64-setup.exe` from the [Releases](../../releases) page. It installs for the current user, no administrator rights needed, and registers `.md` and `.markdown`. Each release lists the SHA-256 of the installer; the installer is built by GitHub Actions from the tagged source.

Windows 10 and 11 (needs WebView2, already present on current systems; the installer downloads it from Microsoft if it is missing). The installer is not code-signed yet, so Windows SmartScreen may warn you. **No macOS or Linux version yet**; help from someone with a Mac is welcome.

## Keys

| | |
|---|---|
| Ctrl+S / Ctrl+Shift+S | Save / Save as |
| Ctrl+O / Ctrl+N / Ctrl+W | Open / New / Close tab |
| Ctrl+B / Ctrl+I / Ctrl+K | Bold / Italic / Link |
| Ctrl+F | Search |
| Ctrl+E | Switch between the document and the raw text |
| Ctrl+click on a link | Follow the link (a plain click just places the caret) |
| Tab / Shift+Tab | Next / previous table cell; indent / outdent a list item |

## Build from source

You need Rust (stable), Node.js 22+, and the Tauri 2 prerequisites for Windows.

```
npm ci
npm run bundle     # rebuilds renderer/vendor/toastui-bundle.js (already committed)
npm run build      # produces the installer in target/release/bundle/nsis
```

Tests: `cargo test --workspace` for the Rust core. The editing engine (`renderer/blocks.js`) is exercised in a real browser by the pages in `test/`.

## Status and promises

MDReader is a spare-time project, shared as is, under the MIT license. No response time is promised. Security reports: see [SECURITY.md](SECURITY.md).

## Credits

Rendering uses [Toast UI Editor](https://github.com/nhn/tui.editor) (MIT) in viewer mode and [DOMPurify](https://github.com/cure53/DOMPurify) for filtering. Full list in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
