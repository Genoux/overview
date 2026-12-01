//! Overview's own sessions. Each one is a folder under the app's `sessions/` folder: `meta.json` (what was started,
//! where, and which agent transcript it writes) and the holder's `exit`; its socket is `hold::socket`.
//! Overview lists only these: it knows every transcript because it started every agent.
use crate::hold;
use crate::machines::{self, cd_target, sh_quote, LOCAL};
use crate::model::{Session, State};
use crate::sources;
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;

/// What a session runs besides the agents: the owner's own shell.
pub const TERMINAL: &str = "terminal";

/// A folder the owner works in, on this computer or on one of their ssh machines.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Project {
    pub id: String,
    pub name: String,
    /// `machines::LOCAL`, or an ssh destination.
    pub machine: String,
    /// The folder, absolute, on that machine.
    pub path: String,
}

fn local() -> String {
    LOCAL.into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Meta {
    pub id: String,
    /// `TERMINAL`, or one of `machines::AGENTS`.
    pub agent: String,
    /// The project's folder, on its machine.
    pub cwd: String,
    #[serde(default = "local")]
    pub machine: String,
    /// The project's id.
    #[serde(default)]
    pub project: String,
    /// Unix time the session was first started.
    pub started: u64,
    /// The agent's own session id, which resume needs: Overview's id for Claude Code (it is passed at start);
    /// for Codex, read from its transcript once it has one.
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub transcript: Option<String>,
    /// The agent's own config folder when it runs as one of Overview's accounts (`CLAUDE_CONFIG_DIR`,
    /// `CODEX_HOME`); its login and its transcripts live there instead of `~/.claude` or `~/.codex`.
    #[serde(default)]
    pub account: Option<String>,
}

/// A session with what is known about it right now.
#[derive(Debug, Clone)]
pub struct Owned {
    pub meta: Meta,
    /// The holder serves its socket: the agent's terminal can be opened.
    pub live: bool,
    /// What the transcript says, once the agent has written one.
    pub session: Option<Session>,
    /// What the agent last reported itself while it runs: its hooks, or else its terminal title. It wins over the
    /// transcript, which lags behind it.
    pub signal: Option<State>,
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// A random version-4 UUID: Claude Code requires one for `--session-id`.
pub fn new_id() -> std::io::Result<String> {
    let mut b = [0u8; 16];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut b)?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    ))
}

/// Only Overview's own ids name a folder: never a path from the page.
pub fn valid_id(id: &str) -> bool {
    id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}
fn dir_of(root: &Path, id: &str) -> Result<PathBuf, String> {
    if valid_id(id) {
        Ok(root.join(id))
    } else {
        Err(format!("not a session id: {id}"))
    }
}

fn load(dir: &Path) -> Option<Meta> {
    crate::store::read(&dir.join("meta.json"))
}
fn save(dir: &Path, m: &Meta) -> Result<(), String> {
    crate::store::write(&dir.join("meta.json"), m)
}
fn is_live(dir: &Path) -> bool {
    hold::socket(dir).exists() && !hold::exit_file(dir).exists()
}

/// Claude Code's hooks for this one launch (`--settings` adds to the owner's own settings, it changes no file): each
/// reports the agent's state to the holder through the agent's terminal, which is how it also works over ssh.
fn claude_hooks() -> String {
    let hook = |state: &str| {
        serde_json::json!({ "hooks": [{ "type": "command", "command": format!(
            r#"[ -z "$OVERVIEW_TTY" ] || printf '\033]7777;overview;{state}\007' 2>/dev/null > "$OVERVIEW_TTY"; true"#
        ) }] })
    };
    let mut wait = hook("wait");
    wait["matcher"] = "permission_prompt".into();
    serde_json::json!({ "hooks": {
        "UserPromptSubmit": [hook("run")],
        "PreToolUse": [hook("run")],
        "PostToolUse": [hook("run")],
        "Notification": [wait],
        "Stop": [hook("done")],
    } })
    .to_string()
}

/// The agent's own command line: a new session, or the agent's own resume when it has something to resume.
/// Empty for `TERMINAL`: the owner's shell.
fn agent_line(m: &Meta, resume: bool) -> Result<Vec<String>, String> {
    let words = |w: &[&str]| w.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    // a remote transcript is never read, so a remote resume assumes there is one
    let has_transcript = m.transcript.is_some() || m.machine != LOCAL;
    Ok(match (m.agent.as_str(), m.agent_id.as_deref()) {
        (TERMINAL, _) => vec![],
        ("claude", Some(id)) if resume && has_transcript => {
            words(&["claude", "--resume", id, "--settings", &claude_hooks()])
        }
        ("claude", _) => words(&[
            "claude",
            "--session-id",
            &m.id,
            "--settings",
            &claude_hooks(),
        ]),
        ("codex", Some(id)) if resume => words(&["codex", "resume", id]),
        (a, _) if machines::AGENTS.contains(&a) => words(&[a]),
        (other, _) => return Err(format!("unsupported agent: {other}")),
    })
}

/// The command line the holder runs. On this computer, the agent itself (or the owner's login shell). On an ssh
/// machine, `ssh -t` into the project's folder, where the owner's login shell (which sets their PATH) runs the agent.
pub fn argv(m: &Meta, resume: bool) -> Result<Vec<String>, String> {
    let line = agent_line(m, resume)?;
    if m.machine == LOCAL {
        if line.is_empty() {
            let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty());
            return Ok(vec![shell.unwrap_or_else(|| "/bin/sh".into()), "-l".into()]);
        }
        return Ok(line);
    }
    if !machines::valid_alias(&m.machine) {
        return Err(format!("not an ssh destination: {}", m.machine));
    }
    let shell = if line.is_empty() {
        "exec \"${SHELL:-sh}\" -l".to_string()
    } else {
        let quoted: Vec<String> = line.iter().map(|w| sh_quote(w)).collect();
        format!(
            "exec \"${{SHELL:-sh}}\" -lic {}",
            sh_quote(&format!("exec {}", quoted.join(" ")))
        )
    };
    // the hooks of an agent on that machine write to its own terminal there, which ssh carries back to the holder
    let remote = format!(
        r#"cd {} && {{ tty -s && export OVERVIEW_TTY="$(tty)"; {shell}; }}"#,
        cd_target(&m.cwd)
    );
    Ok([
        "ssh",
        "-t",
        "-o",
        "ServerAliveInterval=15",
        "--",
        &m.machine,
        &remote,
    ]
    .map(String::from)
    .to_vec())
}

/// How the app starts a holder: its own executable in holder mode, with a PATH for finding the agent.
pub struct Launcher {
    pub exe: PathBuf,
    pub path: Option<String>,
}

impl Launcher {
    fn spawn(&self, dir: &Path, m: &Meta, resume: bool) -> Result<(), String> {
        let line = argv(m, resume)?;
        // the holder runs here; an ssh session's own folder is on the other machine
        let here = if m.machine == LOCAL {
            PathBuf::from(&m.cwd)
        } else {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| "/".into())
        };
        let _ = std::fs::remove_file(hold::exit_file(dir));
        let _ = std::fs::remove_file(hold::socket(dir));
        let mut cmd = crate::procs::program(&self.exe.to_string_lossy());
        cmd.arg("--hold")
            .arg(dir)
            .arg(&here)
            .arg("--")
            .args(&line)
            .current_dir(&here)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            // its own process group: closing the terminal the app was started from does not end the sessions
            .process_group(0);
        if let Some(p) = &self.path {
            cmd.env("PATH", p);
        }
        if let (Some(folder), Some(variable)) = (&m.account, account_variable(&m.agent)) {
            cmd.env(variable, folder);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("could not start the session: {e}"))?;
        // reap the holder when it ends, so it does not linger as a zombie while the app runs
        std::thread::spawn(move || child.wait());
        // the page shows the session as soon as this returns: wait until the holder serves it (or gave up)
        for _ in 0..250 {
            if let Ok(why) = std::fs::read_to_string(hold::exit_file(dir)) {
                // an agent that ran and quit at once still made a session; a holder that never started did not
                return match why.strip_prefix("could not start: ") {
                    Some(e) => Err(format!("could not start the session: {e}")),
                    None => Ok(()),
                };
            }
            if hold::socket(dir).exists() {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        Err("the session did not start within 5 seconds".into())
    }

    /// Starts `agent` (or `TERMINAL`) in `project` as a new session, as `account` (an agent's config folder) when
    /// given.
    pub fn start(
        &self,
        root: &Path,
        project: &Project,
        agent: &str,
        account: Option<&Path>,
    ) -> Result<Meta, String> {
        if agent != TERMINAL && !machines::AGENTS.contains(&agent) {
            return Err(format!("unsupported agent: {agent}"));
        }
        if account.is_some() && (account_variable(agent).is_none() || project.machine != LOCAL) {
            return Err("accounts are for Claude Code and Codex on this computer".into());
        }
        if project.machine == LOCAL && !Path::new(&project.path).is_dir() {
            return Err(format!("no such folder: {}", project.path));
        }
        let id = new_id().map_err(|e| e.to_string())?;
        let m = Meta {
            agent_id: (agent == "claude").then(|| id.clone()),
            id,
            agent: agent.into(),
            cwd: project.path.clone(),
            machine: project.machine.clone(),
            project: project.id.clone(),
            started: now(),
            transcript: None,
            account: account.map(|a| a.to_string_lossy().into_owned()),
        };
        let dir = root.join(&m.id);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        save(&dir, &m)?;
        self.spawn(&dir, &m, false)?;
        Ok(m)
    }

    /// Starts an ended session again, through the agent's own resume.
    pub fn resume(&self, root: &Path, id: &str) -> Result<(), String> {
        let dir = dir_of(root, id)?;
        let m = load(&dir).ok_or("no such session")?;
        if is_live(&dir) {
            return Err("the session is still running".into());
        }
        self.spawn(&dir, &m, true)
    }
}

/// Opens the session's terminal. A holder that is gone without saying so (it crashed) is marked ended.
pub fn connect(root: &Path, id: &str) -> Result<UnixStream, String> {
    let dir = dir_of(root, id)?;
    if !is_live(&dir) {
        return Err("the session has ended".into());
    }
    UnixStream::connect(hold::socket(&dir)).map_err(|e| {
        let _ = std::fs::write(hold::exit_file(&dir), "lost");
        format!("the session is gone: {e}")
    })
}

/// Ends a session if it still runs, over a connection of its own, so its terminal need not be open; waits briefly for
/// its holder to record the exit. True once it has ended.
pub fn end(root: &Path, id: &str) -> Result<bool, String> {
    let dir = dir_of(root, id)?;
    if is_live(&dir) {
        if let Ok(mut s) = UnixStream::connect(hold::socket(&dir)) {
            let _ = std::io::Write::write_all(&mut s, &hold::frame(hold::KILL, &[]));
        }
        for _ in 0..100 {
            if !is_live(&dir) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }
    Ok(!is_live(&dir))
}

/// Ends a session if it still runs, then forgets it. One whose holder did not answer is recorded as closed.
pub fn close(root: &Path, id: &str) -> Result<(), String> {
    if !end(root, id)? {
        let _ = std::fs::write(hold::exit_file(&dir_of(root, id)?), "closed");
    }
    forget(root, id)
}

/// Forgets an ended session. The agent's own transcript stays where the agent keeps it.
pub fn forget(root: &Path, id: &str) -> Result<(), String> {
    let dir = dir_of(root, id)?;
    if is_live(&dir) {
        return Err("end the session first".into());
    }
    std::fs::remove_dir_all(dir).map_err(|e| e.to_string())
}

/// Every session, newest activity first.
pub fn list(root: &Path, home: &Path) -> Vec<Owned> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return vec![];
    };
    let mut metas: Vec<(PathBuf, Meta)> = entries
        .flatten()
        .filter_map(|e| load(&e.path()).map(|m| (e.path(), m)))
        .collect();
    let claimed: Vec<String> = metas
        .iter()
        .filter_map(|(_, m)| m.agent_id.clone())
        .collect();
    let mut out: Vec<Owned> = metas
        .iter_mut()
        .map(|(dir, m)| {
            if m.transcript.is_none() && m.machine == LOCAL {
                if let Some((agent_id, path)) = find_transcript(home, m, &claimed) {
                    m.agent_id = Some(agent_id);
                    m.transcript = Some(path);
                    let _ = save(dir, m);
                }
            }
            let live = is_live(dir);
            let signal = live
                .then(|| {
                    reported(&hold::hook_file(dir)).or_else(|| reported(&hold::title_file(dir)))
                })
                .flatten();
            let mut session = m
                .transcript
                .as_deref()
                .and_then(|t| read(m, Path::new(t), live));
            // Claude Code fires no hook when the owner interrupts a turn, but writes it to the transcript, so the
            // newer of the two knows the state
            if let (Some(s), Some((state, at))) = (session.as_mut(), signal) {
                if at >= s.updated {
                    s.state = state;
                }
            }
            if let Some(s) = session.as_mut() {
                if live && s.state == State::Wait && s.wait_guessed && terminal_busy(dir) {
                    s.state = State::Run;
                    s.waiting_on = None;
                }
            }
            Owned {
                meta: m.clone(),
                live,
                session,
                signal: signal.map(|(state, _)| state),
            }
        })
        .collect();
    out.sort_by_key(|o| {
        std::cmp::Reverse(
            o.session
                .as_ref()
                .map(|s| s.updated)
                .unwrap_or(o.meta.started),
        )
    });
    out
}

/// Whether the agent's terminal wrote in the last `BUSY_SECS`: a slow command, not an approval prompt.
fn terminal_busy(dir: &Path) -> bool {
    std::fs::metadata(hold::output_file(dir))
        .and_then(|m| m.modified())
        .is_ok_and(|t| t.elapsed().is_ok_and(|e| e.as_secs() < BUSY_SECS))
}
const BUSY_SECS: u64 = 6;

/// The state the agent last reported in `path` and when it came, in Unix seconds.
fn reported(path: &Path) -> Option<(State, u64)> {
    let state = match std::fs::read_to_string(path).ok()?.as_str() {
        "run" => State::Run,
        "wait" => State::Wait,
        "done" => State::Done,
        _ => return None,
    };
    let at = std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs();
    Some((state, at))
}

fn read(m: &Meta, path: &Path, live: bool) -> Option<Session> {
    let updated = std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs();
    let quiet = now().saturating_sub(updated);
    let mut s = match m.agent.as_str() {
        "claude" => sources::claude::read(path, quiet, updated),
        "codex" => sources::codex::read(path, quiet, updated),
        _ => None,
    }?;
    // an agent that has ended runs nothing: what is left is the question it ended on, if any
    if !live && s.state == State::Run {
        s.state = State::Done;
    }
    Some(s)
}

/// The variable that points an agent at another config folder, for the agents Overview runs as accounts.
fn account_variable(agent: &str) -> Option<&'static str> {
    match agent {
        "claude" => Some("CLAUDE_CONFIG_DIR"),
        "codex" => Some("CODEX_HOME"),
        _ => None,
    }
}

/// The agent's config folder for `m`: its account's, or the agent's default in the owner's home.
fn config_folder(home: &Path, m: &Meta) -> PathBuf {
    match &m.account {
        Some(folder) => PathBuf::from(folder),
        None if m.agent == "codex" => home.join(".codex"),
        None => home.join(".claude"),
    }
}

/// The agent's transcript for `m`: Claude Code's is named after the id Overview gave it; Codex's is the first one in
/// the session's folder written after it started that no other session has claimed.
fn find_transcript(home: &Path, m: &Meta, claimed: &[String]) -> Option<(String, String)> {
    match m.agent.as_str() {
        "claude" => {
            let name = format!("{}.jsonl", m.id);
            sources::claude::files(&config_folder(home, m))
                .into_iter()
                .find(|f| f.file_name().is_some_and(|n| n.to_string_lossy() == name))
                .map(|f| (m.id.clone(), f.to_string_lossy().into_owned()))
        }
        "codex" => {
            let mut files: Vec<PathBuf> = sources::codex::files(&config_folder(home, m))
                .into_iter()
                .filter(|f| {
                    std::fs::metadata(f)
                        .and_then(|x| x.modified())
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .is_some_and(|t| t.as_secs() >= m.started)
                })
                .collect();
            // rollout file names start with their creation time, so the name order is the start order
            files.sort();
            files.into_iter().find_map(|f| {
                let s = sources::codex::read(&f, 0, 0)?;
                (s.cwd == m.cwd && !claimed.contains(&s.id))
                    .then(|| (s.id, f.to_string_lossy().into_owned()))
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_uuids_and_nothing_else_names_a_folder() {
        let id = new_id().unwrap();
        assert!(valid_id(&id));
        assert_eq!(&id[14..15], "4");
        assert!(dir_of(Path::new("/x"), "../../etc").is_err());
        assert!(dir_of(Path::new("/x"), &id).is_ok());
    }

    fn meta(agent: &str, machine: &str) -> Meta {
        Meta {
            id: "a".into(),
            agent: agent.into(),
            cwd: "~/w x".into(),
            machine: machine.into(),
            project: "p".into(),
            started: 0,
            agent_id: None,
            transcript: None,
            account: None,
        }
    }

    #[test]
    fn an_accounts_transcript_is_found_in_its_own_folder() {
        let dir = std::env::temp_dir().join(format!("ov-account-{}", std::process::id()));
        let (home, account) = (dir.join("home"), dir.join("account"));
        std::fs::create_dir_all(account.join("projects/w")).unwrap();
        std::fs::create_dir_all(home.join(".claude/projects")).unwrap();
        let mut m = meta("claude", LOCAL);
        let file = account.join("projects/w").join(format!("{}.jsonl", m.id));
        std::fs::write(&file, "{}\n").unwrap();

        m.account = Some(account.to_string_lossy().into_owned());
        assert_eq!(
            find_transcript(&home, &m, &[]),
            Some((m.id.clone(), file.to_string_lossy().into_owned()))
        );
        m.account = None;
        assert_eq!(find_transcript(&home, &m, &[]), None, "not in ~/.claude");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn accounts_are_only_for_claude_and_codex_on_this_computer() {
        let dir = std::env::temp_dir().join(format!("ov-account-only-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let launcher = Launcher {
            exe: dir.join("never-started"),
            path: None,
        };
        let here = Project {
            id: "p".into(),
            name: "w".into(),
            machine: LOCAL.into(),
            path: dir.to_string_lossy().into_owned(),
        };
        let remote = Project {
            machine: "box".into(),
            ..here.clone()
        };
        let account = Some(dir.as_path());
        assert!(launcher.start(&dir, &here, TERMINAL, account).is_err());
        assert!(launcher.start(&dir, &remote, "claude", account).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn resume_uses_the_agents_own_id_once_there_is_something_to_resume() {
        let mut m = meta("codex", LOCAL);
        assert_eq!(argv(&m, false).unwrap(), ["codex"]);
        assert_eq!(argv(&m, true).unwrap(), ["codex"]);
        m.agent_id = Some("c1".into());
        assert_eq!(argv(&m, true).unwrap(), ["codex", "resume", "c1"]);
        m.agent = "claude".into();
        let hooks = claude_hooks();
        assert_eq!(
            argv(&m, false).unwrap(),
            ["claude", "--session-id", "a", "--settings", &hooks]
        );
        // nothing typed yet: no transcript, so a resume starts it again under the same id
        assert_eq!(
            argv(&m, true).unwrap(),
            ["claude", "--session-id", "a", "--settings", &hooks]
        );
        m.transcript = Some("/t.jsonl".into());
        assert_eq!(
            argv(&m, true).unwrap(),
            ["claude", "--resume", "c1", "--settings", &hooks]
        );
        assert_eq!(argv(&meta("gemini", LOCAL), true).unwrap(), ["gemini"]);
        assert!(argv(&meta("rm", LOCAL), false).is_err());
    }

    #[test]
    fn a_remote_session_is_ssh_into_the_folder_through_the_login_shell() {
        let line = argv(&meta("claude", "box"), false).unwrap();
        assert_eq!(
            &line[..6],
            ["ssh", "-t", "-o", "ServerAliveInterval=15", "--", "box"]
        );
        assert!(
            line[6].starts_with(
                r#"cd "$HOME"/'w x' && { tty -s && export OVERVIEW_TTY="$(tty)"; exec "${SHELL:-sh}" -lic "#
            ),
            "{}",
            line[6]
        );
        let shell = argv(&meta(TERMINAL, "box"), false).unwrap();
        assert_eq!(
            shell[6],
            r#"cd "$HOME"/'w x' && { tty -s && export OVERVIEW_TTY="$(tty)"; exec "${SHELL:-sh}" -l; }"#
        );
        assert!(argv(&meta(TERMINAL, "-oProxyCommand=x"), false).is_err());
    }

    #[test]
    fn a_remote_command_line_survives_the_remote_shell() {
        // the login shell's -c argument, once the remote shell has unquoted it, runs the agent's own words
        let line = argv(&meta("claude", "box"), false).unwrap();
        let inner = line[6]
            .split(" -lic ")
            .nth(1)
            .unwrap()
            .strip_suffix("; }")
            .unwrap();
        let out = std::process::Command::new("sh")
            .args(["-c", &format!("set -- {inner}; printf '%s' \"$1\"")])
            .output()
            .unwrap();
        assert!(
            String::from_utf8_lossy(&out.stdout)
                .starts_with("exec 'claude' '--session-id' 'a' '--settings' '{"),
            "{}",
            String::from_utf8_lossy(&out.stdout)
        );
    }

    #[test]
    fn every_claude_hook_reports_a_state_overview_knows() {
        let settings: serde_json::Value = serde_json::from_str(&claude_hooks()).unwrap();
        let tty = std::env::temp_dir().join(format!("overview-hooks-test-{}", std::process::id()));
        let expected = [
            ("UserPromptSubmit", "run"),
            ("PreToolUse", "run"),
            ("PostToolUse", "run"),
            ("Notification", "wait"),
            ("Stop", "done"),
        ];
        for (event, state) in expected {
            let command = settings["hooks"][event][0]["hooks"][0]["command"]
                .as_str()
                .unwrap_or_else(|| panic!("no {event} hook"));
            let status = std::process::Command::new("sh")
                .args(["-c", command])
                .env("OVERVIEW_TTY", &tty)
                .status()
                .unwrap();
            assert!(status.success(), "{event}");
            assert_eq!(
                std::fs::read(&tty).unwrap(),
                format!("\x1b]7777;overview;{state}\x07").as_bytes(),
                "{event}"
            );
        }
        // only a question for permission waits on the owner, not every notification
        assert_eq!(
            settings["hooks"]["Notification"][0]["matcher"],
            "permission_prompt"
        );
        // outside Overview, or with the terminal gone, a hook neither fails nor complains
        let out = std::process::Command::new("sh")
            .args([
                "-c",
                settings["hooks"]["Stop"][0]["hooks"][0]["command"]
                    .as_str()
                    .unwrap(),
            ])
            .env("OVERVIEW_TTY", "/nonexistent/tty")
            .output()
            .unwrap();
        assert!(out.status.success() && out.stderr.is_empty());
        std::fs::remove_file(&tty).unwrap();
    }

    #[test]
    fn what_the_agent_reports_wins_only_while_it_is_newer_than_the_transcript() {
        let root =
            std::env::temp_dir().join(format!("overview-precedence-test-{}", std::process::id()));
        let dir = root.join("a");
        std::fs::create_dir_all(&dir).unwrap();
        let transcript = root.join("t.jsonl");
        std::fs::write(
            &transcript,
            concat!(
                r#"{"type":"user","cwd":"/w","sessionId":"s1","message":{"role":"user","content":"hi"}}"#,
                "\n",
                r#"{"type":"assistant","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"ok"}]}}"#,
                "\n",
            ),
        )
        .unwrap();
        let mut m = meta("claude", LOCAL);
        m.transcript = Some(transcript.to_string_lossy().into_owned());
        save(&dir, &m).unwrap();
        std::fs::write(hold::socket(&dir), "").unwrap();
        std::fs::write(hold::hook_file(&dir), "run").unwrap();
        let at = |path: &Path, secs: u64| {
            std::fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs))
                .unwrap()
        };
        let state = || owned_state(&list(&root, &root)[0]);

        // the hook came after the transcript's last line: the agent is at work again
        let now = now();
        at(&transcript, now - 20);
        at(&hold::hook_file(&dir), now - 10);
        assert_eq!(state(), Some(State::Run));
        // Esc fires no hook but writes to the transcript: the transcript knows better now
        at(&transcript, now);
        assert_eq!(state(), Some(State::Done));

        // an agent without hooks reports through its title, which a hook outranks
        std::fs::remove_file(hold::hook_file(&dir)).unwrap();
        std::fs::write(hold::title_file(&dir), "run").unwrap();
        at(&transcript, now - 20);
        at(&hold::title_file(&dir), now - 10);
        assert_eq!(state(), Some(State::Run));
        std::fs::write(hold::hook_file(&dir), "wait").unwrap();
        assert_eq!(state(), Some(State::Wait));

        std::fs::remove_file(hold::socket(&dir)).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_command_that_may_need_approval_runs_while_its_terminal_writes() {
        let root = std::env::temp_dir().join(format!("overview-busy-test-{}", std::process::id()));
        // its own id: the socket lives in the runtime folder by id, shared with the other tests that run alongside
        let dir = root.join("busy");
        std::fs::create_dir_all(&dir).unwrap();
        let transcript = root.join("t.jsonl");
        std::fs::write(
            &transcript,
            concat!(
                r#"{"type":"user","cwd":"/w","sessionId":"s1","message":{"role":"user","content":"test it"}}"#,
                "\n",
                r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"c1","name":"Bash","input":{"command":"cargo test"}}]}}"#,
                "\n",
            ),
        )
        .unwrap();
        let mut m = meta("claude", LOCAL);
        m.id = "busy".into();
        m.transcript = Some(transcript.to_string_lossy().into_owned());
        save(&dir, &m).unwrap();
        std::fs::write(hold::socket(&dir), "").unwrap();
        let ago = |path: &Path, secs: u64| {
            std::fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(secs))
                .unwrap()
        };
        let state = || owned_state(&list(&root, &root)[0]);

        // the call has had no result for a minute: from the transcript alone it may be an approval prompt
        ago(&transcript, 60);
        assert_eq!(state(), Some(State::Wait));
        // but its terminal is still drawing (a timer, a spinner): it is a slow command
        std::fs::write(hold::output_file(&dir), "").unwrap();
        assert_eq!(state(), Some(State::Run));
        // a still terminal leaves the guess standing
        ago(&hold::output_file(&dir), 60);
        assert_eq!(state(), Some(State::Wait));

        std::fs::remove_file(hold::socket(&dir)).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }

    fn owned_state(o: &Owned) -> Option<State> {
        o.session.as_ref().map(|s| s.state)
    }
}
