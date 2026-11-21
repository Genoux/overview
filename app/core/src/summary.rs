//! Summaries: the core feature. For each session, a small, cheap model writes what the owner needs at a glance:
//! a task title, what was done, what is left, what it needs from them, the next step, and a priority.
//!
//! Provider-agnostic: it speaks the OpenAI-compatible chat API, so OpenRouter, a local server (Ollama, LM Studio) or any
//! other compatible endpoint is a base URL and a model name in the settings. Nothing here is specific to one company.
//! Privacy: only the end of the transcript is sent, size-capped, after `redact` has removed anything that looks secret.
use crate::tasks::NewTask;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Summary {
    /// The task, in a few words ("Fix sync conflict on reconnect").
    pub title: String,
    /// What has been done, one or two short sentences.
    pub done: String,
    /// What is left, or "" when nothing is.
    pub left: String,
    /// What the agent needs from the owner right now, or "" when nothing.
    pub needs: String,
    /// The next step, for the owner or the agent.
    pub next: String,
    /// "high", "normal" or "low".
    pub priority: String,
    /// To-dos this session leaves the owner, with a priority (the task list adds them).
    #[serde(default)]
    pub tasks_new: Vec<NewTask>,
    /// Codes of the project's open tasks this session finished (the task list closes them).
    #[serde(default)]
    pub tasks_done: Vec<String>,
}

/// What the model says about a whole project.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Brief {
    /// Where the project stands, two or three sentences.
    pub summary: String,
    #[serde(default)]
    pub tasks_new: Vec<NewTask>,
    #[serde(default)]
    pub tasks_done: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Endpoint {
    /// e.g. "https://openrouter.ai/api/v1" (OpenRouter), "http://localhost:11434/v1" (Ollama)
    pub base_url: String,
    pub model: String,
}
impl Default for Endpoint {
    fn default() -> Self {
        Endpoint {
            base_url: "https://openrouter.ai/api/v1".into(),
            model: "openai/gpt-oss-120b".into(),
        }
    }
}

/* ---------------- what is sent: the end of the transcript, as readable turns ---------------- */
const MAX_EXCERPT: usize = 12_000;

fn text_of(content: &Value) -> Option<String> {
    match content {
        Value::String(s) => Some(s.clone()),
        Value::Array(items) => {
            let t: Vec<&str> = items
                .iter()
                .filter(|i| {
                    i["type"] == "text" || i["type"] == "input_text" || i["type"] == "output_text"
                })
                .filter_map(|i| i["text"].as_str())
                .collect();
            if t.is_empty() {
                None
            } else {
                Some(t.join(" "))
            }
        }
        _ => None,
    }
}

/// The last turns of a session as "OWNER: ...", "AGENT: ...", "TOOL: ..." lines, newest last, capped in size.
pub fn excerpt(path: &Path, agent: &str) -> String {
    let mut lines: Vec<String> = vec![];
    for r in crate::tail::last_lines(path, 512 * 1024) {
        match agent {
            "claude" => match r["type"].as_str().unwrap_or("") {
                "user" if r["isMeta"].as_bool() != Some(true) => {
                    if let Some(t) = text_of(&r["message"]["content"]) {
                        if !t.starts_with('<') {
                            lines.push(format!("OWNER: {}", one_line(&t, 1200)));
                        }
                    }
                }
                "assistant" => {
                    if let Value::Array(items) = &r["message"]["content"] {
                        for i in items {
                            if i["type"] == "text" {
                                if let Some(t) = i["text"].as_str() {
                                    lines.push(format!("AGENT: {}", one_line(t, 1500)));
                                }
                            }
                            if i["type"] == "tool_use" {
                                let d = i["input"]["command"]
                                    .as_str()
                                    .or_else(|| i["input"]["file_path"].as_str())
                                    .unwrap_or("");
                                lines.push(format!(
                                    "TOOL: {} {}",
                                    i["name"].as_str().unwrap_or("tool"),
                                    one_line(d, 160)
                                ));
                            }
                        }
                    }
                }
                _ => {}
            },
            _ => {
                let p = &r["payload"];
                match (
                    r["type"].as_str().unwrap_or(""),
                    p["type"].as_str().unwrap_or(""),
                ) {
                    ("response_item", "message") => {
                        if let Some(t) = text_of(&p["content"]) {
                            if t.trim_start().starts_with('<') {
                                continue;
                            }
                            let who = if p["role"] == "user" {
                                "OWNER"
                            } else if p["role"] == "assistant" {
                                "AGENT"
                            } else {
                                continue;
                            };
                            lines.push(format!("{}: {}", who, one_line(&t, 1500)));
                        }
                    }
                    ("response_item", "function_call") | ("response_item", "custom_tool_call") => {
                        lines.push(format!("TOOL: {}", p["name"].as_str().unwrap_or("tool")))
                    }
                    _ => {}
                }
            }
        }
    }
    let mut out = String::new();
    for l in lines.iter().rev() {
        if out.len() + l.len() > MAX_EXCERPT {
            break;
        }
        out = format!("{}\n{}", l, out);
    }
    redact(out.trim())
}

fn one_line(t: &str, n: usize) -> String {
    crate::model::clip(t, n)
}

/* ---------------- redaction: nothing that looks secret leaves the machine ---------------- */
fn patterns() -> &'static Vec<(Regex, &'static str)> {
    static P: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    P.get_or_init(|| {
        [
            (r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)", "[private key]"),
            (r"\b(sk|pk|rk)-[A-Za-z0-9_\-]{16,}", "[key]"),
            (r"\bsk-(or|ant|proj)-[A-Za-z0-9_\-]{10,}", "[key]"),
            (r"\b(ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}", "[token]"),
            (r"\bxox[abpr]-[A-Za-z0-9\-]{10,}", "[token]"),
            (r"\bAKIA[0-9A-Z]{16}\b", "[key]"),
            (r"\bAIza[0-9A-Za-z_\-]{30,}", "[key]"),
            (r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}", "[token]"),
            (r"(?i)\b(bearer)\s+[A-Za-z0-9._\-]{16,}", "$1 [token]"),
            (r"(?i)\b([A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*)\s*[=:]\s*\S+", "$1=[redacted]"),
            (r"(?i)(postgres|postgresql|mysql|mongodb(\+srv)?|redis|amqp)://[^\s:@/]+:[^\s@/]+@", "$1://[credentials]@"),
            (r"[A-Za-z0-9+/=_\-]{48,}", "[long value]"),
        ]
        .into_iter()
        .map(|(p, r)| (Regex::new(p).expect("redaction pattern"), r))
        .collect()
    })
}
pub fn redact(text: &str) -> String {
    let mut t = text.to_string();
    for (re, with) in patterns() {
        t = re.replace_all(&t, *with).into_owned();
    }
    t
}

/* ---------------- the call ---------------- */
const SYSTEM: &str = "You summarize a coding agent's session for its owner, who is coming back to it later and has not read it. \
Read the transcript excerpt (OWNER = the person, AGENT = the coding agent, TOOL = actions it took) and answer with JSON only: \
{\"title\": a task title of 3 to 7 words, \
\"done\": what has been done, at most 2 short sentences, \
\"left\": what is still left to do, at most 1 sentence, or \"\" if nothing, \
\"needs\": what the agent needs from the owner right now (an approval, an answer, a review, a fix), at most 1 sentence, or \"\" if nothing, \
\"next\": the single next step, at most 1 sentence, \
\"priority\": \"high\" if the owner is blocking progress or something failed, \"low\" if it is finished or idle, otherwise \"normal\", \
\"tasks_new\": to-dos this session leaves the OWNER that are not already among the open tasks (review a PR, answer a question, \
run a migration, test a feature, decide something), at most 3, each {\"title\": an imperative of at most 10 words, \"priority\": \
\"critical\" if something is broken or blocked, \"high\" if it blocks progress, \"low\" if it can wait, otherwise \"normal\"}, or [], \
\"tasks_done\": the codes (like \"T2\") of open tasks this session clearly finished, or []}. \
Plain words, no markdown, no file contents, never repeat secrets.";

/// Checks the endpoint and key with the smallest request: it answers, or says why not.
pub fn check(ep: &Endpoint, key: &str) -> Result<(), String> {
    let body = json!({
        "model": ep.model,
        "max_tokens": 1,
        "messages": [{ "role": "user", "content": "ok" }]
    });
    let url = format!("{}/chat/completions", ep.base_url.trim_end_matches('/'));
    ureq::post(&url)
        .set("Authorization", &format!("Bearer {key}"))
        .set("Content-Type", "application/json")
        .set("X-Title", "Overview")
        .timeout(std::time::Duration::from_secs(30))
        .send_json(body)
        .map(|_| ())
        .map_err(|e| match e {
            ureq::Error::Status(code, r) => format!(
                "HTTP {code}: {}",
                crate::model::clip(&r.into_string().unwrap_or_default(), 200)
            ),
            other => other.to_string(),
        })
}

/// One chat request to the endpoint, answered as JSON; returns the answer's text.
fn chat(
    ep: &Endpoint,
    key: &str,
    system: &str,
    user: &str,
    max_tokens: u32,
) -> Result<String, String> {
    let body = json!({
        "model": ep.model,
        "temperature": 0.2,
        "max_tokens": max_tokens,
        "response_format": { "type": "json_object" },
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user }
        ]
    });
    let url = format!("{}/chat/completions", ep.base_url.trim_end_matches('/'));
    let resp = ureq::post(&url)
        .set("Authorization", &format!("Bearer {key}"))
        .set("Content-Type", "application/json")
        .set("X-Title", "Overview")
        .timeout(std::time::Duration::from_secs(60))
        .send_json(body)
        .map_err(|e| match e {
            ureq::Error::Status(code, r) => format!(
                "HTTP {code}: {}",
                crate::model::clip(&r.into_string().unwrap_or_default(), 200)
            ),
            other => other.to_string(),
        })?;
    let v: Value = resp.into_json().map_err(|e| e.to_string())?;
    v["choices"][0]["message"]["content"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "no answer in the response".into())
}

/// Asks the endpoint for a summary of `excerpt`. `state` and `project` give the model the context the files already know.
pub fn summarize(
    ep: &Endpoint,
    key: &str,
    project: &str,
    state: &str,
    excerpt: &str,
    open_tasks: &[(String, String)],
) -> Result<Summary, String> {
    let user = format!(
        "Project: {project}\nCurrent state: {state}\n\nOpen tasks:\n{}\n\nTranscript excerpt:\n{excerpt}",
        task_lines(open_tasks)
    );
    parse(&chat(ep, key, SYSTEM, &user, 500)?)
}

fn task_lines(open: &[(String, String)]) -> String {
    if open.is_empty() {
        return "(none)".into();
    }
    open.iter()
        .map(|(code, title)| format!("{code}: {title}"))
        .collect::<Vec<_>>()
        .join("\n")
}

const PROJECT: &str = "You keep a software project's owner up to date. You get what each coding-agent session in the \
project did (summaries, the end of a transcript, or its terminal screen), the owner's open tasks with their codes, and \
tasks the project already had (done, or turned down by the owner). Answer with JSON only: \
{\"summary\": where the project stands now, 2 or 3 short sentences in plain words: what got done, what is in progress, \
what is waiting on the owner, \
\"tasks_new\": to-dos for the OWNER that are new: never one that repeats or rephrases an open task or a task it already \
had, and only what the sessions clearly leave to be done; fewer is better, at most 5, each {\"title\": an imperative of at most \
10 words, \"priority\": \"critical\", \"high\", \"normal\" or \"low\"}, or [], \
\"tasks_done\": codes of open tasks the sessions clearly finished, or []}. Never repeat secrets.";

/// Asks the endpoint where a project stands and which tasks to add or close. `context` is already redacted text.
pub fn project_brief(
    ep: &Endpoint,
    key: &str,
    project: &str,
    context: &str,
    open_tasks: &[(String, String)],
    known: &[String],
) -> Result<Brief, String> {
    let had = if known.is_empty() {
        "(none)".to_string()
    } else {
        known.join("\n")
    };
    let user = format!(
        "Project: {project}\n\n{context}\n\nOpen tasks:\n{}\n\nAlready had (do not propose again):\n{had}",
        task_lines(open_tasks)
    );
    brief_of(&chat(ep, key, PROJECT, &user, 600)?)
}

fn json_of(content: &str) -> Result<Value, String> {
    let start = content.find('{').ok_or("no JSON in the answer")?;
    let end = content.rfind('}').ok_or("no JSON in the answer")?;
    serde_json::from_str(&content[start..=end]).map_err(|e| format!("bad JSON: {e}"))
}

/// The tasks in an answer: objects with a title and a priority, or plain strings, at most `n`.
fn new_tasks(v: &Value, n: usize) -> Vec<NewTask> {
    v.as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|t| match t {
                    Value::String(s) => Some(NewTask {
                        title: s.clone(),
                        priority: "normal".into(),
                    }),
                    Value::Object(_) => t["title"].as_str().map(|title| NewTask {
                        title: title.into(),
                        priority: crate::tasks::priority_of(
                            t["priority"].as_str().unwrap_or("normal"),
                        ),
                    }),
                    _ => None,
                })
                .map(|t| NewTask {
                    title: crate::model::clip(&t.title, 120),
                    ..t
                })
                .filter(|t| !t.title.is_empty())
                .take(n)
                .collect()
        })
        .unwrap_or_default()
}
fn codes(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|c| {
            c.iter()
                .filter_map(|x| x.as_str())
                .map(|x| x.trim().to_uppercase())
                .take(20)
                .collect()
        })
        .unwrap_or_default()
}

fn brief_of(content: &str) -> Result<Brief, String> {
    let v = json_of(content)?;
    let summary = v["summary"]
        .as_str()
        .map(|s| crate::model::clip(s, 500))
        .unwrap_or_default();
    if summary.is_empty() {
        return Err("the answer has no summary".into());
    }
    Ok(Brief {
        summary,
        tasks_new: new_tasks(&v["tasks_new"], 5),
        tasks_done: codes(&v["tasks_done"]),
    })
}

/// Reads the model's answer: tolerant of code fences and extra text around the JSON, strict about the fields.
pub fn parse(content: &str) -> Result<Summary, String> {
    let v = json_of(content)?;
    let f = |k: &str| {
        v[k].as_str()
            .map(|s| crate::model::clip(s, 300))
            .unwrap_or_default()
    };
    let s = Summary {
        title: f("title"),
        done: f("done"),
        left: f("left"),
        needs: f("needs"),
        next: f("next"),
        priority: match v["priority"].as_str() {
            Some("high") => "high",
            Some("low") => "low",
            _ => "normal",
        }
        .into(),
        tasks_new: new_tasks(&v["tasks_new"], 3),
        tasks_done: codes(&v["tasks_done"]),
    };
    if s.title.is_empty() {
        return Err("the answer has no title".into());
    }
    Ok(s)
}

/// The API key from the OS keychain (macOS: `security`, Linux: `secret-tool`). Never logged, never written to disk.
pub fn key_from_keychain(account: &str) -> Option<String> {
    keychain_lookup(account)
}

/// Stores the API key in the OS keychain. On Linux the secret goes through stdin, never the command line.
pub fn key_to_keychain(account: &str, key: &str) -> Result<(), String> {
    use std::io::Write;
    let out = if cfg!(target_os = "macos") {
        // `security` takes the password as an argument; -U updates an existing item
        crate::procs::program("security")
            .args([
                "add-generic-password",
                "-U",
                "-s",
                "overview",
                "-a",
                account,
                "-w",
                key,
            ])
            .output()
            .map_err(|e| e.to_string())?
    } else {
        let mut child = crate::procs::program("secret-tool")
            .args([
                "store",
                "--label=Overview",
                "service",
                "overview",
                "account",
                account,
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| format!("secret-tool: {e}"))?;
        child
            .stdin
            .take()
            .unwrap()
            .write_all(key.as_bytes())
            .map_err(|e| e.to_string())?;
        child.wait_with_output().map_err(|e| e.to_string())?
    };
    if out.status.success() {
        Ok(())
    } else {
        Err(crate::model::clip(
            &String::from_utf8_lossy(&out.stderr),
            160,
        ))
    }
}

fn keychain_lookup(account: &str) -> Option<String> {
    let out = if cfg!(target_os = "macos") {
        crate::procs::program("security")
            .args([
                "find-generic-password",
                "-s",
                "overview",
                "-a",
                account,
                "-w",
            ])
            .output()
            .ok()?
    } else {
        crate::procs::program("secret-tool")
            .args(["lookup", "service", "overview", "account", account])
            .output()
            .ok()?
    };
    let k = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.status.success() && !k.is_empty() {
        Some(k)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_project_answer_is_a_summary_and_its_tasks() {
        let b = brief_of("```json\n{\"summary\": \"Sync is fixed.\", \"tasks_new\": [{\"title\": \"Ship it\", \"priority\": \"HIGH\"}, \"Tell Max\", 2, {\"priority\": \"low\"}], \"tasks_done\": [\"t1\", 3]}\n```").unwrap();
        assert_eq!(b.summary, "Sync is fixed.");
        assert_eq!(
            b.tasks_new
                .iter()
                .map(|t| (t.title.as_str(), t.priority.as_str()))
                .collect::<Vec<_>>(),
            [("Ship it", "high"), ("Tell Max", "normal")]
        );
        assert_eq!(b.tasks_done, ["T1"]);
        assert!(brief_of("{\"tasks_new\": []}").is_err());
    }
    #[test]
    fn the_answer_brings_its_tasks_and_older_answers_have_none() {
        let s = parse(r#"{"title":"Fix sync","done":"d","left":"","needs":"","next":"n","priority":"normal","tasks_new":[{"title":"Review the PR","priority":"critical"},"",{"title":"Run the migration"},{"title":"Tell Max"},{"title":"Too many"}],"tasks_done":["T2"]}"#).unwrap();
        assert_eq!(
            s.tasks_new
                .iter()
                .map(|t| (t.title.as_str(), t.priority.as_str()))
                .collect::<Vec<_>>(),
            [
                ("Review the PR", "critical"),
                ("Run the migration", "normal"),
                ("Tell Max", "normal")
            ]
        );
        assert_eq!(s.tasks_done, ["T2"]);
        let old: Summary = serde_json::from_str(r#"{"title":"t","done":"","left":"","needs":"","next":"","priority":"low","tasks":["x"]}"#).unwrap();
        assert!(old.tasks_new.is_empty() && old.tasks_done.is_empty());
    }
    #[test]
    fn secrets_never_leave() {
        let t = redact("OPENROUTER_API_KEY=sk-or-v1-abcdefghijklmnopqrstuvwx and ghp_abcdefghijklmnopqrstuvwxyz0123 then postgres://me:hunter2@db:5432/x and Bearer abcdefghijklmnopqrstuv");
        for leak in ["sk-or-v1", "ghp_abc", "hunter2", "abcdefghijklmnopqrstuv"] {
            assert!(!t.contains(leak), "{leak} leaked: {t}");
        }
        assert!(
            redact("-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----")
                .contains("[private key]")
        );
        assert_eq!(
            redact("run pnpm test in src/app"),
            "run pnpm test in src/app"
        );
    }
    #[test]
    fn answers_are_read_strictly() {
        let s = parse("```json\n{\"title\":\"Fix sync\",\"done\":\"Patched it.\",\"left\":\"\",\"needs\":\"Approve the migration.\",\"next\":\"Run pnpm db:migrate.\",\"priority\":\"high\"}\n```").unwrap();
        assert_eq!(
            (s.title.as_str(), s.priority.as_str(), s.needs.as_str()),
            ("Fix sync", "high", "Approve the migration.")
        );
        assert_eq!(
            parse("{\"title\":\"x\",\"priority\":\"urgent\"}")
                .unwrap()
                .priority,
            "normal"
        );
        assert!(parse("no json here").is_err());
        assert!(parse("{\"done\":\"x\"}").is_err());
    }
}
