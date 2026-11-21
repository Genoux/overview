//! The owner's task list. The model keeps most of it: each time a session is summarized it adds the tasks that
//! session leaves the owner and closes the ones the session finished. The owner can still add, close, reopen,
//! reprioritize and delete; a task the model added and the owner deleted is never added again for that session.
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
    /// The session it came from.
    #[serde(default)]
    pub session: Option<String>,
    /// One of `PRIORITIES`.
    #[serde(default = "normal")]
    pub priority: String,
    /// Added by the model, not by the owner.
    #[serde(default)]
    pub by_ai: bool,
    /// Unix milliseconds.
    pub at: u64,
    #[serde(default)]
    pub done_at: Option<u64>,
    /// The session whose summary closed it, when the model did.
    #[serde(default)]
    pub done_by: Option<String>,
    /// The agent session the owner handed it to, and when: that session's summary closes it once the agent did it.
    #[serde(default)]
    pub sent_to: Option<String>,
    #[serde(default)]
    pub sent_at: Option<u64>,
    /// Older files: a suggestion not kept yet. Read as a task the model added.
    #[serde(default, skip_serializing)]
    pub suggested: bool,
}

/// A task the model proposes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NewTask {
    pub title: String,
    #[serde(default = "normal")]
    pub priority: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Book {
    #[serde(default)]
    pub tasks: Vec<Task>,
    /// "scope|title" of model tasks the owner deleted, lower case.
    #[serde(default)]
    pub dismissed: Vec<String>,
}

fn key(scope: &str, title: &str) -> String {
    format!("{scope}|{}", title.trim().to_lowercase())
}

/// The words that carry a title's meaning: lower case, without short words and filler.
fn words(title: &str) -> Vec<String> {
    const FILLER: &[&str] = &[
        "the", "and", "for", "with", "that", "this", "into", "from", "your", "its", "needed", "not",
    ];
    title
        .split(|c: char| !c.is_alphanumeric())
        .map(|w| w.to_lowercase())
        .filter(|w| w.len() > 2 && !FILLER.contains(&w.as_str()))
        .map(|w| w.trim_end_matches('s').to_string())
        // the model swaps these freely for the same step
        .map(|w| match w.as_str() {
            "verify" | "confirm" | "check" | "ensure" | "validate" => "check".into(),
            "remove" | "delete" | "clean" | "cleanup" => "remove".into(),
            "fix" | "repair" | "resolve" => "fix".into(),
            _ => w,
        })
        .collect()
}
/// Two titles that say the same thing: one's words contain the other's, or they share most of them. The model
/// rephrases ("Run the script to confirm output", "Run the script and check its output"), so exact matching is not
/// enough to keep it from adding a task again.
pub fn similar(a: &str, b: &str) -> bool {
    let (a, b) = (words(a), words(b));
    if a.is_empty() || b.is_empty() {
        return false;
    }
    let shared = a.iter().filter(|w| b.contains(w)).count();
    let (small, large) = (a.len().min(b.len()), a.len().max(b.len()));
    shared == small || shared * 3 >= large * 2
}
/// A priority the model or the page gave, read as one of `PRIORITIES`.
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
            if t.suggested {
                t.suggested = false;
                t.by_ai = true;
            }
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
            done_by: None,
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

    /// The owner closes or reopens a task.
    pub fn set_done(&mut self, id: &str, done: bool, now: u64) -> Result<(), String> {
        let t = self.find(id)?;
        t.done_at = done.then_some(now);
        t.done_by = None;
        Ok(())
    }

    pub fn set_priority(&mut self, id: &str, priority: &str) -> Result<(), String> {
        if !PRIORITIES.contains(&priority) {
            return Err(format!("not a priority: {priority}"));
        }
        self.find(id)?.priority = priority.into();
        Ok(())
    }

    /// Deletes a task; a deleted model task is remembered so the model does not add it again.
    pub fn remove(&mut self, id: &str) -> Result<(), String> {
        let i = self
            .tasks
            .iter()
            .position(|t| t.id == id)
            .ok_or("no such task")?;
        let t = self.tasks.remove(i);
        if t.by_ai {
            self.dismissed
                .push(key(&t.project.unwrap_or_default(), &t.title));
        }
        Ok(())
    }

    /// The owner handed a task to an agent session.
    pub fn mark_sent(&mut self, id: &str, session: &str, now: u64) -> Result<Task, String> {
        let t = self.find(id)?;
        if t.done_at.is_some() {
            return Err("this task is already done".into());
        }
        t.sent_to = Some(session.into());
        t.sent_at = Some(now);
        Ok(t.clone())
    }

    /// The open tasks handed to `session`, with codes its summary can name to close them.
    pub fn sent_codes(&self, session: &str) -> Vec<(String, String)> {
        self.tasks
            .iter()
            .filter(|t| t.done_at.is_none() && t.sent_to.as_deref() == Some(session))
            .enumerate()
            .map(|(i, t)| (format!("T{}", i + 1), t.title.clone()))
            .collect()
    }

    /// Closes the tasks handed to `session` that its summary says it finished. Returns how many.
    pub fn close_sent(&mut self, session: &str, done_codes: &[String], now: u64) -> usize {
        let codes = self.sent_codes(session);
        let titles: Vec<&String> = codes
            .iter()
            .filter(|(c, _)| done_codes.iter().any(|d| d.trim().eq_ignore_ascii_case(c)))
            .map(|(_, t)| t)
            .collect();
        let mut closed = 0;
        for t in self.tasks.iter_mut().filter(|t| {
            t.done_at.is_none()
                && t.sent_to.as_deref() == Some(session)
                && titles.contains(&&t.title)
        }) {
            t.done_at = Some(now);
            t.done_by = Some(session.into());
            closed += 1;
        }
        closed
    }

    /// What the project already had or the owner turned down: titles of its done tasks and deleted model tasks, for
    /// the model to see and not propose again.
    pub fn known_titles(&self, project: &str) -> Vec<String> {
        let done = self
            .tasks
            .iter()
            .filter(|t| t.done_at.is_some() && t.project.as_deref() == Some(project))
            .map(|t| t.title.clone());
        let deleted = self
            .dismissed
            .iter()
            .filter_map(|d| d.split_once('|'))
            .filter(|(scope, _)| *scope == project)
            .map(|(_, title)| title.to_string());
        done.chain(deleted).take(30).collect()
    }

    /// The open tasks of a project, as the model sees them: short codes ("T1", "T2"…) it can name to close one.
    pub fn open_codes(&self, project: &str) -> Vec<(String, String)> {
        self.tasks
            .iter()
            .filter(|t| t.done_at.is_none() && t.project.as_deref() == Some(project))
            .enumerate()
            .map(|(i, t)| (format!("T{}", i + 1), t.title.clone()))
            .collect()
    }

    /// What the model concluded from `scope` (a session, or a whole project): new tasks are added unless an open task
    /// of the project already says it or the owner deleted it before; tasks named by their codes are closed.
    /// Returns (added, closed).
    pub fn apply(
        &mut self,
        scope: &str,
        project: &str,
        new: &[NewTask],
        done_codes: &[String],
        now: u64,
        mut new_id: impl FnMut() -> String,
    ) -> (usize, usize) {
        let codes = self.open_codes(project);
        let mut closed = 0;
        for code in done_codes {
            let Some((_, title)) = codes
                .iter()
                .find(|(c, _)| c.eq_ignore_ascii_case(code.trim()))
            else {
                continue;
            };
            if let Some(t) = self.tasks.iter_mut().find(|t| {
                t.done_at.is_none() && t.project.as_deref() == Some(project) && &t.title == title
            }) {
                t.done_at = Some(now);
                t.done_by = Some(scope.into());
                closed += 1;
            }
        }
        let mut added = 0;
        for n in new {
            let title = crate::model::clip(&n.title, 200);
            // anything the project already has, had, or the owner deleted, said again in other words, is not new
            let said = self
                .tasks
                .iter()
                .any(|t| t.project.as_deref() == Some(project) && similar(&t.title, &title));
            let turned_down = self
                .dismissed
                .iter()
                .any(|d| d.split_once('|').is_some_and(|(_, t)| similar(t, &title)));
            if title.is_empty() || said || turned_down {
                continue;
            }
            self.tasks.push(Task {
                id: new_id(),
                title,
                project: Some(project.into()),
                session: Some(scope.into()),
                priority: priority_of(&n.priority),
                by_ai: true,
                at: now,
                done_at: None,
                done_by: None,
                sent_to: None,
                sent_at: None,
                suggested: false,
            });
            added += 1;
        }
        (added, closed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids() -> impl FnMut() -> String {
        let mut n = 0;
        move || {
            n += 1;
            format!("a{n}")
        }
    }
    fn new(title: &str, priority: &str) -> NewTask {
        NewTask {
            title: title.into(),
            priority: priority.into(),
        }
    }

    #[test]
    fn the_model_adds_tasks_and_closes_the_ones_a_session_finished() {
        let mut b = Book::default();
        let mut id = ids();
        b.add(
            "own".into(),
            "Review the PR",
            Some("p".into()),
            None,
            "high",
            1,
        )
        .unwrap();
        b.add(
            "other".into(),
            "Elsewhere",
            Some("q".into()),
            None,
            "normal",
            1,
        )
        .unwrap();
        // the owner's "Review the PR" is already said: only the migration is new
        let (added, closed) = b.apply(
            "s1",
            "p",
            &[
                new("review the pr", "low"),
                new("Run the migration", "CRITICAL"),
            ],
            &[],
            2,
            &mut id,
        );
        assert_eq!((added, closed), (1, 0));
        let migrate = b
            .tasks
            .iter()
            .find(|t| t.title == "Run the migration")
            .unwrap();
        assert_eq!(
            (migrate.priority.as_str(), migrate.by_ai),
            ("critical", true)
        );

        // the next summary says the session did both; codes only reach the project's own open tasks
        let codes = b.open_codes("p");
        assert_eq!(codes.len(), 2);
        let (_, closed) = b.apply(
            "s1",
            "p",
            &[],
            &codes
                .iter()
                .map(|c| c.0.clone())
                .chain(["T9".to_string()])
                .collect::<Vec<_>>(),
            3,
            &mut id,
        );
        assert_eq!(closed, 2);
        assert!(b
            .tasks
            .iter()
            .filter(|t| t.project.as_deref() == Some("p"))
            .all(|t| t.done_at == Some(3) && t.done_by.as_deref() == Some("s1")));
        assert_eq!(
            b.tasks.iter().find(|t| t.id == "other").unwrap().done_at,
            None
        );
    }

    #[test]
    fn a_deleted_model_task_never_comes_back_and_the_owner_stays_in_charge() {
        let mut b = Book::default();
        let mut id = ids();
        b.apply("s1", "p", &[new("Tell Max", "normal")], &[], 1, &mut id);
        let t = b.tasks[0].id.clone();
        b.set_priority(&t, "high").unwrap();
        assert!(b.set_priority(&t, "urgent").is_err());
        b.set_done(&t, true, 2).unwrap();
        b.set_done(&t, false, 3).unwrap();
        assert_eq!(
            (b.tasks[0].done_at, b.tasks[0].priority.as_str()),
            (None, "high")
        );
        b.remove(&t).unwrap();
        assert_eq!(
            b.apply("s1", "p", &[new("tell max", "low")], &[], 4, &mut id),
            (0, 0)
        );
        assert!(b.add("x".into(), "  ", None, None, "normal", 1).is_err());
    }

    #[test]
    fn a_task_said_again_in_other_words_is_not_added_twice() {
        let mut b = Book::default();
        let mut id = ids();
        let first = [
            new("Run the script to confirm output", "normal"),
            new("Copy the script to a permanent location", "low"),
        ];
        assert_eq!(b.apply("s1", "p", &first, &[], 1, &mut id), (2, 0));
        // the screen was read again: the model rephrases what it already proposed, and adds one real task
        let again = [
            new("Run the script and confirm its output", "normal"),
            new("Copy script to a permanent location", "normal"),
            new("Run the Python script to verify output", "normal"),
            new("Add a test for the parser", "high"),
        ];
        assert_eq!(b.apply("s1", "p", &again, &[], 2, &mut id), (1, 0));
        // done or deleted, a task still counts: the model does not bring it back
        let run = b
            .tasks
            .iter()
            .find(|t| t.title.starts_with("Run"))
            .unwrap()
            .id
            .clone();
        b.set_done(&run, true, 3).unwrap();
        let copy = b
            .tasks
            .iter()
            .find(|t| t.title.starts_with("Copy"))
            .unwrap()
            .id
            .clone();
        b.remove(&copy).unwrap();
        let back = [
            new("Run the script to check output", "normal"),
            new("Move the script to a permanent location", "low"),
        ];
        assert_eq!(b.apply("project:p", "p", &back, &[], 4, &mut id), (0, 0));
        assert_eq!(b.known_titles("p").len(), 2);
        // another project is not affected by this one's tasks
        assert_eq!(
            b.apply(
                "s2",
                "q",
                &[new("Add a test for the parser", "normal")],
                &[],
                5,
                &mut id
            ),
            (1, 0)
        );
        assert!(!similar("Review the PR", "Deploy the site"));
    }

    #[test]
    fn a_task_sent_to_a_session_is_closed_by_that_session() {
        let mut b = Book::default();
        let mut id = ids();
        b.apply(
            "s1",
            "p",
            &[
                new("Write the release notes", "normal"),
                new("Tag the release", "normal"),
            ],
            &[],
            1,
            &mut id,
        );
        let notes = b.tasks[0].id.clone();
        b.mark_sent(&notes, "agent-1", 2).unwrap();
        assert_eq!(
            b.sent_codes("agent-1"),
            [("T1".to_string(), "Write the release notes".to_string())]
        );
        assert!(b.sent_codes("agent-2").is_empty());
        // another session cannot close it, and a code beyond what was sent closes nothing
        assert_eq!(b.close_sent("agent-2", &["T1".into()], 3), 0);
        assert_eq!(b.close_sent("agent-1", &["t1".into(), "T2".into()], 3), 1);
        let t = &b.tasks[0];
        assert_eq!(
            (t.done_at, t.done_by.as_deref()),
            (Some(3), Some("agent-1"))
        );
        assert!(b.tasks[1].done_at.is_none());
        assert!(b.mark_sent(&notes, "agent-1", 4).is_err());
    }

    #[test]
    fn an_older_suggestion_reads_as_a_model_task() {
        let b: Book = serde_json::from_str(
            r#"{"tasks":[{"id":"k","title":"Ship","suggested":true,"at":1}]}"#,
        )
        .unwrap();
        let b = b.normalized();
        assert_eq!(
            (b.tasks[0].by_ai, b.tasks[0].priority.as_str()),
            (true, "normal")
        );
    }
}
