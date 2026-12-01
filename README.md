<img src="app/src-tauri/icons/icon.png" width="80" alt="">

# Overview

Overview keeps track of your coding agents so you always know what's next.
It shows what needs you, what's running and what's done across all your
machines, and keeps a short list of tasks. End the day knowing what's left,
and start the next one knowing where to begin.

![Overview showing agent sessions across three machines](.github/assets/screenshot.png)

| | |
|---|---|
| ![A project's terminals and agents as tabs](.github/assets/workspace.png) | ![A project's summary and tasks](.github/assets/tasks.png) |
| ![A project's journey, one line per checkpoint](.github/assets/journey.png) | ![One machine's island on the map](.github/assets/map.png) |
| ![Searching projects, sessions and actions](.github/assets/finder.png) | |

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
