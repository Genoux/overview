//! The holder: one small background process per session. It owns the agent's terminal, so the agent keeps running when
//! the app closes, crashes or updates, and the app reattaches over a Unix socket in the session's folder.
//! It replaces tmux for this one job, so nothing has to be installed beside the app.
//!
//! The holder serves `socket(dir)` while it lives and writes `dir/exit` once the agent has ended (its exit code).
//! Wire format, app to holder: frames of `[kind u8][len u32 big-endian][payload]`; holder to app: raw terminal output.
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const INPUT: u8 = 0;
pub const RESIZE: u8 = 1;
pub const KILL: u8 = 2;
const CLIENT_STALL: std::time::Duration = std::time::Duration::from_secs(2);

/// The session's socket. A socket path is limited to about 100 bytes (104 on macOS), which the app's data folder
/// plus an id overruns on macOS, so it lives in the owner's private runtime folder: `XDG_RUNTIME_DIR` on Linux,
/// the per-user `TMPDIR` on macOS. Both are readable by the owner only, which matters: the socket types into an agent.
pub fn socket(dir: &Path) -> PathBuf {
    let name = format!(
        "overview-{}.sock",
        dir.file_name().unwrap_or_default().to_string_lossy()
    );
    ["XDG_RUNTIME_DIR", "TMPDIR"]
        .iter()
        .find_map(|v| std::env::var_os(v).filter(|p| !p.is_empty()))
        .map(|base| PathBuf::from(base).join(&name))
        .unwrap_or_else(|| dir.join("sock"))
}
pub fn exit_file(dir: &Path) -> PathBuf {
    dir.join("exit")
}
/// The last state the agent's own hooks reported: `run`, `wait` or `done`.
pub fn hook_file(dir: &Path) -> PathBuf {
    dir.join("hook")
}

/// The state the agent's terminal title last showed, `run` or `done`: the one signal agents without hooks give.
pub fn title_file(dir: &Path) -> PathBuf {
    dir.join("title")
}

/// Touched while the agent's terminal writes (at most every `OUTPUT_TOUCH`): a working agent keeps redrawing its
/// spinner or timer, one stopped on an approval prompt is still.
pub fn output_file(dir: &Path) -> PathBuf {
    dir.join("output")
}
const OUTPUT_TOUCH: Duration = Duration::from_secs(2);

/// What a hook prints to the agent's terminal (`OVERVIEW_TTY`): `ESC ] 7777 ; overview ; <event> BEL`. Terminals
/// ignore an OSC they do not know, so it never shows.
const HOOK_CODE: &str = "7777";
const HOOK_PREFIX: &str = "overview;";
pub const HOOK_EVENTS: [&str; 3] = ["run", "wait", "done"];
/// How far an OSC may run before its end; far longer than a title or an event, so a stray `ESC ]` is not waited on.
const OSC_MAX: usize = 1024;

/// The complete operating system commands in `chunk` (`ESC ] <code> ; <text>`, ended by BEL or `ESC \`), as code
/// and text. `carry` keeps one cut off at the end of a read for the next.
fn oscs(carry: &mut Vec<u8>, chunk: &[u8]) -> Vec<(String, String)> {
    let mut data = std::mem::take(carry);
    data.extend_from_slice(chunk);
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(at) = data[from..].windows(2).position(|w| w == b"\x1b]") {
        let start = from + at + 2;
        match data[start..]
            .iter()
            .take(OSC_MAX)
            .position(|&b| b == 0x07 || b == 0x1b)
        {
            Some(len) => {
                let body = String::from_utf8_lossy(&data[start..start + len]);
                if let Some((code, text)) = body.split_once(';') {
                    found.push((code.to_string(), text.to_string()));
                }
                from = start + len + 1;
            }
            None if data.len() - start < OSC_MAX => {
                *carry = data[from + at..].to_vec();
                return found;
            }
            None => from = start,
        }
    }
    if data.len() > from && data.last() == Some(&0x1b) {
        *carry = vec![0x1b];
    }
    found
}

fn hook_event((code, text): &(String, String)) -> Option<&'static str> {
    let event = text
        .strip_prefix(HOOK_PREFIX)
        .filter(|_| code == HOOK_CODE)?;
    HOOK_EVENTS.into_iter().find(|e| *e == event)
}

/// What a terminal title says about the agent, by its first character. Measured 2026-11-22: Claude Code 2.1.330
/// puts ◐ or ◑ before its task while it works and ✳ once it is ready; Gemini CLI 0.70 shows `✦ Working…` and
/// `◇ Ready`. opencode 1.18 keeps a fixed title, Codex was not measured.
const TITLE_GLYPHS: [(char, &str); 5] = [
    ('◐', "run"),
    ('◑', "run"),
    ('✦', "run"),
    ('✳', "done"),
    ('◇', "done"),
];

/// The title state to record after `last`, if it changed. An agent shows its ready title from the start, so `done`
/// counts only after the title has shown work.
fn title_change(
    (code, text): &(String, String),
    last: Option<&'static str>,
) -> Option<&'static str> {
    if code != "0" && code != "2" {
        return None;
    }
    let first = text.trim_start().chars().next()?;
    let (_, state) = TITLE_GLYPHS
        .into_iter()
        .find(|(glyph, _)| *glyph == first)?;
    (Some(state) != last && (state == "run" || last.is_some())).then_some(state)
}

/// A copy of a session's screen kept from the output a client receives: what the agent shows, as text. Some agents
/// write no transcript (a Claude Code started inside another Claude Code session keeps none), so the screen is the
/// only record of what they did.
pub struct Mirror(vt100::Parser);
impl Mirror {
    pub fn new(cols: u16, rows: u16) -> Self {
        Mirror(vt100::Parser::new(
            cells(rows.max(2)),
            cells(cols.max(2)),
            0,
        ))
    }
    pub fn feed(&mut self, bytes: &[u8]) {
        self.0.process(bytes);
    }
    pub fn resize(&mut self, cols: u16, rows: u16) {
        self.0.set_size(cells(rows.max(2)), cells(cols.max(2)));
    }
    /// The screen's text, without trailing blank lines.
    pub fn text(&self) -> String {
        self.0.screen().contents().trim_end().to_string()
    }
}

/// Reads a running session's screen by connecting for a moment: the holder sends the screen first. The holder serves
/// one client, so this takes over from an open terminal; use it only for a session no terminal shows.
pub fn peek(dir: &Path) -> Option<String> {
    let mut c = UnixStream::connect(socket(dir)).ok()?;
    c.set_read_timeout(Some(std::time::Duration::from_millis(300)))
        .ok()?;
    let mut mirror = Mirror::new(240, 80);
    let (mut buf, start) = ([0u8; 16 * 1024], std::time::Instant::now());
    while start.elapsed() < std::time::Duration::from_secs(2) {
        match c.read(&mut buf) {
            Ok(n) if n > 0 => mirror.feed(&buf[..n]),
            _ => break,
        }
    }
    Some(mirror.text()).filter(|t| !t.is_empty())
}

/// Encodes one app-to-holder frame.
pub fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(kind);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}
pub fn resize_frame(cols: u16, rows: u16) -> Vec<u8> {
    let mut p = cols.to_be_bytes().to_vec();
    p.extend_from_slice(&rows.to_be_bytes());
    frame(RESIZE, &p)
}

/// Reads one frame; None at end of stream.
fn read_frame(r: &mut impl Read) -> Option<(u8, Vec<u8>)> {
    let mut head = [0u8; 5];
    r.read_exact(&mut head).ok()?;
    let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
    // a frame larger than this is not something the app sends: the stream is broken
    if len > 1 << 20 {
        return None;
    }
    let mut payload = vec![0; len];
    r.read_exact(&mut payload).ok()?;
    Some((head[0], payload))
}

fn io(e: impl std::fmt::Display) -> std::io::Error {
    std::io::Error::other(e.to_string())
}

struct Screen {
    parser: vt100::Parser,
    client: Option<UnixStream>,
}

/// Rows kept above the screen for a reattach: the same as the app's own terminal keeps (`workspace.js`).
const HISTORY: usize = 5000;

/// A terminal dimension as vt100 takes it: never zero.
fn cells(n: u16) -> std::num::NonZeroU16 {
    std::num::NonZeroU16::new(n).unwrap_or(std::num::NonZeroU16::MIN)
}

/// What a new client is sent: the rows that scrolled away, so they land in its own scrollback, then the screen.
fn replay(parser: &mut vt100::Parser) -> Vec<u8> {
    let mut out = Vec::new();
    if parser.screen().alternate_screen() {
        out.extend(b"\x1b[?1049h");
    }
    out.extend(b"\x1b[H\x1b[2J");
    let (rows, cols) = parser.screen().size();
    let rows = usize::from(rows.get());
    let screen = parser.screen_mut();
    screen.set_scrollback(usize::MAX);
    let mut left = screen.scrollback();
    let had_history = left > 0;
    // At scrollback offset n the screen's top row is the n-th row from the end of the history, so walking the
    // offset down a page at a time yields every row once, oldest first.
    while left > 0 {
        screen.set_scrollback(left);
        let take = left.min(rows);
        for row in screen.rows_formatted(0, cols.get()).take(take) {
            out.extend(row.as_bytes());
            out.extend(b"\x1b[m\r\n");
        }
        left -= take;
    }
    screen.set_scrollback(0);
    if had_history {
        // the screen below starts by clearing what is visible: scroll the last history rows out of view first
        out.extend(b"\r\n".repeat(rows));
    }
    out.extend(screen.state_formatted().as_bytes());
    out
}

/// Runs `argv` in a new terminal in `cwd` and serves it on `dir/sock` until the agent ends. Blocks.
pub fn run(dir: &Path, cwd: &Path, argv: &[String]) -> std::io::Result<()> {
    let (cols, rows) = (120, 40);
    let pair = native_pty_system()
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(io)?;
    let mut cmd = CommandBuilder::new(&argv[0]);
    cmd.args(&argv[1..]);
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    // hooks run without a terminal of their own, so they reach this one by its path
    if let Some(tty) = pair.master.tty_name() {
        cmd.env("OVERVIEW_TTY", tty);
    }
    let _ = std::fs::remove_file(hook_file(dir));
    let _ = std::fs::remove_file(title_file(dir));
    let _ = std::fs::remove_file(output_file(dir));
    let mut child = pair.slave.spawn_command(cmd).map_err(io)?;
    drop(pair.slave);
    let killer: Arc<Mutex<Box<dyn ChildKiller + Send + Sync>>> =
        Arc::new(Mutex::new(child.clone_killer()));
    let mut output = pair.master.try_clone_reader().map_err(io)?;
    let input = Arc::new(Mutex::new(pair.master.take_writer().map_err(io)?));
    let master: Arc<Mutex<Box<dyn MasterPty + Send>>> = Arc::new(Mutex::new(pair.master));
    let screen = Arc::new(Mutex::new(Screen {
        parser: vt100::Parser::new(cells(rows), cells(cols), HISTORY),
        client: None,
    }));

    let sock = socket(dir);
    let _ = std::fs::remove_file(&sock);
    let listener = UnixListener::bind(&sock)?;
    {
        let (screen, input, master, killer) = (
            screen.clone(),
            input.clone(),
            master.clone(),
            killer.clone(),
        );
        std::thread::spawn(move || {
            for conn in listener.incoming().flatten() {
                attach(conn, &screen, &input, &master, &killer);
            }
        });
    }

    let mut buf = [0u8; 16 * 1024];
    let mut carry = Vec::new();
    let mut title = None;
    let mut touched: Option<Instant> = None;
    while let Ok(n) = output.read(&mut buf) {
        if n == 0 {
            break;
        }
        if touched.is_none_or(|t| t.elapsed() >= OUTPUT_TOUCH) {
            touched = Some(Instant::now());
            let _ = std::fs::write(output_file(dir), b"");
        }
        let found = oscs(&mut carry, &buf[..n]);
        if let Some(event) = found.iter().filter_map(hook_event).next_back() {
            let _ = std::fs::write(hook_file(dir), event);
        }
        for osc in &found {
            if let Some(state) = title_change(osc, title) {
                title = Some(state);
                let _ = std::fs::write(title_file(dir), state);
            }
        }
        let mut s = screen.lock().unwrap();
        s.parser.process(&buf[..n]);
        if let Some(c) = s.client.as_mut() {
            if c.write_all(&buf[..n]).is_err() {
                s.client = None;
            }
        }
    }
    let code = child.wait().map(|s| s.exit_code()).unwrap_or(1);
    let _ = std::fs::remove_file(&sock);
    std::fs::write(exit_file(dir), code.to_string())
}

/// A new app connection: it gets the current screen, then the live output, and replaces any earlier connection.
fn attach(
    conn: UnixStream,
    screen: &Arc<Mutex<Screen>>,
    input: &Arc<Mutex<Box<dyn Write + Send>>>,
    master: &Arc<Mutex<Box<dyn MasterPty + Send>>>,
    killer: &Arc<Mutex<Box<dyn ChildKiller + Send + Sync>>>,
) {
    let Ok(mut reader) = conn.try_clone() else {
        return;
    };
    // The output loop writes to the client while holding the screen lock, so a client that stops reading must fail
    // its write and be dropped instead of freezing the agent: one whose write cannot be bounded never takes output.
    // macOS refuses the option (EINVAL) once the client has closed, as one that sent a command and left has; the
    // command must still be read. Measured 2026-11-30 on a macOS runner: ending a session from the list did nothing.
    let bounded = conn.set_write_timeout(Some(CLIENT_STALL)).is_ok();
    {
        let mut s = screen.lock().unwrap();
        let first = replay(&mut s.parser);
        // A client that cannot take the screen (one that sent a command and left, as closing a tab does) gets no
        // output, but the commands it sent are still read below.
        let mut conn = conn;
        if bounded && conn.write_all(&first).is_ok() {
            s.client = Some(conn);
        }
    }
    let (screen, input, master, killer) = (
        screen.clone(),
        input.clone(),
        master.clone(),
        killer.clone(),
    );
    std::thread::spawn(move || {
        while let Some((kind, payload)) = read_frame(&mut reader) {
            match kind {
                INPUT => {
                    let _ = input.lock().unwrap().write_all(&payload);
                }
                RESIZE if payload.len() == 4 => {
                    let cols = u16::from_be_bytes([payload[0], payload[1]]).max(2);
                    let rows = u16::from_be_bytes([payload[2], payload[3]]).max(2);
                    resize(master.lock().unwrap().as_ref(), &screen, cols, rows);
                }
                KILL => {
                    let _ = killer.lock().unwrap().kill();
                }
                _ => {}
            }
        }
    });
}

/// Resizes the terminal. The kernel signals the agent only when the size changes, so an unchanged size is nudged by
/// one row and back: a client that just attached needs the agent to redraw.
fn resize(master: &(dyn MasterPty + Send), screen: &Mutex<Screen>, cols: u16, rows: u16) {
    let size = |rows, cols| PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    };
    if master
        .get_size()
        .is_ok_and(|s| s.cols == cols && s.rows == rows)
    {
        let _ = master.resize(size(rows - 1, cols));
    }
    let _ = master.resize(size(rows, cols));
    screen
        .lock()
        .unwrap()
        .parser
        .set_size(cells(rows), cells(cols));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn wait_for(what: impl Fn() -> bool) -> bool {
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(5) {
            if what() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[test]
    fn a_reattached_client_gets_the_history_and_the_screen() {
        let mut held = vt100::Parser::new(cells(5), cells(20), HISTORY);
        for i in 0..30 {
            held.process(format!("line {i:02}\r\n").as_bytes());
        }
        held.process(b"\x1b[1mbold\x1b[m now");
        let bytes = replay(&mut held);
        assert_eq!(
            held.screen().scrollback(),
            0,
            "the holder's own view is left at the bottom"
        );

        let mut client = vt100::Parser::new(cells(5), cells(20), HISTORY);
        client.process(&bytes);
        assert_eq!(client.screen().contents(), held.screen().contents());
        assert_eq!(
            client.screen().cursor_position(),
            held.screen().cursor_position()
        );
        assert!(client.screen().cell(4, 0).unwrap().bold());

        let text = String::from_utf8_lossy(&bytes);
        let at: Vec<usize> = (0..30)
            .map(|i| {
                text.find(&format!("line {i:02}"))
                    .expect("every row is replayed")
            })
            .collect();
        assert!(at.windows(2).all(|w| w[0] < w[1]), "oldest first");
        client.screen_mut().set_scrollback(usize::MAX);
        assert!(
            client.screen().contents().starts_with("line 00"),
            "the history lands in the client's scrollback"
        );
    }

    #[test]
    fn a_reattached_full_screen_program_stays_on_its_screen() {
        let mut held = vt100::Parser::new(cells(5), cells(20), HISTORY);
        held.process(b"before\r\n\x1b[?1049hfull screen");
        let mut client = vt100::Parser::new(cells(5), cells(20), HISTORY);
        client.process(&replay(&mut held));
        assert!(client.screen().alternate_screen());
        assert_eq!(client.screen().contents(), "full screen");
    }

    #[test]
    fn frames_round_trip() {
        let mut bytes = frame(INPUT, b"hi");
        bytes.extend(resize_frame(80, 24));
        let mut r = &bytes[..];
        assert_eq!(read_frame(&mut r), Some((INPUT, b"hi".to_vec())));
        assert_eq!(read_frame(&mut r), Some((RESIZE, vec![0, 80, 0, 24])));
        assert_eq!(read_frame(&mut r), None);
    }

    #[test]
    fn a_mirror_reads_what_the_agent_drew() {
        let mut m = Mirror::new(20, 4);
        m.feed(b"\x1b[2J\x1b[1;1Hhello\r\n\x1b[31mworld\x1b[0m");
        assert_eq!(m.text(), "hello\nworld");
        m.resize(10, 4);
        assert!(m.text().starts_with("hello"));
    }

    #[test]
    fn a_session_outlives_its_client_and_reattaches_with_its_screen() {
        let dir = std::env::temp_dir().join(format!("overview-hold-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let argv = ["sh", "-c", "echo ready; read line; echo got:$line"].map(String::from);
        let d = dir.clone();
        let holder = std::thread::spawn(move || run(&d, Path::new("/"), &argv));
        assert!(wait_for(|| socket(&dir).exists()));

        // a peek reads the screen as text, the way the summarizer does for an agent without a transcript
        assert!(wait_for(|| peek(&dir).is_some_and(|t| t.contains("ready"))));
        // the first client connects and leaves without a word
        drop(UnixStream::connect(socket(&dir)).unwrap());
        // the second still sees what was printed before it came, then talks to the agent
        let mut c = UnixStream::connect(socket(&dir)).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        c.write_all(&frame(INPUT, b"hello\n")).unwrap();
        let mut seen = String::new();
        let mut buf = [0u8; 4096];
        while !seen.contains("got:hello") {
            let n = c.read(&mut buf).unwrap();
            assert!(n > 0, "the holder closed the stream early: {seen:?}");
            seen.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        assert!(
            seen.contains("ready"),
            "the screen was not replayed: {seen:?}"
        );

        holder.join().unwrap().unwrap();
        assert_eq!(std::fs::read_to_string(exit_file(&dir)).unwrap(), "0");
        assert!(!socket(&dir).exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_agent_hook_reports_its_state_through_the_terminal() {
        let dir = std::env::temp_dir().join(format!("overview-hook-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // what a hook does: it has no terminal of its own, so it writes to the agent's by path
        let script = r#"printf '\033]7777;overview;wait\007' > "$OVERVIEW_TTY"; read line"#;
        let argv = ["sh", "-c", script].map(String::from);
        let d = dir.clone();
        let holder = std::thread::spawn(move || run(&d, Path::new("/"), &argv));
        assert!(wait_for(
            || std::fs::read_to_string(hook_file(&dir)).is_ok_and(|e| e == "wait")
        ));

        let mut c = UnixStream::connect(socket(&dir)).unwrap();
        c.write_all(&frame(INPUT, b"\n")).unwrap();
        holder.join().unwrap().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn last_event(carry: &mut Vec<u8>, chunk: &[u8]) -> Option<&'static str> {
        oscs(carry, chunk).iter().filter_map(hook_event).next_back()
    }

    #[test]
    fn a_hook_event_split_across_reads_is_still_seen() {
        let mut carry = Vec::new();
        assert_eq!(last_event(&mut carry, b"text\x1b]7777;over"), None);
        assert_eq!(last_event(&mut carry, b"view;done\x07more"), Some("done"));
        assert!(carry.is_empty());
        assert_eq!(last_event(&mut carry, b"text\x1b"), None);
        assert_eq!(
            last_event(&mut carry, b"]7777;overview;run\x07"),
            Some("run")
        );
        // only the events Overview knows count, the last one in a read wins
        assert_eq!(last_event(&mut carry, b"\x1b]7777;overview;nope\x07"), None);
        assert_eq!(last_event(&mut carry, b"\x1b]0;overview;done\x07"), None);
        let stray = format!("\x1b]7777;{}", "x".repeat(OSC_MAX));
        assert_eq!(last_event(&mut carry, stray.as_bytes()), None);
        assert_eq!(
            last_event(&mut carry, b"\x1b]7777;overview;done\x07"),
            Some("done")
        );
        assert_eq!(
            last_event(
                &mut carry,
                b"\x1b]7777;overview;run\x07\x1b]7777;overview;wait\x1b\\"
            ),
            Some("wait")
        );
    }

    #[test]
    fn a_title_reports_work_and_then_readiness() {
        let title = |text: &str| ("0".to_string(), text.to_string());
        // the ready title an agent starts with says nothing yet
        assert_eq!(title_change(&title("✳ Claude Code"), None), None);
        assert_eq!(title_change(&title("◐ Fix the build"), None), Some("run"));
        // the spinner turning is no change
        assert_eq!(title_change(&title("◑ Fix the build"), Some("run")), None);
        assert_eq!(
            title_change(&title("✳ Fix the build"), Some("run")),
            Some("done")
        );
        assert_eq!(
            title_change(&title("✦  Working… (app)"), Some("done")),
            Some("run")
        );
        assert_eq!(
            title_change(&title("◇  Ready (app)"), Some("run")),
            Some("done")
        );
        assert_eq!(title_change(&title("OpenCode"), Some("run")), None);
        let icon_only = ("1".to_string(), "◐ Fix".to_string());
        assert_eq!(title_change(&icon_only, None), None);
    }

    #[test]
    fn an_agent_title_reports_its_state() {
        let dir = std::env::temp_dir().join(format!("overview-title-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = r#"printf '\033]0;✳ agent\007\033]2;◐ task\007'; read line; printf '\033]0;✳ task\007'; read line"#;
        let argv = ["sh", "-c", script].map(String::from);
        let d = dir.clone();
        let holder = std::thread::spawn(move || run(&d, Path::new("/"), &argv));
        let title_is =
            |state: &str| std::fs::read_to_string(title_file(&dir)).is_ok_and(|t| t == state);
        assert!(wait_for(|| title_is("run")));

        let mut c = UnixStream::connect(socket(&dir)).unwrap();
        c.write_all(&frame(INPUT, b"\n")).unwrap();
        assert!(wait_for(|| title_is("done")));
        c.write_all(&frame(INPUT, b"\n")).unwrap();
        holder.join().unwrap().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_client_that_takes_no_screen_is_still_heard() {
        let dir =
            std::env::temp_dir().join(format!("overview-command-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let argv = ["sh", "-c", "sleep 30"].map(String::from);
        let d = dir.clone();
        let holder = std::thread::spawn(move || run(&d, Path::new("/"), &argv));
        assert!(wait_for(|| socket(&dir).exists()));

        // a client that sends a command and leaves (closing a tab) cannot take the screen the holder writes first
        let mut c = UnixStream::connect(socket(&dir)).unwrap();
        c.shutdown(std::net::Shutdown::Read).unwrap();
        c.write_all(&frame(KILL, &[])).unwrap();
        assert!(
            wait_for(|| exit_file(&dir).exists()),
            "the agent ignored a command from a client that took no screen"
        );

        holder.join().unwrap().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_client_that_stops_reading_does_not_freeze_the_agent() {
        let dir = std::env::temp_dir().join(format!("overview-stall-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // far more output than a socket buffer holds, so a client that never reads stalls the writer
        let script = "head -c 4000000 /dev/zero | tr '\\0' x; echo; read line; echo got:$line";
        let argv = ["sh", "-c", script].map(String::from);
        let d = dir.clone();
        let holder = std::thread::spawn(move || run(&d, Path::new("/"), &argv));
        assert!(wait_for(|| socket(&dir).exists()));

        let _stalled = UnixStream::connect(socket(&dir)).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        let mut c = UnixStream::connect(socket(&dir)).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        c.write_all(&frame(INPUT, b"hello\n")).unwrap();
        let mut seen = String::new();
        let mut buf = [0u8; 64 * 1024];
        while !seen.contains("got:hello") {
            let n = c
                .read(&mut buf)
                .expect("the agent froze behind a client that stopped reading");
            assert!(n > 0, "the holder closed the stream early");
            let tail = seen.len().saturating_sub(16);
            seen = format!("{}{}", &seen[tail..], String::from_utf8_lossy(&buf[..n]));
        }

        holder.join().unwrap().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
