//! This computer and the owner's ssh machines, reached the same way: a small POSIX script on `sh -s`, locally or over
//! the owner's own `ssh` (their config, their keys). Nothing is installed on a remote machine.
use std::io::{Read, Write};
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

pub const LOCAL: &str = "local";

/// The agents Overview can start, in menu order. A machine offers the ones its owner's shell can find.
pub const AGENTS: &[&str] = &["claude", "codex", "gemini", "opencode"];

/// An ssh destination as the owner's ssh config names it: an alias, `host`, `user@host`, `[::1]`.
/// Nothing that could be read as an option or a shell word.
pub fn valid_alias(a: &str) -> bool {
    !a.is_empty()
        && a.len() <= 255
        && !a.starts_with('-')
        && a.chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-@:[]".contains(c))
}

/// Quotes a value for a POSIX shell.
pub fn sh_quote(v: &str) -> String {
    format!("'{}'", v.replace('\'', "'\\''"))
}

/// A folder for `cd` in a script: `~` and `~/…` stay relative to the home of the machine the script runs on.
pub fn cd_target(path: &str) -> String {
    match path {
        "" | "~" => "\"$HOME\"".into(),
        p if p.starts_with("~/") => format!("\"$HOME\"/{}", sh_quote(&p[2..])),
        p => sh_quote(p),
    }
}

/// The options every ssh call shares: never prompt, fail fast, and reuse one connection for a while.
pub fn ssh_options() -> Vec<&'static str> {
    vec![
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=6",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ControlMaster=auto",
        "-o",
        "ControlPath=/tmp/ov-%C",
        "-o",
        "ControlPersist=120",
    ]
}

/// Runs `script` with `sh -s` on `machine` and returns its output.
pub fn run(machine: &str, script: &str, timeout: Duration) -> Result<String, String> {
    let mut cmd = if machine == LOCAL {
        let mut c = crate::procs::program("sh");
        c.arg("-s");
        c
    } else {
        if !valid_alias(machine) {
            return Err(format!("not an ssh destination: {machine}"));
        }
        let mut c = crate::procs::program("ssh");
        c.args(ssh_options()).args(["--", machine, "sh -s"]);
        c
    };
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(script.as_bytes())
        .map_err(|e| e.to_string())?;
    let (mut out, mut err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        s
    });
    let ereader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = err.read_to_string(&mut s);
        s
    });
    let start = Instant::now();
    let status = loop {
        if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
            break st;
        }
        if start.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("{machine}: timed out"));
        }
        std::thread::sleep(Duration::from_millis(30));
    };
    let text = reader.join().unwrap_or_default();
    let etext = ereader.join().unwrap_or_default();
    if !status.success() {
        let msg = etext
            .lines()
            .rfind(|l| !l.trim().is_empty())
            .unwrap_or("could not connect")
            .trim()
            .to_string();
        return Err(crate::model::clip(&msg, 160));
    }
    Ok(text)
}

/// A folder and the folders in it, for the folder browser.
#[derive(Debug, serde::Serialize, PartialEq)]
pub struct Listing {
    /// The folder, absolute.
    pub path: String,
    pub dirs: Vec<String>,
}

pub fn browse(machine: &str, path: &str) -> Result<Listing, String> {
    let script = format!(
        "cd {} 2>/dev/null || {{ echo 'no such folder' >&2; exit 3; }}\npwd\nfor d in */; do [ -d \"$d\" ] && printf '%s\\n' \"${{d%/}}\"; done\nexit 0\n",
        cd_target(path)
    );
    parse_listing(&run(machine, &script, Duration::from_secs(12))?)
}

fn parse_listing(out: &str) -> Result<Listing, String> {
    let mut lines = out.lines();
    let path = lines
        .next()
        .filter(|p| p.starts_with('/'))
        .ok_or("no folder")?
        .to_string();
    let mut dirs: Vec<String> = lines
        .filter(|d| !d.is_empty() && *d != "*")
        .map(str::to_string)
        .collect();
    dirs.sort_by_key(|d| d.to_lowercase());
    Ok(Listing { path, dirs })
}

/// A branch name git takes and no shell reads anything into: letters, digits and `. _ - /`, not starting with `-`, `.`
/// or `/`, not ending with `/` or `.`, no `..`.
pub fn valid_branch(branch: &str) -> bool {
    !branch.is_empty()
        && branch.len() <= 100
        && !branch.starts_with(['-', '.', '/'])
        && !branch.ends_with(['/', '.'])
        && !branch.contains("..")
        && branch
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-/".contains(c))
}

/// Adds a git worktree for `branch` at `<repo>/.wt/<branch>` (slashes become dashes) on `machine`: the branch is
/// checked out if it exists, created from the current commit if not. `.wt/` goes into the repository's own
/// `info/exclude`, never into a tracked file, so the main checkout does not list it as untracked. Returns the folder.
pub fn add_worktree(machine: &str, repo: &str, branch: &str) -> Result<String, String> {
    if !valid_branch(branch) {
        return Err(format!("not a branch name: {branch}"));
    }
    let (b, f) = (sh_quote(branch), sh_quote(&branch.replace('/', "-")));
    let script = format!(
        "set -e\ncd {repo}\n\
         if git show-ref --verify --quiet refs/heads/{b}; then git worktree add .wt/{f} {b} >&2; else git worktree add -b {b} .wt/{f} >&2; fi\n\
         x=\"$(git rev-parse --git-common-dir)/info/exclude\"; mkdir -p \"$(dirname \"$x\")\"\n\
         grep -qxF '.wt/' \"$x\" 2>/dev/null || echo '.wt/' >> \"$x\"\n\
         cd .wt/{f} && pwd\n",
        repo = cd_target(repo),
    );
    let out = run(machine, &script, Duration::from_secs(30))?;
    out.lines()
        .last()
        .map(str::trim)
        .filter(|p| p.starts_with('/'))
        .map(str::to_string)
        .ok_or_else(|| "git gave no folder".into())
}

/// The agents the owner's own shell finds on `machine` (their login shell sets the PATH the agents live on).
pub fn agents(machine: &str) -> Result<Vec<String>, String> {
    let script = format!(
        "\"${{SHELL:-sh}}\" -lic {} 2>/dev/null </dev/null\n",
        sh_quote(&agents_probe())
    );
    let out = run(machine, &script, Duration::from_secs(15))?;
    Ok(found_agents(&out))
}

/// `if`, not `command -v … && echo`: the loop's status is its last command's, so a missing last agent would fail
/// the whole probe and `run` would report it as a connection error.
fn agents_probe() -> String {
    let names = AGENTS.join(" ");
    format!("for a in {names}; do if command -v \"$a\" >/dev/null 2>&1; then echo \"@agent $a\"; fi; done")
}

fn found_agents(out: &str) -> Vec<String> {
    AGENTS
        .iter()
        .filter(|a| out.lines().any(|l| l.trim() == format!("@agent {a}")))
        .map(|a| a.to_string())
        .collect()
}

/// The ssh hosts named in the owner's `~/.ssh/config` (no wildcards), with what each resolves to, for the add-a-machine list.
/// Only `Host`, `HostName` and `User` lines are read.
pub fn ssh_config_hosts(home: &Path) -> Vec<(String, String)> {
    let Ok(text) = std::fs::read_to_string(home.join(".ssh/config")) else {
        return vec![];
    };
    let mut out: Vec<(String, Option<String>, Option<String>)> = vec![];
    let mut current: Vec<usize> = vec![];
    for line in text.lines() {
        let l = line.trim();
        let mut it = l.splitn(2, |c: char| c.is_whitespace() || c == '=');
        let (Some(k), Some(v)) = (it.next(), it.next()) else {
            continue;
        };
        let v = v.trim().trim_start_matches('=').trim();
        match k.to_lowercase().as_str() {
            "host" => {
                current.clear();
                for h in v.split_whitespace() {
                    if h.contains('*') || h.contains('?') || h.starts_with('!') || !valid_alias(h) {
                        continue;
                    }
                    current.push(out.len());
                    out.push((h.to_string(), None, None));
                }
            }
            "match" => current.clear(),
            "hostname" => {
                for &i in &current {
                    out[i].1 = Some(v.to_string());
                }
            }
            "user" => {
                for &i in &current {
                    out[i].2 = Some(v.to_string());
                }
            }
            _ => {}
        }
    }
    out.into_iter()
        .map(|(h, n, u)| {
            let host = n.unwrap_or_else(|| h.clone());
            let to = match u {
                Some(u) => format!("{u}@{host}"),
                None => host,
            };
            (h, to)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_safe_destinations() {
        for ok in ["workstation", "john@192.168.86.23", "box.local", "[::1]"] {
            assert!(valid_alias(ok), "{ok}");
        }
        for bad in ["-oProxyCommand=x", "a b", "a;rm", "", "a'b", "$(x)"] {
            assert!(!valid_alias(bad), "{bad}");
        }
    }

    #[test]
    fn folders_are_quoted_and_home_stays_the_machines_own() {
        assert_eq!(cd_target("~"), "\"$HOME\"");
        assert_eq!(cd_target("~/a b"), "\"$HOME\"/'a b'");
        assert_eq!(cd_target("/x/it's"), "'/x/it'\\''s'");
    }

    #[test]
    fn browsing_this_computer_lists_its_folders() {
        let dir = std::env::temp_dir().join(format!("ov-browse-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("b dir")).unwrap();
        std::fs::create_dir_all(dir.join("A")).unwrap();
        std::fs::create_dir_all(dir.join(".hidden")).unwrap();
        std::fs::write(dir.join("file"), "").unwrap();
        let l = browse(LOCAL, &dir.to_string_lossy()).unwrap();
        assert_eq!(l.dirs, ["A", "b dir"]);
        assert!(l
            .path
            .ends_with(&*dir.file_name().unwrap().to_string_lossy()));
        assert!(browse(LOCAL, &dir.join("nope").to_string_lossy()).is_err());
        // an empty folder lists nothing, not the unexpanded pattern
        assert!(browse(LOCAL, &dir.join("A").to_string_lossy())
            .unwrap()
            .dirs
            .is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn branch_names_are_checked_before_any_shell_sees_them() {
        for ok in ["fix-login", "feat/csv-import", "v0.2", "a_b"] {
            assert!(valid_branch(ok), "{ok}");
        }
        for bad in [
            "", "-x", ".x", "/x", "x/", "x.", "a..b", "a b", "a;rm", "$(x)", "a'b",
        ] {
            assert!(!valid_branch(bad), "{bad}");
        }
    }

    #[test]
    fn a_worktree_is_added_beside_the_checkout_and_kept_out_of_its_status() {
        let dir = std::env::temp_dir().join(format!("ov-worktree-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| {
            assert!(std::process::Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
                .args(args)
                .current_dir(&dir)
                .output()
                .unwrap()
                .status
                .success());
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["commit", "-q", "--allow-empty", "-m", "start"]);

        let path = add_worktree(LOCAL, &dir.to_string_lossy(), "feat/csv").unwrap();
        assert!(path.ends_with(".wt/feat-csv"), "{path}");
        assert!(Path::new(&path).join(".git").exists());
        let status = std::process::Command::new("git")
            .args(["status", "--porcelain"])
            .current_dir(&dir)
            .output()
            .unwrap();
        assert!(status.stdout.is_empty(), "the main checkout stays clean");
        // an existing branch is checked out, not created again
        git(&["branch", "fix"]);
        assert!(add_worktree(LOCAL, &dir.to_string_lossy(), "fix").is_ok());
        assert!(add_worktree(LOCAL, &dir.to_string_lossy(), "a;rm").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_known_agents_are_reported() {
        let out = "welcome!\n@agent codex\n@agent rm\n@agent claude\n";
        assert_eq!(found_agents(out), ["claude", "codex"]);
    }

    #[test]
    fn a_missing_last_agent_does_not_fail_the_probe() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("ov-probe-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("claude");
        std::fs::write(&fake, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", &agents_probe()])
            .env("PATH", &dir)
            .output()
            .unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(out.status.success(), "{out:?}");
        assert_eq!(
            found_agents(&String::from_utf8_lossy(&out.stdout)),
            ["claude"]
        );
    }

    #[test]
    fn hosts_come_from_ssh_config() {
        let dir = std::env::temp_dir().join(format!("ov-sshcfg-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(".ssh")).unwrap();
        std::fs::write(
            dir.join(".ssh/config"),
            "Host *\n  User nobody\nHost workstation\n  HostName 192.168.86.23\n  User john\nHost 192.168.86.34\n  User ubuntu\nHost gh *.corp\n",
        )
        .unwrap();
        assert_eq!(
            ssh_config_hosts(&dir),
            vec![
                ("workstation".into(), "john@192.168.86.23".into()),
                ("192.168.86.34".into(), "ubuntu@192.168.86.34".into()),
                ("gh".into(), "gh".into())
            ]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
