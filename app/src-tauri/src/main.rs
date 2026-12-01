// Overview app: starts coding-agent sessions, keeps each one alive in a holder of its own (the same executable in
// holder mode, see `overview_core::hold`), shows their terminals, and summarizes where each project stands.
// Every action takes a session id that Overview created, so the page can never pass a path or a command to run.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::Engine;
use overview_core::hold;
use overview_core::journey::{Journey, Step};
use overview_core::machines::{self, LOCAL};
use overview_core::model::State;
use overview_core::owned::{self, Launcher, Owned, Project};
use overview_core::summary::{self, Endpoint, Summary};
use overview_core::tasks::{Book, Task, PRIORITIES};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::Manager;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
fn hostname() -> String {
    static NAME: OnceLock<String> = OnceLock::new();
    NAME.get_or_init(|| {
        overview_core::procs::program("hostname")
            .arg("-s")
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|h| !h.is_empty())
            .unwrap_or_else(|| "this computer".into())
    })
    .clone()
}

fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default()
}

/* ---------------- app data: small JSON files and the sessions folder ---------------- */
fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}
fn sessions_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let d = data_dir(app)?.join("sessions");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}
fn load<T: for<'a> Deserialize<'a> + Default>(app: &tauri::AppHandle, name: &str) -> T {
    data_dir(app)
        .map(|d| overview_core::store::read(&d.join(name)))
        .unwrap_or_default()
}
fn store<T: Serialize>(app: &tauri::AppHandle, name: &str, v: &T) -> Result<(), String> {
    overview_core::store::write(&data_dir(app)?.join(name), v)
}

/* ---------------- starting holders ---------------- */
/// The owner's PATH as their login shell sets it: an app opened from the desktop gets a bare PATH that may not
/// reach `claude` or `codex` (installed under ~/.local/bin, Homebrew, npm...).
fn user_path() -> Option<String> {
    static PATH: OnceLock<Option<String>> = OnceLock::new();
    PATH.get_or_init(|| {
        let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty())?;
        let out = overview_core::procs::program(&shell)
            .args(["-lic", "printf '\\n%s' \"$PATH\""])
            .stdin(std::process::Stdio::null())
            .output()
            .ok()?;
        // an interactive shell may print a greeting first: the PATH is the last line
        let text = String::from_utf8_lossy(&out.stdout);
        text.lines()
            .last()
            .map(str::to_string)
            .filter(|p| !p.is_empty())
    })
    .clone()
}

/// The holder runs this executable. An AppImage runs from a mount that goes away when its process ends, so a holder
/// starts the AppImage itself and gets a mount of its own.
fn launcher() -> Result<Launcher, String> {
    let exe = match std::env::var_os("APPIMAGE") {
        Some(a) => PathBuf::from(a),
        None => std::env::current_exe().map_err(|e| e.to_string())?,
    };
    Ok(Launcher {
        exe,
        path: user_path(),
    })
}

/* ---------------- what the page sees ---------------- */
#[derive(Serialize)]
struct View {
    id: String,
    /// "terminal", or the agent.
    agent: String,
    /// The project's id.
    project: String,
    started: u64,
    /// Its terminal can be opened.
    live: bool,
    /// "new" (started, nothing written yet), or the transcript's state: run, wait, done, err, idle.
    state: String,
    title: Option<String>,
    branch: Option<String>,
    waiting_on: Option<String>,
    last_prompt: Option<String>,
    last_reply: Option<String>,
    updated: u64,
    summary: Option<Summary>,
}

fn state_name(s: State) -> String {
    format!("{s:?}").to_lowercase()
}

fn view(o: Owned, summaries: &BTreeMap<String, Cached>) -> View {
    let s = o.session;
    View {
        project: o.meta.project,
        state: match &s {
            Some(s) => state_name(s.state),
            None if o.live && o.signal.is_some() => state_name(o.signal.unwrap()),
            // read from its screen: it was summarized only once the screen stood still, so it is waiting for you
            None if o.live && drawing(&o.meta.id) => "run".into(),
            None if o.live && summaries.contains_key(&o.meta.id) => "done".into(),
            None if o.live => "new".into(),
            None => "done".into(),
        },
        title: s.as_ref().and_then(|s| s.title.clone()),
        branch: s.as_ref().and_then(|s| s.branch.clone()),
        waiting_on: s.as_ref().and_then(|s| s.waiting_on.clone()),
        last_prompt: s.as_ref().and_then(|s| s.last_prompt.clone()),
        last_reply: s.as_ref().and_then(|s| s.last_reply.clone()),
        updated: s.as_ref().map(|s| s.updated).unwrap_or(o.meta.started),
        summary: summaries.get(&o.meta.id).map(|c| c.summary.clone()),
        id: o.meta.id,
        agent: o.meta.agent,
        started: o.meta.started,
        live: o.live,
    }
}

#[derive(Serialize)]
struct Snapshot {
    version: &'static str,
    /// This computer's short name.
    host: String,
    home: String,
    projects: Vec<Project>,
    sessions: Vec<View>,
    machines: Vec<MachineView>,
    tasks: Vec<Task>,
    /// What each project's sessions did, one line per checkpoint, oldest first.
    journey: Vec<Step>,
    /// Where each project stands, by project id, as the model last said.
    briefs: BTreeMap<String, ProjectBrief>,
    llm: LlmStatus,
    accounts: Vec<Account>,
}

#[tauri::command(async)]
fn sessions(app: tauri::AppHandle) -> Result<Snapshot, String> {
    let root = sessions_dir(&app)?;
    let summaries = cache(&app).lock().unwrap().clone();
    Ok(Snapshot {
        version: VERSION,
        home: home().to_string_lossy().into_owned(),
        host: hostname(),
        projects: load(&app, "projects.json"),
        machines: machine_views(&app),
        tasks: load::<Book>(&app, "tasks.json").normalized().tasks,
        journey: load::<Journey>(&app, "journey.json").steps,
        briefs: load(&app, "briefs.json"),
        sessions: owned::list(&root, &home())
            .into_iter()
            .map(|o| view(o, &summaries))
            .collect(),
        llm: llm_status(&app),
        accounts: accounts(&app),
    })
}

/* ---------------- the owner's actions ---------------- */
/* ---------------- projects: a folder on this computer or on an ssh machine ---------------- */
fn project(app: &tauri::AppHandle, id: &str) -> Result<Project, String> {
    let all: Vec<Project> = load(app, "projects.json");
    all.into_iter()
        .find(|p| p.id == id)
        .ok_or_else(|| "no such project".into())
}

/// The folders in `path` on `machine` ("~" is that machine's home).
#[tauri::command(async)]
fn browse(machine: String, path: String) -> Result<machines::Listing, String> {
    machines::browse(&machine, &path)
}

/* ---------------- machines: the owner's other computers, reached over their ssh ---------------- */
#[derive(Serialize, Deserialize, Clone)]
struct MachineCfg {
    alias: String,
    #[serde(default)]
    name: String,
}

#[derive(Serialize, Clone)]
struct MachineView {
    alias: String,
    name: String,
    /// "connecting", "connected" or "offline".
    status: String,
    error: Option<String>,
    latency_ms: u64,
}

/// What the last ping of a machine said: (connected, latency in ms, error).
type Ping = (bool, u64, Option<String>);
fn pings() -> &'static Mutex<HashMap<String, Ping>> {
    static P: OnceLock<Mutex<HashMap<String, Ping>>> = OnceLock::new();
    P.get_or_init(Default::default)
}

fn ping(alias: &str) {
    let t = std::time::Instant::now();
    let r = machines::run(alias, "true\n", Duration::from_secs(10));
    let ms = t.elapsed().as_millis() as u64;
    pings()
        .lock()
        .unwrap()
        .insert(alias.into(), (r.is_ok(), ms, r.err()));
}

fn machine_views(app: &tauri::AppHandle) -> Vec<MachineView> {
    let cfg: Vec<MachineCfg> = load(app, "machines.json");
    let p = pings().lock().unwrap();
    cfg.into_iter()
        .map(|m| {
            let (status, latency_ms, error) = match p.get(&m.alias) {
                None => ("connecting".to_string(), 0, None),
                Some((true, ms, _)) => ("connected".to_string(), *ms, None),
                Some((false, _, e)) => ("offline".to_string(), 0, e.clone()),
            };
            MachineView {
                name: if m.name.is_empty() {
                    m.alias.clone()
                } else {
                    m.name
                },
                alias: m.alias,
                status,
                error,
                latency_ms,
            }
        })
        .collect()
}

/// Every 30 seconds: is each machine reachable, and how fast.
fn pinger(app: tauri::AppHandle) {
    loop {
        let cfg: Vec<MachineCfg> = load(&app, "machines.json");
        for m in cfg {
            ping(&m.alias);
        }
        std::thread::sleep(Duration::from_secs(30));
    }
}

/// This computer and the machines the owner added: where a project can live.
#[tauri::command]
fn machine_list(app: tauri::AppHandle) -> Vec<String> {
    let cfg: Vec<MachineCfg> = load(&app, "machines.json");
    std::iter::once(LOCAL.to_string())
        .chain(cfg.into_iter().map(|m| m.alias))
        .collect()
}

/// The hosts in ~/.ssh/config: (alias, where it points, already added).
#[tauri::command]
fn ssh_hosts(app: tauri::AppHandle) -> Vec<(String, String, bool)> {
    let cfg: Vec<MachineCfg> = load(&app, "machines.json");
    machines::ssh_config_hosts(&home())
        .into_iter()
        .map(|(a, to)| {
            let added = cfg.iter().any(|m| m.alias == a);
            (a, to, added)
        })
        .collect()
}

/// Adds a machine after reaching it once over ssh, so a typo or a missing key is said now, not later.
#[tauri::command(async)]
fn machine_add(app: tauri::AppHandle, alias: String) -> Result<MachineView, String> {
    let alias = alias.trim().to_string();
    if !machines::valid_alias(&alias) || alias == LOCAL {
        return Err(format!("not an ssh destination: {alias}"));
    }
    ping(&alias);
    if let Some((false, _, e)) = pings().lock().unwrap().get(&alias) {
        return Err(format!(
            "could not reach {alias}: {}",
            e.clone().unwrap_or_default()
        ));
    }
    let mut cfg: Vec<MachineCfg> = load(&app, "machines.json");
    if !cfg.iter().any(|m| m.alias == alias) {
        cfg.push(MachineCfg {
            alias: alias.clone(),
            name: String::new(),
        });
        store(&app, "machines.json", &cfg)?;
    }
    machine_views(&app)
        .into_iter()
        .find(|m| m.alias == alias)
        .ok_or_else(|| "not added".into())
}

#[tauri::command]
fn machine_rename(app: tauri::AppHandle, alias: String, name: String) -> Result<(), String> {
    let mut cfg: Vec<MachineCfg> = load(&app, "machines.json");
    let m = cfg
        .iter_mut()
        .find(|m| m.alias == alias)
        .ok_or("no such machine")?;
    m.name = overview_core::model::clip(&name, 40);
    store(&app, "machines.json", &cfg)
}

/// Removes a machine from Overview. Its projects stay listed; nothing changes on the machine.
#[tauri::command]
fn machine_remove(app: tauri::AppHandle, alias: String) -> Result<(), String> {
    let mut cfg: Vec<MachineCfg> = load(&app, "machines.json");
    cfg.retain(|m| m.alias != alias);
    pings().lock().unwrap().remove(&alias);
    store(&app, "machines.json", &cfg)
}

/* ---------------- tasks: the owner's own, from sessions, and suggested by the summaries ---------------- */
/// The task file is changed by commands and by the summarizer: one change at a time.
fn with_tasks<T>(
    app: &tauri::AppHandle,
    change: impl FnOnce(&mut Book) -> Result<T, String>,
) -> Result<T, String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _held = LOCK.lock().unwrap();
    let mut book: Book = load::<Book>(app, "tasks.json").normalized();
    let out = change(&mut book)?;
    store(app, "tasks.json", &book)?;
    Ok(out)
}

#[tauri::command]
fn task_add(
    app: tauri::AppHandle,
    title: String,
    project: Option<String>,
    session: Option<String>,
    priority: Option<String>,
) -> Result<Task, String> {
    let id = owned::new_id().map_err(|e| e.to_string())?;
    let priority = priority.unwrap_or_else(|| "normal".into());
    with_tasks(&app, |b| {
        b.add(id, &title, project, session, &priority, now_ms())
    })
}

#[tauri::command]
fn task_done(app: tauri::AppHandle, id: String, done: bool) -> Result<(), String> {
    with_tasks(&app, |b| b.set_done(&id, done, now_ms()))
}

#[tauri::command]
fn task_priority(app: tauri::AppHandle, id: String, priority: String) -> Result<(), String> {
    with_tasks(&app, |b| b.set_priority(&id, &priority))
}

/// The priorities a task can have, lowest first.
#[tauri::command]
fn task_priorities() -> Vec<&'static str> {
    PRIORITIES.to_vec()
}

/// Hands a task to a running agent: types it into the agent's terminal and submits it. The agent's next summary
/// closes the task once it says the work is done.
#[tauri::command(async)]
fn task_send(app: tauri::AppHandle, id: String, session: String) -> Result<(), String> {
    let root = sessions_dir(&app)?;
    let agent = owned::list(&root, &home())
        .into_iter()
        .find(|o| o.meta.id == session)
        .ok_or("no such session")?;
    if !agent.live || agent.meta.agent == owned::TERMINAL {
        return Err("send it to a running agent".into());
    }
    let task = load::<Book>(&app, "tasks.json")
        .normalized()
        .tasks
        .into_iter()
        .find(|t| t.id == id)
        .ok_or("no such task")?;
    if task.done_at.is_some() {
        return Err("this task is already done".into());
    }
    let text = format!(
        "{} (a task from my list in Overview: do it, then tell me it is done)",
        task.title
    );
    type_into(&root, &session, &text)?;
    with_tasks(&app, |b| b.mark_sent(&id, &session, now_ms()).map(|_| ()))
}

/// Types `text` into a session and presses Enter: through its open terminal, or a connection of its own.
fn type_into(root: &std::path::Path, id: &str, text: &str) -> Result<(), String> {
    let keys = |text: &[u8]| hold::frame(hold::INPUT, text);
    // Enter apart from the text: an agent's prompt reads a burst of characters with an Enter in it as a paste
    let pause = || std::thread::sleep(Duration::from_millis(150));
    if attached().lock().unwrap().contains_key(id) {
        send(id, &keys(text.as_bytes()))?;
        pause();
        return send(id, &keys(b"\r"));
    }
    let mut c = owned::connect(root, id)?;
    c.write_all(&keys(text.as_bytes()))
        .map_err(|e| e.to_string())?;
    pause();
    c.write_all(&keys(b"\r")).map_err(|e| e.to_string())
}

#[tauri::command]
fn task_remove(app: tauri::AppHandle, id: String) -> Result<(), String> {
    with_tasks(&app, |b| b.remove(&id))
}

/// The agents installed on `machine`, asked once per run of the app.
#[tauri::command(async)]
fn agents(machine: String) -> Result<Vec<String>, String> {
    static FOUND: OnceLock<Mutex<HashMap<String, Vec<String>>>> = OnceLock::new();
    let found = FOUND.get_or_init(Default::default);
    if let Some(a) = found.lock().unwrap().get(&machine) {
        return Ok(a.clone());
    }
    let a = machines::agents(&machine)?;
    found.lock().unwrap().insert(machine, a.clone());
    Ok(a)
}

/// Adds the folder (or returns the project it already is) after checking it exists there.
#[tauri::command(async)]
fn project_add(app: tauri::AppHandle, machine: String, path: String) -> Result<Project, String> {
    let path = machines::browse(&machine, &path)?.path;
    let name = path
        .rsplit('/')
        .find(|x| !x.is_empty())
        .unwrap_or("/")
        .to_string();
    insert_project(&app, machine, path, name)
}

/// Adds a git worktree for `branch` beside a project's checkout and makes it a project of its own.
#[tauri::command(async)]
fn worktree_add(app: tauri::AppHandle, id: String, branch: String) -> Result<Project, String> {
    let p = project(&app, &id)?;
    let path = machines::add_worktree(&p.machine, &p.path, branch.trim())?;
    insert_project(
        &app,
        p.machine,
        path,
        format!("{} · {}", p.name, branch.trim()),
    )
}

/// The project at `path` on `machine`: the one already there, or a new one named `name`.
fn insert_project(
    app: &tauri::AppHandle,
    machine: String,
    path: String,
    name: String,
) -> Result<Project, String> {
    let mut all: Vec<Project> = load(app, "projects.json");
    if let Some(p) = all.iter().find(|p| p.machine == machine && p.path == path) {
        return Ok(p.clone());
    }
    let p = Project {
        id: owned::new_id().map_err(|e| e.to_string())?,
        name,
        machine,
        path,
    };
    all.push(p.clone());
    store(app, "projects.json", &all)?;
    Ok(p)
}

/// Adds every Orca repository on this computer that is not a project yet. Returns how many were added.
#[tauri::command(async)]
fn project_import_orca(app: tauri::AppHandle) -> Result<usize, String> {
    let repos = overview_core::orca::repos(&home())?;
    let mut all: Vec<Project> = load(&app, "projects.json");
    let before = all.len();
    for repo in repos {
        if all
            .iter()
            .any(|p| p.machine == LOCAL && p.path == repo.path)
        {
            continue;
        }
        all.push(Project {
            id: owned::new_id().map_err(|e| e.to_string())?,
            name: repo.name,
            machine: LOCAL.into(),
            path: repo.path,
        });
    }
    let added = all.len() - before;
    if added > 0 {
        store(&app, "projects.json", &all)?;
    }
    Ok(added)
}

/// Removes a project and forgets its ended sessions. Refused while one of its sessions runs.
#[tauri::command(async)]
fn project_remove(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let root = sessions_dir(&app)?;
    let mine: Vec<Owned> = owned::list(&root, &home())
        .into_iter()
        .filter(|o| o.meta.project == id)
        .collect();
    if mine.iter().any(|o| o.live) {
        return Err("end its sessions first".into());
    }
    for o in mine {
        owned::forget(&root, &o.meta.id)?;
    }
    with_journey(&app, |j| j.forget(&id))?;
    let mut all: Vec<Project> = load(&app, "projects.json");
    all.retain(|p| p.id != id);
    store(&app, "projects.json", &all)
}

/// Renames a project (its display name; the folder stays).
#[tauri::command]
fn project_rename(app: tauri::AppHandle, id: String, name: String) -> Result<(), String> {
    let name = overview_core::model::clip(&name, 60);
    if name.is_empty() {
        return Err("a project needs a name".into());
    }
    let mut all: Vec<Project> = load(&app, "projects.json");
    all.iter_mut()
        .find(|p| p.id == id)
        .ok_or("no such project")?
        .name = name;
    store(&app, "projects.json", &all)
}

/// Where a project stands, as the model last said it.
#[derive(Serialize, Deserialize, Clone, Default)]
struct ProjectBrief {
    summary: String,
    /// Unix milliseconds.
    at: u64,
}

/// What the model gets about a project: each agent session's summary, or the redacted end of its transcript.
/// A session the project context names by code (S1, S2…), so the model's journey lines can be traced back to it.
struct Named {
    session: String,
    state: String,
}

/// What each agent session of a project did, for the model: by code, with its state, what it did (its summary, the
/// end of its transcript, or its terminal screen) and the last lines of its journey. Redacted.
fn project_context(
    app: &tauri::AppHandle,
    id: &str,
    journey: &Journey,
) -> Result<(String, Vec<Named>), String> {
    let summaries = cache(app).lock().unwrap().clone();
    let mut named = Vec::new();
    let mut parts = Vec::new();
    for o in owned::list(&sessions_dir(app)?, &home())
        .into_iter()
        .filter(|o| o.meta.project == id && o.meta.agent != owned::TERMINAL)
        .take(8)
    {
        // a summary older than the transcript misses the turn that just ended (the one auto-analyze runs for),
        // so the transcript's end speaks instead
        let current = summaries
            .get(&o.meta.id)
            .filter(|c| o.session.as_ref().is_none_or(|s| c.updated >= s.updated));
        let did = match (current, &o.session) {
            (Some(c), _) => Some(format!(
                "{}. Done: {} Left: {} Needs: {} Next: {}",
                c.summary.title, c.summary.done, c.summary.left, c.summary.needs, c.summary.next
            )),
            (None, Some(s)) => {
                let tail = summary::excerpt(std::path::Path::new(&s.path), s.agent);
                let tail: String = tail
                    .chars()
                    .rev()
                    .take(3000)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                (!tail.is_empty()).then(|| format!("end of its transcript:\n{tail}"))
            }
            (None, None) => {
                screen_text(app, &o).map(|t| format!("its terminal screen (no transcript):\n{t}"))
            }
        };
        let Some(did) = did else { continue };
        let state = match (&o.session, o.live) {
            (Some(s), _) => state_name(s.state),
            (None, true) => "run".into(),
            (None, false) => "done".into(),
        };
        let tail = journey.tail(&o.meta.id, 3);
        let code = format!("S{}", named.len() + 1);
        parts.push(format!(
            "{code} ({}, {}, {state}): {did}\nIts journey so far: {}",
            o.meta.agent,
            if o.live { "running" } else { "ended" },
            if tail.is_empty() {
                "(nothing yet)".to_string()
            } else {
                tail.join(" / ")
            }
        ));
        named.push(Named {
            session: o.meta.id.clone(),
            state,
        });
    }
    if parts.is_empty() {
        return Err("no agent in this project has done anything yet".into());
    }
    Ok((summary::redact(&parts.join("\n\n")), named))
}

/// Asks the model where the project stands and what each session did since its last journey line (✦ analyze): the
/// project's summary is replaced, its journey grows. Returns the summary and how many lines were added.
fn brief_project(app: &tauri::AppHandle, id: &str) -> Result<(String, usize), String> {
    let p = project(app, id)?;
    let settings: Settings = load(app, "settings.json");
    if settings.never_send.contains(&p.name) {
        return Err(format!("{} is set to never leave this computer", p.name));
    }
    let k = key().ok_or("no OpenRouter key yet: add it in Settings")?;
    let (context, named) = project_context(app, id, &load::<Journey>(app, "journey.json"))?;
    let brief = summary::project_brief(&settings.endpoint, &k, &p.name, &context)?;
    let mut briefs: BTreeMap<String, ProjectBrief> = load(app, "briefs.json");
    briefs.insert(
        id.into(),
        ProjectBrief {
            summary: brief.summary.clone(),
            at: now_ms(),
        },
    );
    store(app, "briefs.json", &briefs)?;
    let added = with_journey(app, |j| {
        brief
            .steps
            .iter()
            .filter_map(|(code, line)| {
                let n: usize = code.strip_prefix('S')?.parse().ok()?;
                named.get(n.checked_sub(1)?).map(|s| (s, line))
            })
            .filter(|(s, line)| {
                j.add(Step {
                    project: id.into(),
                    session: s.session.clone(),
                    line: (*line).clone(),
                    state: s.state.clone(),
                    at: now_ms(),
                })
            })
            .count()
    })?;
    Ok((brief.summary, added))
}

/// Changes the journey under a lock: analyses of two projects can end together.
fn with_journey<T>(
    app: &tauri::AppHandle,
    change: impl FnOnce(&mut Journey) -> T,
) -> Result<T, String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _held = LOCK.lock().unwrap();
    let mut journey: Journey = load(app, "journey.json");
    let out = change(&mut journey);
    store(app, "journey.json", &journey)?;
    Ok(out)
}

#[derive(Serialize)]
struct Analysis {
    summary: String,
    /// New journey lines.
    steps: usize,
}

/// The owner's "analyze": a fresh summary of the project, and the journey lines for what its sessions did since.
#[tauri::command(async)]
fn project_analyze(app: tauri::AppHandle, id: String) -> Result<Analysis, String> {
    let (summary, steps) = brief_project(&app, &id)?;
    Ok(Analysis { summary, steps })
}

/// Opens a project's folder in the file manager. Only a folder on this computer: an ssh project's is on its machine.
#[tauri::command(async)]
fn project_reveal(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let p = project(&app, &id)?;
    if p.machine != "local" {
        return Err(format!("its folder is on {}", p.machine));
    }
    if !std::path::Path::new(&p.path).is_dir() {
        return Err(format!("{} is not on this computer any more", p.path));
    }
    open_externally(&p.path)
}

/// Opens a web link from a terminal in the default browser. Only http and https: anything else a program prints
/// (file:, javascript:, a custom scheme) is not followed.
#[tauri::command(async)]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("only web links open from here".into());
    }
    open_externally(&url)
}

/// A desktop notification through the system's own tool, so the app needs no notification library or permission
/// prompt: libnotify's `notify-send` on Linux, `osascript` on macOS.
#[tauri::command(async)]
fn notify(title: String, body: String) -> Result<(), String> {
    let mut cmd = if cfg!(target_os = "macos") {
        let mut c = overview_core::procs::program("osascript");
        c.args([
            "-e",
            &format!(
                "display notification {} with title {}",
                applescript_text(&body),
                applescript_text(&title)
            ),
        ]);
        c
    } else {
        let mut c = overview_core::procs::program("notify-send");
        c.args(["--app-name=Overview", "--", &title, &body]);
        c
    };
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Saves a pasted image where an agent can read it and returns its path: Claude Code attaches an image it is given the
/// path of. Only PNG, JPEG, GIF and WebP up to 20 MB; kept in the app's data for a week.
#[tauri::command(async)]
fn paste_image(app: tauri::AppHandle, data: String) -> Result<String, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| e.to_string())?;
    save_image(&app, &bytes)
}

fn save_image(app: &tauri::AppHandle, bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > 20 * 1024 * 1024 {
        return Err("images up to 20 MB".into());
    }
    let ext = image_kind(bytes).ok_or("only PNG, JPEG, GIF or WebP images")?;
    let dir = data_dir(app)?.join("pasted");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let week = std::time::Duration::from_secs(7 * 86_400);
    for old in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let stale = old
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > week);
        if stale {
            let _ = std::fs::remove_file(old.path());
        }
    }
    let path = dir.join(format!(
        "{}.{ext}",
        owned::new_id().map_err(|e| e.to_string())?
    ));
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// What Ctrl+Shift+V puts into a terminal. The page cannot read the clipboard itself: WebKitGTK refuses its
/// Clipboard API (NotAllowedError, measured 2026-12-01), so it is read here with the system's own tools.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Pasted {
    Text { text: String },
    Image { path: String },
    Empty,
}

/// Text when the clipboard holds any; otherwise an image, saved and given as its path.
#[tauri::command(async)]
fn clipboard_paste(app: tauri::AppHandle) -> Result<Pasted, String> {
    let text = clipboard(ClipKind::Text).unwrap_or_default();
    if !text.is_empty() {
        return Ok(Pasted::Text {
            text: String::from_utf8_lossy(&text).into_owned(),
        });
    }
    match clipboard(ClipKind::Png) {
        Some(png) if !png.is_empty() => Ok(Pasted::Image {
            path: save_image(&app, &png)?,
        }),
        _ => Ok(Pasted::Empty),
    }
}

enum ClipKind {
    Text,
    Png,
}

/// One kind of the clipboard's content, through `wl-paste` (Wayland), `xclip` (X11) or `pbpaste`/`osascript`
/// (macOS). None when the clipboard holds none of it or the tool is missing.
fn clipboard(kind: ClipKind) -> Option<Vec<u8>> {
    let (tool, args): (&str, Vec<&str>) = if cfg!(target_os = "macos") {
        match kind {
            ClipKind::Text => ("pbpaste", vec![]),
            ClipKind::Png => ("osascript", vec!["-e", "the clipboard as «class PNGf»"]),
        }
    } else if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        match kind {
            ClipKind::Text => ("wl-paste", vec!["--no-newline", "--type", "text"]),
            ClipKind::Png => ("wl-paste", vec!["--type", "image/png"]),
        }
    } else {
        match kind {
            ClipKind::Text => (
                "xclip",
                vec!["-selection", "clipboard", "-t", "UTF8_STRING", "-o"],
            ),
            ClipKind::Png => (
                "xclip",
                vec!["-selection", "clipboard", "-t", "image/png", "-o"],
            ),
        }
    };
    let out = overview_core::procs::program(tool)
        .args(&args)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    match kind {
        ClipKind::Png if cfg!(target_os = "macos") => {
            applescript_data(String::from_utf8_lossy(&out.stdout).trim())
        }
        _ => Some(out.stdout),
    }
}

/// The bytes in AppleScript's `«data PNGf89504E47…»`.
fn applescript_data(s: &str) -> Option<Vec<u8>> {
    let hex = s.strip_prefix("«data PNGf")?.strip_suffix('»')?;
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(hex.get(i..i + 2)?, 16).ok())
        .collect()
}

/// An image's kind by its first bytes, never by what the page says it is.
fn image_kind(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => Some("png"),
        [0xFF, 0xD8, 0xFF, ..] => Some("jpg"),
        [b'G', b'I', b'F', b'8', ..] => Some("gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("webp"),
        _ => None,
    }
}

/// An AppleScript string literal: the body can hold a model's summary, which must not end the string early.
fn applescript_text(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Hands a folder or a link to the desktop's own opener (file manager, browser).
fn open_externally(target: &str) -> Result<(), String> {
    let opener = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    let mut child = overview_core::procs::program(opener)
        .arg(target)
        .spawn()
        .map_err(|e| e.to_string())?;
    // the opener exits once it has handed the target over; waited on so it does not linger as a zombie
    std::thread::spawn(move || child.wait());
    Ok(())
}

#[tauri::command(async)]
fn start(
    app: tauri::AppHandle,
    project_id: String,
    agent: String,
    account: Option<String>,
) -> Result<String, String> {
    let p = project(&app, &project_id)?;
    let folder = match account {
        Some(id) => {
            let a = accounts(&app)
                .into_iter()
                .find(|a| a.id == id && a.agent == agent)
                .ok_or("no such account")?;
            Some(account_folder(&app, &a.id)?)
        }
        None => None,
    };
    Ok(launcher()?
        .start(&sessions_dir(&app)?, &p, &agent, folder.as_deref())?
        .id)
}

/* ---------------- accounts: an agent's own config folder, so one agent can run as several logins ---------------- */
/// One login for an agent. Overview keeps its folder and points the agent at it; it never reads what the agent keeps
/// there (the login itself is the agent's).
#[derive(Serialize, Deserialize, Clone)]
struct Account {
    id: String,
    agent: String,
    name: String,
}
fn accounts(app: &tauri::AppHandle) -> Vec<Account> {
    load(app, "accounts.json")
}
fn account_folder(app: &tauri::AppHandle, id: &str) -> Result<PathBuf, String> {
    if !owned::valid_id(id) {
        return Err(format!("not an account id: {id}"));
    }
    let d = data_dir(app)?.join("accounts").join(id);
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

/// Adds an account for Claude Code or Codex. Its agent asks to log in the first time a session starts with it.
#[tauri::command(async)]
fn account_add(app: tauri::AppHandle, agent: String, name: String) -> Result<Account, String> {
    if agent != "claude" && agent != "codex" {
        return Err("accounts are for Claude Code and Codex".into());
    }
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("name the account".into());
    }
    let mut all = accounts(&app);
    if all.iter().any(|a| a.agent == agent && a.name == name) {
        return Err(format!("{name} already exists"));
    }
    let a = Account {
        id: owned::new_id().map_err(|e| e.to_string())?,
        agent,
        name,
    };
    account_folder(&app, &a.id)?;
    all.push(a.clone());
    store(&app, "accounts.json", &all)?;
    Ok(a)
}

/// Forgets an account. Its folder, and the login in it, stay on disk: removing a name never logs anyone out.
#[tauri::command(async)]
fn account_remove(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let all: Vec<Account> = accounts(&app).into_iter().filter(|a| a.id != id).collect();
    store(&app, "accounts.json", &all)
}

#[tauri::command(async)]
fn resume(app: tauri::AppHandle, id: String) -> Result<(), String> {
    launcher()?.resume(&sessions_dir(&app)?, &id)
}

/// Closes a session's tab: ends it if it still runs, then forgets it.
#[tauri::command(async)]
fn close(app: tauri::AppHandle, id: String) -> Result<(), String> {
    detach(&id);
    cache(&app).lock().unwrap().remove(&id);
    owned::close(&sessions_dir(&app)?, &id)
}

#[tauri::command(async)]
fn forget(app: tauri::AppHandle, id: String) -> Result<(), String> {
    detach(&id);
    cache(&app).lock().unwrap().remove(&id);
    owned::forget(&sessions_dir(&app)?, &id)
}

/// The open terminals: what the page types goes to the holder through these.
fn attached() -> &'static Mutex<HashMap<String, UnixStream>> {
    static A: OnceLock<Mutex<HashMap<String, UnixStream>>> = OnceLock::new();
    A.get_or_init(Default::default)
}
/// The screen of every open terminal, kept from its output (`hold::Mirror`).
fn mirrors() -> &'static Mutex<HashMap<String, hold::Mirror>> {
    static M: OnceLock<Mutex<HashMap<String, hold::Mirror>>> = OnceLock::new();
    M.get_or_init(Default::default)
}
/// What a running session shows, as text: from its open terminal, or by peeking when no terminal shows it.
fn screen_text(app: &tauri::AppHandle, o: &Owned) -> Option<String> {
    if !o.live {
        return None;
    }
    if let Some(m) = mirrors().lock().unwrap().get(&o.meta.id) {
        return Some(m.text()).filter(|t| !t.is_empty());
    }
    if attached().lock().unwrap().contains_key(&o.meta.id) {
        return None;
    }
    hold::peek(&sessions_dir(app).ok()?.join(&o.meta.id))
}
fn detach(id: &str) {
    mirrors().lock().unwrap().remove(id);
    if let Some(s) = attached().lock().unwrap().remove(id) {
        let _ = s.shutdown(std::net::Shutdown::Both);
    }
}
fn send(id: &str, bytes: &[u8]) -> Result<(), String> {
    let mut a = attached().lock().unwrap();
    let s = a.get_mut(id).ok_or("the terminal is not open")?;
    s.write_all(bytes).map_err(|e| e.to_string())
}

/// Opens a session's terminal: its output streams to `on_output` as `{data: base64}`, then `{end: true}`.
#[tauri::command(async)]
fn attach(
    app: tauri::AppHandle,
    id: String,
    on_output: Channel<serde_json::Value>,
) -> Result<(), String> {
    detach(&id);
    let stream = owned::connect(&sessions_dir(&app)?, &id)?;
    let mut reader = stream.try_clone().map_err(|e| e.to_string())?;
    attached().lock().unwrap().insert(id.clone(), stream);
    mirrors()
        .lock()
        .unwrap()
        .insert(id.clone(), hold::Mirror::new(120, 40));
    std::thread::spawn(move || {
        let b64 = base64::engine::general_purpose::STANDARD;
        let mut buf = [0u8; 32 * 1024];
        while let Ok(n) = reader.read(&mut buf) {
            if let Some(m) = mirrors().lock().unwrap().get_mut(&id) {
                m.feed(&buf[..n]);
            }
            if n == 0
                || on_output
                    .send(json!({ "data": b64.encode(&buf[..n]) }))
                    .is_err()
            {
                break;
            }
        }
        let _ = on_output.send(json!({ "end": true }));
    });
    Ok(())
}

#[tauri::command]
fn input(id: String, data: String) -> Result<(), String> {
    send(
        &id,
        &overview_core::hold::frame(overview_core::hold::INPUT, data.as_bytes()),
    )
}

#[tauri::command]
fn resize(id: String, cols: u16, rows: u16) -> Result<(), String> {
    if let Some(m) = mirrors().lock().unwrap().get_mut(&id) {
        m.resize(cols, rows);
    }
    send(&id, &overview_core::hold::resize_frame(cols, rows))
}

/// Ends the agent (the holder kills it and records its exit), whether or not its terminal is open.
#[tauri::command(async)]
fn stop(app: tauri::AppHandle, id: String) -> Result<(), String> {
    if owned::end(&sessions_dir(&app)?, &id)? {
        Ok(())
    } else {
        Err("the session did not end".into())
    }
}

/* ---------------- summaries: a background worker, a cache, and the settings ---------------- */
#[derive(Serialize, Clone, Default)]
struct LlmStatus {
    model: String,
    base_url: String,
    /// A key is in the keychain.
    has_key: bool,
    error: Option<String>,
    pending: usize,
}

fn llm_status(app: &tauri::AppHandle) -> LlmStatus {
    let settings: Settings = load(app, "settings.json");
    let s = status().lock().unwrap().clone();
    LlmStatus {
        model: settings.endpoint.model,
        base_url: settings.endpoint.base_url,
        has_key: key().is_some(),
        ..s
    }
}

/// The key, read from the keychain at most once a minute (each read starts a program).
type KeyCache = Mutex<Option<(std::time::Instant, Option<String>)>>;
static KEY: KeyCache = Mutex::new(None);
fn key() -> Option<String> {
    let mut k = KEY.lock().unwrap();
    if let Some((at, v)) = k.as_ref() {
        if at.elapsed() < Duration::from_secs(60) {
            return v.clone();
        }
    }
    let v = summary::key_from_keychain("openrouter");
    *k = Some((std::time::Instant::now(), v.clone()));
    v
}
fn reset_key() {
    *KEY.lock().unwrap() = None;
}

/// Saves the endpoint and model, and the key when one is given (it goes to the keychain, never to a file).
#[tauri::command(async)]
fn llm_save(
    app: tauri::AppHandle,
    base_url: String,
    model: String,
    key_text: Option<String>,
) -> Result<(), String> {
    let base_url = base_url.trim().trim_end_matches('/').to_string();
    if !(base_url.starts_with("https://")
        || base_url.starts_with("http://localhost")
        || base_url.starts_with("http://127.0.0.1"))
    {
        return Err("the endpoint must be https (or a local server)".into());
    }
    if model.trim().is_empty() {
        return Err("name a model".into());
    }
    let endpoint = Endpoint {
        base_url,
        model: model.trim().into(),
    };
    // a new key is kept only once the endpoint has answered with it
    if let Some(k) = key_text
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
    {
        summary::check(&endpoint, &k)?;
        summary::key_to_keychain("openrouter", &k)?;
    }
    let mut settings: Settings = load(&app, "settings.json");
    settings.endpoint = endpoint;
    store(&app, "settings.json", &settings)?;
    reset_key();
    status().lock().unwrap().error = None;
    Ok(())
}

/// Tries the endpoint with the saved key and model.
#[tauri::command(async)]
fn llm_test(app: tauri::AppHandle) -> Result<(), String> {
    let settings: Settings = load(&app, "settings.json");
    let k = key().ok_or("no key yet: paste your OpenRouter key and save")?;
    summary::check(&settings.endpoint, &k)
}

#[derive(Serialize, Deserialize, Clone)]
struct Cached {
    updated: u64,
    /// For an agent without a transcript: a hash of the screen the summary was made from.
    #[serde(default)]
    screen: u64,
    state: String,
    summary: Summary,
}
fn cache(app: &tauri::AppHandle) -> &'static Mutex<BTreeMap<String, Cached>> {
    static C: OnceLock<Mutex<BTreeMap<String, Cached>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(load(app, "summaries.json")))
}
fn status() -> &'static Mutex<LlmStatus> {
    static S: OnceLock<Mutex<LlmStatus>> = OnceLock::new();
    S.get_or_init(Default::default)
}

/// The owner's settings (app data `settings.json`): which endpoint and model, and projects whose transcripts never leave.
#[derive(Serialize, Deserialize, Default)]
struct Settings {
    #[serde(default)]
    endpoint: Endpoint,
    #[serde(default)]
    never_send: Vec<String>,
}

/// What the summarizer reads for a session.
enum Source {
    Transcript(Box<overview_core::model::Session>),
    /// An agent that keeps no transcript: its terminal screen, and that screen's hash.
    Screen {
        text: String,
        hash: u64,
    },
}
fn hash_of(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    h.finish()
}
/// Each transcript-less session's screen as the summarizer last saw it: its hash, since when it shows that, and
/// whether it ever changed while watched.
type Seen = Mutex<HashMap<String, (u64, std::time::Instant, bool)>>;
fn seen() -> &'static Seen {
    static S: OnceLock<Seen> = OnceLock::new();
    S.get_or_init(Default::default)
}
/// A screen has settled when it has shown the same thing for 45 s (the agent stopped drawing: it is done or waits).
fn settled(id: &str, hash: u64) -> bool {
    let mut seen = seen().lock().unwrap();
    let e = seen
        .entry(id.to_string())
        .or_insert((hash, std::time::Instant::now(), false));
    if e.0 != hash {
        *e = (hash, std::time::Instant::now(), true);
    }
    e.1.elapsed() >= Duration::from_secs(45)
}
/// A transcript-less agent whose screen changed in the last 45 s is working.
fn drawing(id: &str) -> bool {
    seen()
        .lock()
        .unwrap()
        .get(id)
        .is_some_and(|(_, at, changed)| *changed && at.elapsed() < Duration::from_secs(45))
}
/// The end of a screen, redacted, as the model reads it.
fn screen_excerpt(text: &str) -> String {
    let tail: Vec<char> = text.chars().collect();
    let tail: String = tail[tail.len().saturating_sub(6000)..].iter().collect();
    summary::redact(&tail)
}

/// Every 20 seconds: summarize the sessions whose transcript changed since their last summary and have settled
/// (quiet for 45 s, or a new state), a few at a time.
fn summarizer(app: tauri::AppHandle) {
    loop {
        let settings: Settings = load(&app, "settings.json");
        status().lock().unwrap().model = settings.endpoint.model.clone();
        let names: Vec<Project> = load(&app, "projects.json");
        let name_of = |pid: &str| names.iter().find(|p| p.id == pid).map(|p| p.name.clone());
        let todo: Vec<(String, String, Source)> = match sessions_dir(&app) {
            Ok(root) => {
                let c = cache(&app).lock().unwrap().clone();
                owned::list(&root, &home())
                    .into_iter()
                    .filter(|o| o.meta.agent != owned::TERMINAL)
                    .filter(|o| {
                        name_of(&o.meta.project).is_none_or(|n| !settings.never_send.contains(&n))
                    })
                    .filter_map(|o| {
                        let prev = c.get(&o.meta.id);
                        let source = match o.session.clone() {
                            Some(s) => {
                                let changed = prev.is_none_or(|p| {
                                    s.updated > p.updated
                                        && (s.quiet_secs >= 45 || p.state != state_name(s.state))
                                });
                                (changed && !settings.never_send.contains(&s.project))
                                    .then(|| Source::Transcript(Box::new(s)))?
                            }
                            // no transcript: read the screen, once it has stood still and changed since the last summary
                            None => {
                                let text = screen_text(&app, &o)?;
                                let hash = hash_of(&text);
                                (settled(&o.meta.id, hash) && prev.is_none_or(|p| p.screen != hash))
                                    .then_some(Source::Screen { text, hash })?
                            }
                        };
                        Some((o.meta.id, o.meta.project, source))
                    })
                    .collect()
            }
            Err(_) => vec![],
        };
        status().lock().unwrap().pending = todo.len();
        if !todo.is_empty() {
            match key() {
                None => {
                    status().lock().unwrap().error =
                        Some("no OpenRouter key: add it in Settings".into())
                }
                Some(key) => {
                    for (id, project, source) in todo.iter().take(4) {
                        let name = name_of(project).unwrap_or_else(|| project.clone());
                        let (st, excerpt, updated, screen) = match source {
                            Source::Transcript(s) => (
                                state_name(s.state),
                                summary::excerpt(std::path::Path::new(&s.path), s.agent),
                                s.updated,
                                0,
                            ),
                            Source::Screen { text, hash } => (
                                "idle at its prompt (read from its terminal screen: it keeps no transcript)"
                                    .to_string(),
                                screen_excerpt(text),
                                0,
                                *hash,
                            ),
                        };
                        if excerpt.is_empty() {
                            continue;
                        }
                        match summary::summarize(&settings.endpoint, &key, &name, &st, &excerpt) {
                            Ok(sum) => {
                                cache(&app).lock().unwrap().insert(
                                    id.clone(),
                                    Cached {
                                        updated,
                                        screen,
                                        state: st,
                                        summary: sum,
                                    },
                                );
                                status().lock().unwrap().error = None;
                            }
                            Err(e) => {
                                status().lock().unwrap().error = Some(e);
                                break;
                            }
                        }
                    }
                    let snapshot = cache(&app).lock().unwrap().clone();
                    let _ = store(&app, "summaries.json", &snapshot);
                }
            }
        }
        std::thread::sleep(Duration::from_secs(20));
    }
}

fn main() {
    // holder mode: `--hold <session folder> <working folder> -- <agent command...>`
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--hold") {
        let (Some(dir), Some(cwd), Some("--")) =
            (args.get(2), args.get(3), args.get(4).map(String::as_str))
        else {
            std::process::exit(2);
        };
        let argv = &args[5..];
        if argv.is_empty() {
            std::process::exit(2);
        }
        let dir = PathBuf::from(dir);
        if let Err(e) = overview_core::hold::run(&dir, std::path::Path::new(cwd), argv) {
            let _ = std::fs::write(
                overview_core::hold::exit_file(&dir),
                format!("could not start: {e}"),
            );
            std::process::exit(1);
        }
        return;
    }
    tauri::Builder::default()
        .setup(|app| {
            let h = app.handle().clone();
            std::thread::spawn(move || summarizer(h));
            let h = app.handle().clone();
            std::thread::spawn(move || pinger(h));
            // find the owner's PATH now, so the first new session does not wait for their shell
            std::thread::spawn(user_path);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            sessions,
            browse,
            machine_list,
            ssh_hosts,
            machine_add,
            machine_rename,
            machine_remove,
            task_add,
            task_done,
            task_priority,
            task_priorities,
            task_remove,
            llm_save,
            llm_test,
            agents,
            project_add,
            project_import_orca,
            worktree_add,
            account_add,
            account_remove,
            project_remove,
            project_reveal,
            open_url,
            notify,
            paste_image,
            clipboard_paste,
            project_rename,
            project_analyze,
            start,
            resume,
            forget,
            close,
            task_send,
            attach,
            input,
            resize,
            stop
        ])
        .run(tauri::generate_context!())
        .expect("Overview failed to start");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_macos_clipboard_image_is_read_from_its_applescript_form() {
        assert_eq!(
            applescript_data("«data PNGf89504E47»"),
            Some(vec![0x89, b'P', b'N', b'G'])
        );
        assert_eq!(applescript_data("«data PNGf8950Z»"), None);
        assert_eq!(applescript_data("plain text"), None);
    }

    #[test]
    fn a_pasted_image_is_known_by_its_bytes() {
        assert_eq!(image_kind(b"\x89PNG\r\n\x1a\n"), Some("png"));
        assert_eq!(image_kind(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpg"));
        assert_eq!(image_kind(b"GIF89a"), Some("gif"));
        assert_eq!(image_kind(b"RIFF\0\0\0\0WEBPVP8 "), Some("webp"));
        assert_eq!(image_kind(b"#!/bin/sh\nrm -rf /"), None);
        assert_eq!(image_kind(b""), None);
    }

    #[test]
    fn a_notification_cannot_break_out_of_its_applescript_string() {
        assert_eq!(applescript_text("plain"), "\"plain\"");
        assert_eq!(
            applescript_text(r#"say "hi" \ then"#),
            r#""say \"hi\" \\ then""#
        );
        assert_eq!(
            applescript_text("\" & do shell script \"x"),
            r#""\" & do shell script \"x""#
        );
    }
}
