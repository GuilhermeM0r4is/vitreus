# Vitreus

A lightweight, gridless virtual tabletop (VTT) built with **Rust**, **Tauri v2**, and **TypeScript**. Designed to stay fast and quiet on low-power machines (like a fanless MacBook Air) with zero external database and optional self-hosted browser spectating for players.

---

## Features

- **Gridless tabletop canvas** — smooth pan/zoom, layered maps (`back` / `normal` / `front`), and optional snap-to-grid for walls.
- **Dynamic lighting & fog of war** — real-time wall-occluded visibility polygons computed in Rust via a single batched IPC call (`compute_visibility_batch`), with cone lights, standalone torches, flicker, per-light color/intensity/radius, and an **Absolute** darkness toggle.
- **Tokens & merged states** — import PNG/JPG/WEBP tokens into color-coded folders, rotate/resize/flip/lock/duplicate, attach custom light offsets, and merge multiple tokens into switchable states (`1`–`9`).
- **Synced session audio** — import MP3/WAV/OGG/M4A tracks with crossfade and loop controls.
- **Read-only spectator sharing** — start an on-demand HTTP + WebSocket server from **Settings → Spectator sharing** so players can watch the exact DM viewport in any browser with synced audio and **no database or central server**. Zero overhead when sharing is off.
- **Local-first campaigns** — campaigns and assets live as plain JSON + image/audio files under the OS app-data directory, with `.vitreus` zip export/import.
- **Deep undo history** — `Ctrl+Z` / `Cmd+Z` with 30 deep-cloned snapshots.
- **Automatic updates** — built-in Tauri updater pointing to GitHub Releases.

---

## Keybindings

You can also view these anytime from the **wrench icon** inside the **Tools** menu.

| Key | Action |
| --- | --- |
| `Q` / `E` | Rotate selected token |
| `Q` / `R` | Rotate selected map |
| `+` / `-` | Resize selected token or map |
| `F` | Flip selected token horizontally |
| `1` – `9` | Switch merged token state |
| `Ctrl` / `Cmd` + `Z` | Undo |
| `Backspace` / `Del` | Delete selected wall or unlocked map |
| `Esc` | Cancel current action / close menus |
| Double-click | Open token, light, or map menu |
| Right-click folder | Recolor or delete folder |
| Right-click asset | Delete asset |

*(Tokens are only deleted via the trash button inside their menu to prevent accidental removal.)*

---

## Hosting for Players

Vitreus includes a built-in, token-gated, read-only spectator server (default port `4170`). When sharing is turned on, friends open your link in any browser on macOS, Windows, Linux, or mobile — they don't need to install anything.

See **[docs/HOSTING.md](docs/HOSTING.md)** for full instructions covering:
- **Cloudflare Quick Tunnel** (easiest over the internet, no router setup)
- **Tailscale** (private mesh, no public URL)
- **LAN / Same Wi-Fi**

---

## Development

### Prerequisites
- [Rust](https://rustup.rs/) (stable toolchain)
- Node.js + npm
- Tauri v2 OS prerequisites (e.g. `xcode-select --install` on macOS)

### Commands

```bash
npm install          # install frontend & Tauri CLI dependencies
npm run dev          # run Vite dev server alone
npm run build        # type-check + build both DM app and spectator bundle into dist/
npm run tauri dev    # run full desktop app with hot reload
npm run tauri build  # build release bundles (.app / .dmg + updater artifacts)
```

## Project Layout

```text
index.html                  DM desktop UI shell
spectator.html              Standalone read-only browser viewer (~4.7 kB gzipped)
docs/
  HOSTING.md                Self-hosting guide (Cloudflare Tunnel, Tailscale, LAN)
.github/
  CONTRIBUTING.md           Contributor & porting guide
  ISSUE_TEMPLATE/           Bug report & feature request templates
  workflows/ci.yml          Frontend build & Rust test CI
src/
  main.ts                   DM UI, state, undo, audio, spectator sync
  spectator.ts              Read-only browser WebSocket client + audio sync
  renderer.ts               Shared canvas drawing & viewport letterboxing
  spectator-protocol.ts     Explicit DM -> spectator wire types
  lighting / UI helpers     light-settings-popup.ts, asset-imports.ts,
                            asset-delete-popup.ts, palette-popup.ts,
                            name-modal.ts, geometry.ts, icons.ts,
                            domain-types.ts, ui-helpers.ts
src-tauri/src/
  main.rs                   Tauri entry point & command registration
  commands.rs               Persistence, asset pipeline, campaign export/import
  lighting.rs               Wall-occluded visibility-polygon raycasting engine
  server.rs                 On-demand HTTP + WebSocket spectator & audio server
  state.rs                  Shared serde scene/campaign/library structs
```

---

## Contributing & License

Contributions, bug reports, and Windows/Linux ports are welcome — see [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md).

Licensed under the **PolyForm Noncommercial License 1.0.0** — see [LICENSE](LICENSE). Noncommercial use, modification, and porting are allowed; commercial use requires permission.
