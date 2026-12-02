# Contributing

Thanks for looking. A few ground rules keep the project's one promise intact: **a file is never rewritten beyond what the user changed.**

- **Small changes, one subject each.** A bug fix with the file that reproduces it is the most useful contribution.
- **Anything that touches how text is written back** (`renderer/blocks.js`) needs a case in `test/blocs.html`, and must keep this property: what the engine cannot write back faithfully, it refuses as a whole.
- **Anything that touches the security barriers** (the isolated frame, the filter, confirmations, tokens, the content security policy) must keep `test/pilote-ecran.mjs` green. The window tests (`test/pilote-*.mjs`, Node.js 22+) need a build made with `npx tauri build --no-bundle --features pilotage --config '{"identifier":"fr.pb.mdreader.dev"}'`, then `node test/pilote-ecran.mjs <path to mdreader.exe>`. Never add `allow-scripts` to the frame.
- **No new dependency without a reason** stated in the pull request. The installer is small on purpose.
- Rust: `cargo test --workspace` must pass on an ordinary (non administrator) account; the CI skips the three access-rights tests. JavaScript: no build step for the interface beyond the vendored bundle.

Run the checks described in the README before opening a pull request. Be kind in discussions; there is no tolerance for harassment.

By contributing you agree that your contribution is released under the MIT license of this repository.
