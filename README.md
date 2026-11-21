# Overview

A small session manager for coding agents. Start Claude Code or Codex sessions
from Overview; each keeps running in the background even when the app closes,
its terminal opens inside Overview, and a brief tells you where every project
stands: what needs you, what was done, what is left, what to do next.
Desktop app (Tauri), for macOS and Linux. Nothing else to install: Overview
keeps the sessions alive itself.

## Install

Download the `.AppImage` from the repo's Releases page (alpha builds are
marked pre-release). It runs on any distro, on Wayland or X11:

```sh
chmod +x Overview_*.AppImage && ./Overview_*.AppImage
```

macOS: download the `.app.zip`, unzip, move `Overview.app` to Applications.
It is unsigned: the first time, right-click › Open.

## Run from source

```sh
# Linux needs, once: WebKitGTK 4.1 and OpenSSL dev packages from your distro (e.g. webkit2gtk-4.1 on Arch)
app/run.sh        # debug build; the first run compiles for a minute or two
cargo run -p overview-core --bin overview-probe -- --summary   # session counts in the terminal
```

## Check

```sh
scripts/check     # fmt, clippy -D warnings, tests
scripts/build     # release packages into dist/ (AppImage on Linux, zipped .app on macOS)
```

## Release

Tag-driven (jb-toolkit `RULES.md` R4): `jb bump X.Y.Z` on a branch, merge,
`jb tag` on main, push the tag. The Release workflow builds the macOS app and the
Linux AppImage and drafts a GitHub release.
