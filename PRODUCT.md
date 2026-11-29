# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

(The product ships as a desktop app for macOS and Linux; its UI is a web view, so the design language is web, not native macOS or GNOME.)

## Stack

Tauri 2: a Rust core that holds sessions, reads transcripts and agent hooks, and reaches other machines over the owner's own `ssh`; a web UI in plain ES modules with no build step, xterm.js for terminals and a 2D canvas for the blob map. Chosen for a small footprint on macOS and Linux. Prototypes are single static HTML files.

## Users

One user: the owner, a developer who runs many coding agents at once (Claude Code, Codex, Gemini, OpenCode) across several projects and machines (a MacBook, an Arch Linux workstation, an Ubuntu home server). They are highly visual and want to see a design before it is built.

The job: know at any moment what is running, what is done and what needs them, without opening each session or asking an agent for a summary. Also: end the day knowing what is left, and start the next morning knowing where to begin.

## Product Purpose

Overview is a lightweight session manager for coding agents. A project is a folder on this computer or on an ssh machine; Overview starts terminals and agents there, keeps them alive when the app closes, and shows each one's state. On top of the sessions it keeps a summary and a journey per project, and the owner's own task list.

The Overview page keeps the earlier monitor: today, tasks and a small isometric map where each machine is an island and each agent session a blob at its desk.

Success: the user opens Overview instead of asking agents "where are we at?", and acts on what needs them first.

## Positioning

Overview wraps the agents the user already has; it does not replace them. It launches the agent's own CLI in a terminal, reads state from the agent's own hooks, terminal title and transcript, and resumes with the agent's own resume. Nothing is installed on remote machines and the owner's agent settings stay untouched.

It stays light on purpose. It does not make worktrees, open pull requests, answer approval prompts or run agents unattended: the heavy lifting stays with the agents and the owner.

## Operating Context

- Used as a full window through the day: the sidebar lists Overview, Tasks and the projects, each with its sessions; a project opens as tabs of its terminals and agents.
- Machines: this computer plus hosts from `~/.ssh/config`, checked before they are added and pinged every 30 s.
- Sessions outlive the app: each is held by a small holder process that keeps its terminal and screen.

## Capabilities and Constraints

- Session states: working, needs you (waiting on a permission or a question), done, failed, ended.
- The owner types into sessions; Overview never answers for them. Sending a task to a running agent is the owner's explicit action.
- Tasks are written only by the owner (decided 2026-11-24, after model-kept tasks went stale).
- Summaries and journey lines come from an OpenAI-compatible endpoint (OpenRouter today); secrets are redacted first and the key lives in the keychain.
- Undecided: the final product name ("Overview" is a working name).

## Brand Commitments

- Working name: Overview.
- The look is Signal (`../signal`): monochrome, quiet, not AI-generated looking. The owner rejected the first prototype as "vibe coded". The map is an isometric pixel world, not a side-view cross-section (owner's request, 2026-11-05).

## Evidence on Hand

- Real project names on this Mac: gramly, overview, culture, jb-site, flow, monotub, live-cam, wrap-up-your-day, ugc-hub.
- Sample data in the app and prototypes must say it is sample data.

## Product Principles

1. Attention first: whatever needs the user is findable in under two seconds, in the sidebar, the tabs and the map.
2. The map is a view, the list is the truth: every blob has a matching text row.
3. Wrap, don't take over: the agent does the work, the owner decides; Overview never acts for either.
4. Local first: no account, no cloud backend; only redacted text goes to the summaries endpoint.
5. Calm by default: motion and colour are spent on state changes, not decoration.
