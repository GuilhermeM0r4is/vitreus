# Contributing to Vitreus

Thanks for checking out Vitreus! Bug fixes, performance improvements, and
Windows/Linux ports or packaging fixes are all welcome.

## License

Vitreus is licensed under the **PolyForm Noncommercial License 1.0.0** — see
[LICENSE](../LICENSE). By submitting a pull request, you agree that your
contribution will be distributed under the same license.

## Local Setup

1. Install [Rust](https://rustup.rs/) (stable), Node.js, and the
   [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS.
2. Install dependencies and start the app:
   ```bash
   npm install
   npm run tauri dev
   ```

## Checks Before Opening a PR

```bash
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

Please keep changes focused and avoid adding unnecessary dependencies or
background overhead (Vitreus aims to stay light on passively cooled laptops).

## Notes for Forks & Ports (Windows / Linux)

- `src-tauri/tauri.conf.json` configures the auto-updater endpoint and public key
  pointing to the upstream macOS releases. If you distribute your own fork or
  platform build, update or disable `plugins.updater` and
  `bundle.createUpdaterArtifacts`.
- The spectator server (`src-tauri/src/server.rs`) expects `dist/spectator.html`
  and `dist/assets/` to be built via `npm run build` (and bundled into
  `resources/spectator/` for release builds).
- Never commit personal campaign files, `.DS_Store`, or signing private keys
  (`*.key`).

## Reporting Bugs & Requesting Features

Please use the GitHub **Issues** tab and fill in the bug report or feature
request template. Include your OS, Vitreus version, and steps to reproduce.
