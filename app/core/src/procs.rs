//! Starting programs outside the app with an environment they can use.
use std::path::Path;

/// What a program of the system may inherit of one environment value when the app runs from a bundle: the entries
/// outside the bundle, or nothing when the value pointed only inside it.
pub fn outside_bundle(value: &str, bundle: &str) -> Option<String> {
    let entries: Vec<&str> = value.split(':').collect();
    let kept: Vec<&str> = entries
        .iter()
        .copied()
        .filter(|entry| !Path::new(entry).starts_with(bundle))
        .collect();
    (kept.len() == entries.len() || kept.iter().any(|entry| !entry.is_empty()))
        .then(|| kept.join(":"))
}

/// A value Claude Code sets for the programs it runs. An app started from inside a Claude Code session (a
/// terminal of it) passes them on, and a Claude Code that inherits them is a child of that session: measured
/// 2026-11-20 on `workstation`, it says "Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker",
/// so Overview never sees what it did. `CLAUDE_CONFIG_DIR` goes too: it moves the transcripts away from
/// `~/.claude`, where Overview reads them.
pub fn from_a_claude_session(variable: &str) -> bool {
    variable == "CLAUDECODE"
        || variable == "CLAUDE_PID"
        || variable == "CLAUDE_EFFORT"
        || variable == "CLAUDE_CONFIG_DIR"
        || variable.starts_with("CLAUDE_CODE_")
}

/// A command for a program outside the app; every program the app starts goes through here. As an AppImage the app
/// runs with the bundle's library and data folders in its environment (`APPDIR` names the bundle), and a system
/// program started with those loads the bundle's libraries and dies: measured 2026-11-14 on `workstation`, ghostty
/// from the installed app exits with "symbol lookup error: /usr/lib/libtiff.so.6", so no terminal ever opened.
pub fn program(name: &str) -> std::process::Command {
    let mut command = std::process::Command::new(name);
    for (variable, _) in std::env::vars_os() {
        if variable.to_str().is_some_and(from_a_claude_session) {
            command.env_remove(variable);
        }
    }
    let bundle = std::env::var("APPDIR").ok().filter(|b| !b.is_empty());
    for (variable, value) in bundle.iter().flat_map(|_| std::env::vars_os()) {
        // a value that is not text cannot name a folder of the bundle: the program inherits it as it is
        let Some(text) = value.to_str() else { continue };
        match outside_bundle(text, bundle.as_deref().unwrap_or_default()) {
            Some(kept) => command.env(variable, kept),
            None => command.env_remove(variable),
        };
    }
    command
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_agent_never_inherits_the_claude_session_the_app_was_started_from() {
        for v in [
            "CLAUDECODE",
            "CLAUDE_CODE_CHILD_SESSION",
            "CLAUDE_CODE_SESSION_ID",
            "CLAUDE_CONFIG_DIR",
            "CLAUDE_PID",
        ] {
            assert!(from_a_claude_session(v), "{v}");
        }
        for v in ["PATH", "HOME", "ANTHROPIC_API_KEY", "CLAUDE"] {
            assert!(!from_a_claude_session(v), "{v}");
        }
    }
    #[test]
    fn a_system_program_inherits_nothing_from_the_bundle() {
        let bundle = "/tmp/.mount_a";
        assert_eq!(
            outside_bundle("/tmp/.mount_a/usr/lib/:/usr/lib", bundle),
            Some("/usr/lib".into())
        );
        assert_eq!(
            outside_bundle("/tmp/.mount_a//usr/lib/gtk-3.0", bundle),
            None
        );
        assert_eq!(
            outside_bundle("wayland,x11", bundle),
            Some("wayland,x11".into())
        );
        assert_eq!(outside_bundle("", bundle), Some(String::new()));
        assert_eq!(
            outside_bundle("/tmp/.mount_abc/bin", bundle),
            Some("/tmp/.mount_abc/bin".into())
        );
    }
}
