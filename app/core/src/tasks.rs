//! The owner's task list: notes they keep for themselves (what to pick up tomorrow), added, closed, reopened,
//! reprioritized and deleted by hand. The model never writes here: what the agents did is the project's journey
//! (`journey.rs`). Tasks the model added before that (`by_ai`) stay until the owner deletes them.
use serde::{Deserialize, Serialize};

pub const PRIORITIES: &[&str] = &["low", "normal", "high", "critical"];

fn normal() -> String {
    "normal".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Task {
    pub id: String,
    pub title: String,
    /// The project's id.
    #[serde(default)]
    pub project: Option<String>,
    /// The session it was written from.
    #[serde(default)]
    pub session: Option<String>,
    /// One of `PRIORITIES`.
    #[serde(default = "normal")]
    pub priority: String,
    /// Added by the model, in older versions.
    #[serde(default)]
    pub by_ai: bool,
    /// Unix milliseconds.
    pub at: u64,
    #[serde(default)]
    pub done_at: Option<u64>,
    /// The agent session the owner handed it to, and when.
    #[serde(default)]
    pub sent_to: Option<String>,
    #[serde(default)]
    pub sent_at: Option<u64>,
    /// Older files: a suggestion not kept yet. Read as a task the model added.
    #[serde(default, skip_serializing)]
    pub suggested: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Book {
    #[serde(default)]
    pub tasks: Vec<Task>,
}

/// A priority the page gave, read as one of `PRIORITIES`.
pub fn priority_of(p: &str) -> String {
    let p = p.trim().to_lowercase();
    if PRIORITIES.contains(&p.as_str()) {
        p
    } else {
        "normal".into()
    }
}

impl Book {
    /// Reads a stored book, turning older suggestions into tasks the model added.
    pub fn normalized(mut self) -> Self {
        for t in &mut self.tasks {
            t.by_ai |= t.suggested;
            t.suggested = false;
            t.priority = priority_of(&t.priority);
        }
        self
    }

    pub fn add(
        &mut self,
        id: String,
        title: &str,
        project: Option<String>,
        session: Option<String>,
        priority: &str,
        now: u64,
    ) -> Result<Task, String> {
        let title = crate::model::clip(title, 200);
        if title.is_empty() {
            return Err("a task needs a title".into());
        }
        let t = Task {
            id,
            title,
            project,
            session,
            priority: priority_of(priority),
            by_ai: false,
            at: now,
            done_at: None,
            sent_to: None,
            sent_at: None,
            suggested: false,
        };
        self.tasks.insert(0, t.clone());
        Ok(t)
    }

    fn find(&mut self, id: &str) -> Result<&mut Task, String> {
        self.tasks
            .iter_mut()
            .find(|t| t.id == id)
            .ok_or_else(|| "no such task".into())
    }

    pub fn set_done(&mut self, id: &str, done: bool, now: u64) -> Result<(), String> {
        self.find(id)?.done_at = done.then_some(now);
        Ok(())
    }

    pub fn set_priority(&mut self, id: &str, priority: &str) -> Result<(), String> {
        if !PRIORITIES.contains(&priority) {
            return Err(format!("not a priority: {priority}"));
        }
        self.find(id)?.priority = priority.into();
        Ok(())
    }

    pub fn remove(&mut self, id: &str) -> Result<(), String> {
        let i = self
            .tasks
            .iter()
            .position(|t| t.id == id)
            .ok_or("no such task")?;
        self.tasks.remove(i);
        Ok(())
    }

    /// The owner handed a task to an agent session; the owner closes it when it is done.
    pub fn mark_sent(&mut self, id: &str, session: &str, now: u64) -> Result<Task, String> {
        let t = self.find(id)?;
        if t.done_at.is_some() {
            return Err("this task is already done".into());
        }
        t.sent_to = Some(session.into());
        t.sent_at = Some(now);
        Ok(t.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_owner_keeps_the_list() {
        let mut b = Book::default();
        let t = b
            .add(
                "a".into(),
                "  Call the bank ",
                Some("p".into()),
                None,
                "HIGH",
                1,
            )
            .unwrap();
        assert_eq!(
            (t.title.as_str(), t.priority.as_str(), t.by_ai),
            ("Call the bank", "high", false)
        );
        assert!(b.add("b".into(), "  ", None, None, "normal", 1).is_err());
        b.set_priority("a", "critical").unwrap();
        assert!(b.set_priority("a", "urgent").is_err());
        b.set_done("a", true, 2).unwrap();
        assert_eq!(b.tasks[0].done_at, Some(2));
        assert!(b.mark_sent("a", "agent-1", 3).is_err());
        b.set_done("a", false, 3).unwrap();
        assert_eq!(
            b.mark_sent("a", "agent-1", 4).unwrap().sent_to.as_deref(),
            Some("agent-1")
        );
        b.remove("a").unwrap();
        assert!(b.tasks.is_empty() && b.remove("a").is_err());
    }

    #[test]
    fn an_older_book_still_reads() {
        // fields of the model-kept list (done_by, dismissed…) are ignored; an old suggestion reads as a model task
        let b: Book = serde_json::from_str(
            r#"{"tasks":[{"id":"k","title":"Ship","suggested":true,"done_by":"s1","priority":"x","at":1}],"dismissed":["p|y"]}"#,
        )
        .unwrap();
        let b = b.normalized();
        assert_eq!(
            (b.tasks[0].by_ai, b.tasks[0].priority.as_str()),
            (true, "normal")
        );
    }
}
