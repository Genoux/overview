//! Orca's repositories, for moving to Overview without adding each project again. Read-only: Orca's profile
//! databases are opened immutable through the system `sqlite3`, so a running Orca is never disturbed, and only each
//! repository's folder and display name are taken.
use serde::Deserialize;
use std::path::{Path, PathBuf};

/// A repository Orca knows: its display name and its folder on this computer.
#[derive(Debug, PartialEq)]
pub struct Repo {
    pub name: String,
    pub path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    path: String,
    display_name: Option<String>,
}

/// Every repository in every Orca profile on this computer whose folder still exists, once each.
pub fn repos(home: &Path) -> Result<Vec<Repo>, String> {
    let dbs: Vec<PathBuf> = roots(home)
        .iter()
        .flat_map(|root| {
            std::fs::read_dir(root.join("profiles"))
                .into_iter()
                .flatten()
                .flatten()
        })
        .map(|profile| profile.path().join("profile-state.db"))
        .filter(|db| db.exists())
        .collect();
    if dbs.is_empty() {
        return Err("no Orca data on this computer".into());
    }
    let mut found: Vec<Repo> = Vec::new();
    for db in dbs {
        let out = crate::procs::program("sqlite3")
            .arg(format!("file:{}?mode=ro&immutable=1", db.display()))
            .arg("select payload from profile_state_documents where domain = 'repos'")
            .output()
            .map_err(|e| format!("sqlite3: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        for repo in parse(&String::from_utf8_lossy(&out.stdout)) {
            if Path::new(&repo.path).is_dir() && !found.iter().any(|r| r.path == repo.path) {
                found.push(repo);
            }
        }
    }
    Ok(found)
}

/// Orca's data folder: `$XDG_CONFIG_HOME/orca` or `~/.config/orca` on Linux, `~/Library/Application Support/orca`
/// on macOS.
fn roots(home: &Path) -> Vec<PathBuf> {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    vec![
        config.join("orca"),
        home.join("Library/Application Support/orca"),
    ]
}

fn parse(payload: &str) -> Vec<Repo> {
    serde_json::from_str::<Vec<Stored>>(payload.trim())
        .unwrap_or_default()
        .into_iter()
        .filter(|s| s.path.starts_with('/'))
        .map(|s| {
            let fallback = s
                .path
                .rsplit('/')
                .find(|x| !x.is_empty())
                .unwrap_or("/")
                .to_string();
            Repo {
                name: s
                    .display_name
                    .filter(|n| !n.trim().is_empty())
                    .unwrap_or(fallback),
                path: s.path,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_repositorys_folder_and_name_are_taken() {
        let payload = r#"[
            {"id":"a","path":"/home/sam/code/tidewatch","displayName":"tidewatch","gitUsername":"sam","kind":"git"},
            {"id":"b","path":"/home/sam/code/ledger","displayName":"  "},
            {"id":"c","path":"relative/nope","displayName":"skipped"}
        ]"#;
        assert_eq!(
            parse(payload),
            [
                Repo {
                    name: "tidewatch".into(),
                    path: "/home/sam/code/tidewatch".into()
                },
                Repo {
                    name: "ledger".into(),
                    path: "/home/sam/code/ledger".into()
                },
            ]
        );
    }

    #[test]
    fn an_unexpected_payload_reads_as_nothing() {
        assert!(parse("").is_empty());
        assert!(parse("{\"not\":\"a list\"}").is_empty());
    }
}
