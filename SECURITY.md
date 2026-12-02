# Security

## Reporting a vulnerability

Please report security problems **privately**, using GitHub's "Report a vulnerability" button on the Security tab of this repository (private vulnerability reporting). Do not open a public issue for a vulnerability.

This is a spare-time project: there is no guaranteed response time, but a report with a small example file that triggers the problem will be taken seriously and fixed as quickly as possible. Credit is given in the release notes unless you prefer otherwise.

## What MDReader is designed to resist

A Markdown file can come from a stranger and can carry HTML. Opening it must not run code, read your files or call the network.

- **Isolated frame.** The document is displayed inside an `<iframe sandbox="allow-same-origin allow-modals">` and never with `allow-scripts`. The Markdown library and the filter run in the application page; only their filtered output is placed in the frame.
- **Second filter.** HTML is filtered (DOMPurify) with free styling, forms, media, drawing and identifiers removed, so a document cannot imitate the interface.
- **Capabilities, not paths.** The page cannot read or write by naming a path (it receives paths only to display them). It holds opaque per-document tokens issued by the native side, which does all reading and writing, with a conflict check before overwriting. The list of recent files is kept locally.
- **Confirmation by the system.** Web links, e-mail links and documents outside the current folder go through a native confirmation showing the destination. Links to Markdown files in the same folder or below open directly. Links to files on a mapped network drive are ignored unless the current document is on that drive.
- **No network.** Content security policy and image rules block remote images and connections. Images are served only from the document's own folder through a dedicated protocol.
- **Fidelity as a safety property.** A file that was not modified is never rewritten; an edit that cannot be written back safely is undone as a whole. See "Known limits" in the README.

The repository contains a corpus of hostile documents (scripts, frames, event handlers) used to check these barriers on the real window: `test/pilote-ecran.mjs`. These checks are run by hand, not by the CI.

## Out of scope

Issues that need an attacker who already controls your account or machine, or a modified installer. Verify the SHA-256 shown on each release.
