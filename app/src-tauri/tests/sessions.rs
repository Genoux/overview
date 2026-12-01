// A session's whole life through the real executable in holder mode, with a stand-in `claude` on PATH.
use overview_core::hold::{frame, INPUT, KILL};
use overview_core::model::State;
use overview_core::owned::{self, Launcher, Project};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

fn wait_for(what: impl Fn() -> bool) -> bool {
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(10) {
        if what() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

fn read_until(c: &mut std::os::unix::net::UnixStream, want: &str) -> String {
    c.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let (mut seen, mut buf) = (String::new(), [0u8; 4096]);
    while !seen.contains(want) {
        let n = c.read(&mut buf).unwrap_or(0);
        assert!(n > 0, "no {want:?} in {seen:?}");
        seen.push_str(&String::from_utf8_lossy(&buf[..n]));
    }
    seen
}

#[test]
fn a_session_starts_survives_its_client_ends_and_resumes() {
    let scratch =
        std::env::temp_dir().join(format!("overview-sessions-test-{}", std::process::id()));
    let (bin, root, work, home) = (
        scratch.join("bin"),
        scratch.join("sessions"),
        scratch.join("work"),
        scratch.join("home"),
    );
    for d in [&bin, &root, &work, &home] {
        std::fs::create_dir_all(d).unwrap();
    }
    let fake = bin.join("claude");
    std::fs::write(
        &fake,
        concat!(
            "#!/bin/sh\necho \"args: $*\"\n",
            "while read line; do echo \"you said $line\"\n",
            // what its hook does when it asks the owner for permission
            "[ \"$line\" = ask ] && printf '\\033]7777;overview;wait\\007' > \"$OVERVIEW_TTY\"\n",
            "done\n",
        ),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let launcher = Launcher {
        exe: PathBuf::from(env!("CARGO_BIN_EXE_overview-app")),
        path: Some(format!("{}:/usr/bin:/bin", bin.display())),
    };

    let project = Project {
        id: "p1".into(),
        name: "work".into(),
        machine: "local".into(),
        path: work.to_string_lossy().into_owned(),
    };
    let m = launcher.start(&root, &project, "claude", None).unwrap();
    let dir = root.join(&m.id);
    // start returns once the holder serves the session, so the page never sees a new session as ended
    assert!(
        overview_core::hold::socket(&dir).exists(),
        "start returned before the holder served its socket"
    );
    assert!(owned::list(&root, &home)[0].live);

    // a first client opens, leaves; a second sees what was printed and talks to the agent
    drop(owned::connect(&root, &m.id).unwrap());
    let mut c = owned::connect(&root, &m.id).unwrap();
    c.write_all(&frame(INPUT, b"hello\n")).unwrap();
    let seen = read_until(&mut c, "you said hello");
    assert!(
        seen.contains(&format!("args: --session-id {}", m.id)),
        "{seen:?}"
    );
    c.write_all(&frame(INPUT, b"ask\n")).unwrap();
    assert!(
        wait_for(|| owned::list(&root, &home)[0].signal == Some(State::Wait)),
        "the agent's hook did not reach the session list"
    );

    c.write_all(&frame(KILL, &[])).unwrap();
    assert!(
        wait_for(|| dir.join("exit").exists()),
        "the agent did not end"
    );
    assert!(!owned::list(&root, &home)[0].live);
    assert!(owned::connect(&root, &m.id).is_err());

    launcher.resume(&root, &m.id).unwrap();
    assert!(wait_for(|| owned::list(&root, &home)[0].live));
    let mut c = owned::connect(&root, &m.id).unwrap();
    // nothing was ever typed to the stand-in, so there is no transcript: resume starts it again under the same id
    read_until(&mut c, &format!("args: --session-id {}", m.id));
    assert!(
        owned::forget(&root, &m.id).is_err(),
        "a running session cannot be forgotten"
    );
    c.write_all(&frame(KILL, &[])).unwrap();
    assert!(wait_for(|| !owned::list(&root, &home)[0].live));
    owned::forget(&root, &m.id).unwrap();
    assert!(owned::list(&root, &home).is_empty());

    // a session ends from the list, with no terminal open on it
    let m = launcher.start(&root, &project, "claude", None).unwrap();
    assert!(owned::end(&root, &m.id).unwrap(), "the session did not end");
    assert!(!owned::list(&root, &home)[0].live);
    owned::forget(&root, &m.id).unwrap();

    // closing a running session's tab ends it and forgets it in one step
    let m = launcher.start(&root, &project, "claude", None).unwrap();
    assert!(owned::list(&root, &home)[0].live);
    owned::close(&root, &m.id).unwrap();
    assert!(owned::list(&root, &home).is_empty());
    assert!(!root.join(&m.id).exists());
    let _ = std::fs::remove_dir_all(Path::new(&scratch));
}
