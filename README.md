<img src="app/src-tauri/icons/icon.png" width="80" alt="">

# Overview

Overview keeps track of your coding agents so you always know what's next.
It shows what needs you, what's running and what's done across all your
machines, and keeps a short list of tasks. End the day knowing what's left,
and start the next one knowing where to begin.

![Overview showing agent sessions across three machines](.github/assets/screenshot.png)

## Install

Download the latest build from [Releases](https://github.com/Genoux/overview/releases):
the `.AppImage` for Linux or the `.app.zip` for macOS.

On Linux, make it executable and run it:

```sh
chmod +x Overview_*.AppImage && ./Overview_*.AppImage
```

On macOS, move `Overview.app` to Applications. It isn't signed yet, so
right-click it and choose Open the first time.

## Develop

```sh
app/run.sh
scripts/check
```
