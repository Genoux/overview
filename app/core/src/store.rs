//! The app's own JSON files (projects, tasks, journey, session metadata…). A write never leaves a half-written file,
//! the last good copy is kept once a day for a week, and a file that cannot be read is set aside and recovered from
//! its newest readable backup instead of silently reading as empty, which the next save would then make permanent.
use serde::{de::DeserializeOwned, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

const KEEP_DAYS: usize = 7;

/// Writes `value` to `path` through a temporary file and a rename, so a crash mid-write leaves the old file whole.
pub fn write<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    let dir = path.parent().ok_or("no folder")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    back_up(path);
    let tmp = path.with_extension("json.tmp");
    let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Reads `path`; a missing file is the default. One that does not parse is renamed `*.corrupt-<secs>` and the newest
/// backup that does parse is put back in its place.
pub fn read<T: DeserializeOwned + Default>(path: &Path) -> T {
    let Ok(text) = std::fs::read_to_string(path) else {
        return T::default();
    };
    if let Ok(v) = serde_json::from_str(&text) {
        return v;
    }
    let _ = std::fs::rename(
        path,
        path.with_extension(format!("json.corrupt-{}", now_secs())),
    );
    for backup in backups(path).iter().rev() {
        let Ok(text) = std::fs::read_to_string(backup) else {
            continue;
        };
        if let Ok(v) = serde_json::from_str(&text) {
            let _ = std::fs::copy(backup, path);
            return v;
        }
    }
    T::default()
}

/// Copies the current file to `backups/<name>.d<day>` once per day, if it parses, and keeps the newest week.
fn back_up(path: &Path) {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return;
    };
    let target = dir.join("backups").join(format!(
        "{}.d{}",
        name.to_string_lossy(),
        now_secs() / 86_400
    ));
    if target.exists() {
        return;
    }
    let good = std::fs::read_to_string(path)
        .ok()
        .is_some_and(|t| serde_json::from_str::<serde_json::Value>(&t).is_ok());
    if !good || std::fs::create_dir_all(target.parent().unwrap()).is_err() {
        return;
    }
    let _ = std::fs::copy(path, &target);
    let all = backups(path);
    for old in &all[..all.len().saturating_sub(KEEP_DAYS)] {
        let _ = std::fs::remove_file(old);
    }
}

/// The backups of `path`, oldest first.
fn backups(path: &Path) -> Vec<PathBuf> {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return vec![];
    };
    let prefix = format!("{}.d", name.to_string_lossy());
    let mut found: Vec<(u64, PathBuf)> = std::fs::read_dir(dir.join("backups"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let day = e
                .file_name()
                .to_string_lossy()
                .strip_prefix(&prefix)?
                .parse()
                .ok()?;
            Some((day, e.path()))
        })
        .collect();
    found.sort();
    found.into_iter().map(|(_, p)| p).collect()
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ov-store-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_write_reads_back_and_leaves_no_temporary_file() {
        let dir = scratch("write");
        let path = dir.join("projects.json");
        write(&path, &vec!["a", "b"]).unwrap();
        assert_eq!(read::<Vec<String>>(&path), ["a", "b"]);
        assert!(!path.with_extension("json.tmp").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_missing_file_is_empty() {
        let dir = scratch("missing");
        assert!(read::<Vec<String>>(&dir.join("nope.json")).is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_corrupt_file_is_set_aside_and_recovered_from_the_backup() {
        let dir = scratch("corrupt");
        let path = dir.join("projects.json");
        write(&path, &vec!["kept"]).unwrap();
        // the second write of the day backs up the first
        write(&path, &vec!["kept", "newer"]).unwrap();
        std::fs::write(&path, "{\"trunc").unwrap();

        assert_eq!(read::<Vec<String>>(&path), ["kept"]);
        assert_eq!(
            read::<Vec<String>>(&path),
            ["kept"],
            "the recovered copy is back in place"
        );
        let aside: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".corrupt-"))
            .collect();
        assert_eq!(
            aside.len(),
            1,
            "the damaged file is kept for inspection, not deleted"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn backups_keep_one_week() {
        let dir = scratch("week");
        let path = dir.join("tasks.json");
        std::fs::create_dir_all(dir.join("backups")).unwrap();
        let today = now_secs() / 86_400;
        for day in today - 10..today {
            std::fs::write(dir.join("backups").join(format!("tasks.json.d{day}")), "[]").unwrap();
        }
        write(&path, &Vec::<String>::new()).unwrap();
        write(&path, &Vec::<String>::new()).unwrap();
        let kept = backups(&path);
        assert_eq!(kept.len(), KEEP_DAYS);
        assert!(kept
            .last()
            .unwrap()
            .to_string_lossy()
            .ends_with(&format!(".d{today}")));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
