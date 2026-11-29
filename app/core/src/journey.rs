//! A project's journey: one short line each time one of its agent sessions reaches a checkpoint (a turn ends), written
//! by the model from what that turn did ("fixed the failing tests", "waiting on you: approve the migration"). Lines are
//! only ever added, so the journey cannot go stale the way a model-kept task list did; it reads as where each session
//! started, what it did and where it stopped.
use serde::{Deserialize, Serialize};

/// Lines kept per project; older ones fall off.
pub const KEEP: usize = 120;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Step {
    pub project: String,
    pub session: String,
    pub line: String,
    /// The session's state when the line was written: "run", "wait", "done"…
    pub state: String,
    /// Unix milliseconds.
    pub at: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Journey {
    #[serde(default)]
    pub steps: Vec<Step>,
}

/// Whether a line from the model reads as a sentence, not a degenerate answer. Measured 2026-11-22 with gpt-oss-120b:
/// task titles of "…" runs, zero-width spaces, a NUL, a run of backticks and a stray "</".
pub fn plausible(line: &str) -> bool {
    let junk_char = |c: char| {
        c.is_control()
            || matches!(
                c,
                '`' | '<' | '>' | '…' | '\u{200b}'..='\u{200f}' | '\u{feff}'
            )
    };
    let tokens: Vec<&str> = line.split_whitespace().collect();
    let words = tokens
        .iter()
        .filter(|t| t.chars().any(char::is_alphanumeric))
        .count();
    !line.chars().any(junk_char) && tokens.len() - words <= 1 && (1..=24).contains(&words)
}

impl Journey {
    /// The last `n` lines `session` wrote, oldest first: what the model sees so it adds only what is new.
    pub fn tail(&self, session: &str, n: usize) -> Vec<&str> {
        let mine: Vec<&str> = self
            .steps
            .iter()
            .filter(|s| s.session == session)
            .map(|s| s.line.as_str())
            .collect();
        mine[mine.len().saturating_sub(n)..].to_vec()
    }

    /// Adds a line unless it is junk or says again what the session said last. Returns whether it was added.
    pub fn add(&mut self, step: Step) -> bool {
        let line = crate::model::clip(step.line.trim(), 160);
        let same = |a: &str, b: &str| a.trim().eq_ignore_ascii_case(b.trim());
        if !plausible(&line)
            || self
                .tail(&step.session, 1)
                .first()
                .is_some_and(|l| same(l, &line))
        {
            return false;
        }
        self.steps.push(Step { line, ..step });
        let project = self
            .steps
            .last()
            .map(|s| s.project.clone())
            .unwrap_or_default();
        let theirs = self.steps.iter().filter(|s| s.project == project).count();
        if theirs > KEEP {
            let mut extra = theirs - KEEP;
            self.steps.retain(|s| {
                let drop = extra > 0 && s.project == project;
                extra -= usize::from(drop);
                !drop
            });
        }
        true
    }

    /// Forgets a project's lines (the project was removed).
    pub fn forget(&mut self, project: &str) {
        self.steps.retain(|s| s.project != project);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(session: &str, line: &str, at: u64) -> Step {
        Step {
            project: "p".into(),
            session: session.into(),
            line: line.into(),
            state: "run".into(),
            at,
        }
    }

    #[test]
    fn lines_are_added_per_session_without_repeats_or_junk() {
        let mut j = Journey::default();
        assert!(j.add(step("a", "started: add the tray icon setting", 1)));
        assert!(j.add(step("b", "documenting the tray option", 2)));
        // the same checkpoint read twice is one line; another session may say the same thing
        assert!(!j.add(step("a", "Started: add the tray icon setting ", 3)));
        assert!(j.add(step("a", "fixed the tests, all passing", 4)));
        assert!(!j.add(step("a", "Provide … … imper </…", 5)));
        assert!(!j.add(step("a", "", 6)));
        assert_eq!(
            j.tail("a", 5),
            [
                "started: add the tray icon setting",
                "fixed the tests, all passing"
            ]
        );
        assert_eq!(j.tail("a", 1), ["fixed the tests, all passing"]);
        assert!(plausible("Review PR #12 - the sync fix"));
    }

    #[test]
    fn a_project_keeps_its_latest_lines() {
        let mut j = Journey::default();
        j.add(Step {
            project: "q".into(),
            ..step("z", "other project", 0)
        });
        for i in 0..KEEP + 5 {
            assert!(j.add(step("a", &format!("step {i}"), i as u64)));
        }
        let mine: Vec<&Step> = j.steps.iter().filter(|s| s.project == "p").collect();
        assert_eq!((mine.len(), mine[0].line.as_str()), (KEEP, "step 5"));
        assert_eq!(j.steps.iter().filter(|s| s.project == "q").count(), 1);
        j.forget("p");
        assert_eq!(j.steps.len(), 1);
    }
}
