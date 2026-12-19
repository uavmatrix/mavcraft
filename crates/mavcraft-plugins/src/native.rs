//! The host side of full-access (native) plugins: start a plugin's helper
//! program as a child process, serve it the host API over its stdin and
//! stdout ([`crate::native_api`]), keep its stderr as a log, and end it
//! with its whole process group (Unix) or job object (Windows).
//!
//! What each method does is the app's business ([`Handler`]); this module
//! does the framing, the size and rate limits, the permission-free
//! plumbing and the process's life. The app decides when a program may run
//! (switched on, not safe start, the pilot's agreement, the unverified
//! rule) and restarts it with [`retry_delay`].

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::native_api::{
    self, code, event, parse_request, Response, RpcError, MAX_IN_FLIGHT, MAX_LOG_LINE,
    MAX_REPLY_BYTES, MAX_REQUESTS_PER_S, MAX_REQUEST_BYTES,
};

/// How a failed program is started again: after 2, 10 and 30 seconds, then
/// it stays stopped until the pilot presses Start.
pub const RETRY_DELAYS: [Duration; 3] = [
    Duration::from_secs(2),
    Duration::from_secs(10),
    Duration::from_secs(30),
];

/// The wait before try `attempt` (1-based) after a failure; None: give up.
pub fn retry_delay(attempt: u32) -> Option<Duration> {
    RETRY_DELAYS.get(attempt.checked_sub(1)? as usize).copied()
}

/// Lines of a program's log kept (across restarts).
pub const LOG_LINES: usize = 200;
/// stderr lines a second kept; the rest are counted and dropped.
const LOG_PER_S: u32 = 100;
/// Lines waiting to be written to the program's stdin.
const OUT_QUEUE: usize = 256;

/// What to start.
#[derive(Debug, Clone)]
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Its working folder (the plugin's folder).
    pub dir: PathBuf,
    /// Extra environment (MAVCRAFT_PLUGIN_ID...).
    pub env: Vec<(String, String)>,
}

/// The app's answers to a program's calls. Called on a worker thread per
/// request (at most [`MAX_IN_FLIGHT`] at once), so it may block.
pub trait Handler: Send + Sync + 'static {
    fn call(&self, method: &str, params: Value) -> Result<Value, RpcError>;
}

/// A program's log: its stderr lines and the host's own notes, kept across
/// restarts.
#[derive(Debug, Default)]
pub struct Log {
    lines: Mutex<VecDeque<String>>,
    /// Bumped on every line (so a page knows to redraw).
    pub seq: AtomicUsize,
}

impl Log {
    pub fn push(&self, line: impl Into<String>) {
        let mut l: String = line.into();
        if l.len() > MAX_LOG_LINE {
            let mut cut = MAX_LOG_LINE;
            while !l.is_char_boundary(cut) {
                cut -= 1;
            }
            l.truncate(cut);
            l.push('…');
        }
        let l = l.replace(|c: char| c.is_control() && c != '\t', " ");
        let mut q = self.lines.lock().unwrap();
        if q.len() >= LOG_LINES {
            q.pop_front();
        }
        q.push_back(l);
        self.seq.fetch_add(1, Ordering::Relaxed);
    }

    pub fn lines(&self) -> Vec<String> {
        self.lines.lock().unwrap().iter().cloned().collect()
    }
}

/// One running program.
pub struct Session {
    child: Mutex<Child>,
    out: SyncSender<String>,
    log: Arc<Log>,
    stopping: Arc<AtomicBool>,
    /// Lines to the program dropped because it didn't read them.
    pub dropped: Arc<AtomicUsize>,
    pub started: Instant,
    #[cfg(windows)]
    job: usize,
}

impl Session {
    /// Start the program and serve it. Fails when it can't be started.
    pub fn start(
        launch: &Launch,
        handler: Arc<dyn Handler>,
        log: Arc<Log>,
    ) -> std::io::Result<Arc<Session>> {
        let mut cmd = Command::new(&launch.program);
        cmd.args(&launch.args)
            .current_dir(&launch.dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in &launch.env {
            cmd.env(k, v);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Its own process group, so Stop ends what it started too.
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
            // Suspended until it is in its job: nothing it starts can be
            // outside Stop and the app's exit.
            cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
        }
        let mut child = proc::spawn(cmd)?;
        #[cfg(windows)]
        let job = match proc::contain(&child) {
            Ok(job) => job,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (tx, rx) = sync_channel::<String>(OUT_QUEUE);
        let s = Arc::new(Session {
            child: Mutex::new(child),
            out: tx,
            log: log.clone(),
            stopping: Arc::new(AtomicBool::new(false)),
            dropped: Arc::new(AtomicUsize::new(0)),
            started: Instant::now(),
            #[cfg(windows)]
            job,
        });
        if let Some(mut stdin) = stdin {
            let _ = std::thread::Builder::new()
                .name("native-plugin-in".into())
                .spawn(move || {
                    for line in rx {
                        if stdin
                            .write_all(line.as_bytes())
                            .and_then(|_| stdin.write_all(b"\n"))
                            .and_then(|_| stdin.flush())
                            .is_err()
                        {
                            break;
                        }
                    }
                    // Dropping stdin closes it: the program sees EOF.
                });
        }
        if let Some(err) = stderr {
            let log = log.clone();
            let _ = std::thread::Builder::new()
                .name("native-plugin-err".into())
                .spawn(move || read_log(err, &log));
        }
        if let Some(out) = stdout {
            let s2 = s.clone();
            let _ = std::thread::Builder::new()
                .name("native-plugin-out".into())
                .spawn(move || serve(out, &s2, handler));
        }
        Ok(s)
    }

    /// Send a notification (dropped if the program isn't reading).
    pub fn notify(&self, method: &str, params: Value) -> bool {
        self.send(native_api::notification(method, params))
    }

    fn send(&self, line: String) -> bool {
        if line.len() > MAX_REPLY_BYTES || self.stopping.load(Ordering::Relaxed) {
            return false;
        }
        match self.out.try_send(line) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => {
                self.dropped.fetch_add(1, Ordering::Relaxed);
                false
            }
            Err(TrySendError::Disconnected(_)) => false,
        }
    }

    /// Answer a request. Never dropped: when the program isn't reading,
    /// this waits for room (the caller is that request's own worker, or
    /// the reader, which then stops taking requests). It ends when the
    /// program is stopped.
    fn answer(&self, r: Response) {
        let mut line = serde_json::to_string(&r).unwrap_or_default();
        if line.len() > MAX_REPLY_BYTES {
            let e = Response::err(
                r.id,
                RpcError::new(code::TOO_LARGE, "the answer is too large"),
            );
            line = serde_json::to_string(&e).unwrap_or_default();
        }
        if self.stopping.load(Ordering::Relaxed) {
            return;
        }
        let _ = self.out.send(line);
    }

    /// Whether it has ended, and how.
    pub fn exited(&self) -> Option<ExitStatus> {
        self.child.lock().unwrap().try_wait().ok().flatten()
    }

    pub fn pid(&self) -> u32 {
        self.child.lock().unwrap().id()
    }

    pub fn log(&self) -> &Arc<Log> {
        &self.log
    }

    /// Stop it: a `shutdown` notification, then `grace` to exit, then its
    /// whole process group (job object) is killed. Waits for it.
    pub fn stop(&self, reason: &str, grace: Duration) {
        if self.stopping.swap(true, Ordering::Relaxed) {
            // Someone else is stopping it; still make sure it is gone.
            self.kill_all();
            return;
        }
        if self.exited().is_none() {
            let _ = self.out.try_send(native_api::notification(
                event::SHUTDOWN,
                serde_json::json!({ "reason": reason }),
            ));
            // Half the time to exit on its own, then SIGTERM to its group,
            // then the rest before everything is killed.
            let wait = |d: Duration| {
                let until = Instant::now() + d;
                while Instant::now() < until && self.exited().is_none() {
                    std::thread::sleep(Duration::from_millis(20));
                }
            };
            wait(grace / 2);
            if self.exited().is_none() {
                proc::terminate(&self.child.lock().unwrap());
                wait(grace / 2);
            }
        }
        self.kill_all();
    }

    fn kill_all(&self) {
        let mut c = self.child.lock().unwrap();
        // The group too: what the program started must not outlive it.
        proc::kill_group(&c);
        #[cfg(windows)]
        proc::end_job(self.job);
        let _ = c.kill();
        let _ = c.wait();
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Ok(mut c) = self.child.lock() {
            if c.try_wait().ok().flatten().is_none() {
                proc::kill_group(&c);
                let _ = c.kill();
                let _ = c.wait();
            }
        }
        #[cfg(windows)]
        proc::close_job(self.job);
    }
}

/// Read stderr lines into the log, at most [`LOG_PER_S`] a second.
fn read_log(err: impl Read, log: &Log) {
    let mut r = BufReader::new(err);
    let mut window = (Instant::now(), 0u32, 0u32);
    loop {
        let line = match read_line(&mut r, 4 * MAX_LOG_LINE) {
            Ok(Some(Ok(l))) => l,
            Ok(Some(Err(()))) => "(a line too long to show)".to_string(),
            Ok(None) | Err(_) => break,
        };
        if window.0.elapsed() >= Duration::from_secs(1) {
            if window.2 > 0 {
                log.push(format!("({} lines dropped)", window.2));
            }
            window = (Instant::now(), 0, 0);
        }
        window.1 += 1;
        if window.1 > LOG_PER_S {
            window.2 += 1;
            continue;
        }
        log.push(line);
    }
}

/// One line of at most `max` bytes, without its end. `Some(Err(()))`: a
/// longer line (read to its end and dropped). `None`: end of the stream.
fn read_line(r: &mut impl BufRead, max: usize) -> std::io::Result<Option<Result<String, ()>>> {
    let mut buf: Vec<u8> = Vec::new();
    let mut too_long = false;
    let mut any = false;
    loop {
        let avail = r.fill_buf()?;
        if avail.is_empty() {
            return Ok(if any {
                Some(if too_long {
                    Err(())
                } else {
                    Ok(String::from_utf8_lossy(&buf).into_owned())
                })
            } else {
                None
            });
        }
        any = true;
        let (chunk, done) = match avail.iter().position(|&b| b == b'\n') {
            Some(i) => (&avail[..i], Some(i + 1)),
            None => (avail, None),
        };
        if !too_long {
            if buf.len() + chunk.len() > max {
                too_long = true;
                buf = Vec::new();
            } else {
                buf.extend_from_slice(chunk);
            }
        }
        let used = done.unwrap_or(avail.len());
        r.consume(used);
        if done.is_some() {
            if too_long {
                return Ok(Some(Err(())));
            }
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            return Ok(Some(Ok(String::from_utf8_lossy(&buf).into_owned())));
        }
    }
}

/// Read the program's requests and answer each on a worker thread.
fn serve(out: ChildStdout, s: &Arc<Session>, handler: Arc<dyn Handler>) {
    let mut r = BufReader::new(out);
    let in_flight = Arc::new(AtomicUsize::new(0));
    let mut window = (Instant::now(), 0u32);
    let mut warned = false;
    loop {
        let line = match read_line(&mut r, MAX_REQUEST_BYTES) {
            Ok(Some(Ok(l))) => l,
            Ok(Some(Err(()))) => {
                s.answer(Response::err(
                    Value::Null,
                    RpcError::new(code::TOO_LARGE, "request line too large"),
                ));
                continue;
            }
            Ok(None) | Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        if s.stopping.load(Ordering::Relaxed) {
            break;
        }
        let req = match parse_request(&line) {
            Ok(r) => r,
            Err((id, e)) => {
                s.answer(Response::err(id, e));
                continue;
            }
        };
        // A notification from the program: nothing to answer, nothing to do.
        let Some(id) = req.id else { continue };
        if window.0.elapsed() >= Duration::from_secs(1) {
            window = (Instant::now(), 0);
        }
        window.1 += 1;
        if window.1 > MAX_REQUESTS_PER_S {
            if !warned {
                warned = true;
                s.log
                    .push("(host) too many requests a second; some were refused");
            }
            s.answer(Response::err(
                id,
                RpcError::new(code::RATE_LIMITED, "too many requests a second"),
            ));
            continue;
        }
        if in_flight.load(Ordering::Relaxed) >= MAX_IN_FLIGHT {
            s.answer(Response::err(
                id,
                RpcError::new(code::RATE_LIMITED, "too many requests at once"),
            ));
            continue;
        }
        in_flight.fetch_add(1, Ordering::Relaxed);
        let (s2, h, n) = (s.clone(), handler.clone(), in_flight.clone());
        let spawned = std::thread::Builder::new()
            .name("native-plugin-call".into())
            .spawn(move || {
                let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    h.call(&req.method, req.params)
                }))
                .unwrap_or_else(|_| Err(RpcError::new(code::INTERNAL, "the host failed")));
                n.fetch_sub(1, Ordering::Relaxed);
                s2.answer(match r {
                    Ok(v) => Response::ok(id, v),
                    Err(e) => Response::err(id, e),
                });
            });
        if spawned.is_err() {
            in_flight.fetch_sub(1, Ordering::Relaxed);
        }
    }
}

/// Starting and ending the process and what it started.
mod proc {
    use std::process::{Child, Command};

    /// Linux: the parent-death signal, so the program dies with the app
    /// even when the app is killed. It fires when the thread that started
    /// the child ends, so every program starts from one long-lived thread.
    #[cfg(target_os = "linux")]
    pub fn spawn(cmd: Command) -> std::io::Result<Child> {
        use std::os::unix::process::CommandExt;
        use std::sync::mpsc::{channel, Sender};
        use std::sync::{Mutex, OnceLock};
        type Job = (Command, Sender<std::io::Result<Child>>);
        static SPAWNER: OnceLock<Mutex<Sender<Job>>> = OnceLock::new();
        let tx = SPAWNER.get_or_init(|| {
            let (tx, rx) = channel::<Job>();
            std::thread::Builder::new()
                .name("native-plugin-spawner".into())
                .spawn(move || {
                    for (mut cmd, reply) in rx {
                        // SAFETY: prctl is async-signal-safe; nothing else runs.
                        unsafe {
                            cmd.pre_exec(|| {
                                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
                                Ok(())
                            });
                        }
                        let _ = reply.send(cmd.spawn());
                    }
                })
                .expect("native plugin spawner thread");
            Mutex::new(tx)
        });
        let (reply, answer) = channel();
        tx.lock()
            .unwrap()
            .send((cmd, reply))
            .map_err(|_| std::io::Error::other("spawner stopped"))?;
        answer
            .recv()
            .map_err(|_| std::io::Error::other("spawner stopped"))?
    }

    #[cfg(not(target_os = "linux"))]
    pub fn spawn(mut cmd: Command) -> std::io::Result<Child> {
        cmd.spawn()
    }

    /// Ask the group to end (SIGTERM).
    #[cfg(unix)]
    pub fn terminate(c: &Child) {
        // SAFETY: plain syscall on the group the child leads.
        unsafe {
            libc::kill(-(c.id() as i32), libc::SIGTERM);
        }
    }

    #[cfg(unix)]
    pub fn kill_group(c: &Child) {
        // SAFETY: as above.
        unsafe {
            libc::kill(-(c.id() as i32), libc::SIGKILL);
        }
    }

    #[cfg(not(unix))]
    pub fn terminate(_c: &Child) {}

    #[cfg(not(unix))]
    pub fn kill_group(_c: &Child) {}

    /// Windows: put the (suspended) program in a kill-on-close job object
    /// of its own, so ending the job ends everything it started, and
    /// closing MavCraft too; then let it run. Any failure: it never runs.
    #[cfg(windows)]
    pub fn contain(child: &Child) -> std::io::Result<usize> {
        let job = job_for(child)?;
        if let Err(e) = resume(child.id()) {
            end_job(job);
            close_job(job);
            return Err(e);
        }
        Ok(job)
    }

    #[cfg(windows)]
    fn job_for(child: &Child) -> std::io::Result<usize> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        // SAFETY: Win32 calls on a fresh job and the child's own handle.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let set = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if set == 0 || AssignProcessToJobObject(job, child.as_raw_handle() as _) == 0 {
                let e = std::io::Error::last_os_error();
                CloseHandle(job);
                return Err(e);
            }
            Ok(job as usize)
        }
    }

    /// Let a process started suspended run (its threads, normally one).
    #[cfg(windows)]
    fn resume(pid: u32) -> std::io::Result<()> {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
        };
        use windows_sys::Win32::System::Threading::{
            OpenThread, ResumeThread, THREAD_SUSPEND_RESUME,
        };
        // SAFETY: a thread snapshot read with its own sized entry; each
        // handle opened is closed.
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            if snap == INVALID_HANDLE_VALUE {
                return Err(std::io::Error::last_os_error());
            }
            let mut te: THREADENTRY32 = std::mem::zeroed();
            te.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
            let mut resumed = 0;
            let mut more = Thread32First(snap, &mut te);
            while more != 0 {
                if te.th32OwnerProcessID == pid {
                    let h = OpenThread(THREAD_SUSPEND_RESUME, 0, te.th32ThreadID);
                    if !h.is_null() {
                        if ResumeThread(h) != u32::MAX {
                            resumed += 1;
                        }
                        CloseHandle(h);
                    }
                }
                more = Thread32Next(snap, &mut te);
            }
            CloseHandle(snap);
            if resumed == 0 {
                return Err(std::io::Error::other("the program couldn't be started"));
            }
            Ok(())
        }
    }

    #[cfg(windows)]
    pub fn end_job(job: usize) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        if job != 0 {
            // SAFETY: the job handle is ours until close_job.
            unsafe {
                TerminateJobObject(job as _, 1);
            }
        }
    }

    #[cfg(windows)]
    pub fn close_job(job: usize) {
        use windows_sys::Win32::Foundation::CloseHandle;
        if job != 0 {
            // SAFETY: as above; closed once, in Drop.
            unsafe {
                CloseHandle(job as _);
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::native_api::method;
    use serde_json::json;

    struct Echo;
    impl Handler for Echo {
        fn call(&self, m: &str, params: Value) -> Result<Value, RpcError> {
            match m {
                method::HELLO => Ok(json!({ "api": 1 })),
                "slow" => {
                    std::thread::sleep(Duration::from_millis(300));
                    Ok(Value::Null)
                }
                _ => Err(RpcError::new(code::METHOD_NOT_FOUND, m)),
            }
            .map(|v| {
                if params.is_null() {
                    v
                } else {
                    json!({ "got": v, "params": params })
                }
            })
        }
    }

    fn script(name: &str, body: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("mcp-native-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("helper.sh");
        std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        (dir, p)
    }

    fn launch(dir: &std::path::Path, p: &std::path::Path) -> Launch {
        Launch {
            program: p.to_path_buf(),
            args: vec![],
            dir: dir.to_path_buf(),
            env: vec![("MAVCRAFT_PLUGIN_ID".into(), "dev.x.y".into())],
        }
    }

    fn wait_for(log: &Log, what: &str) -> bool {
        let until = Instant::now() + Duration::from_secs(10);
        while Instant::now() < until {
            if log.lines().iter().any(|l| l.contains(what)) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[test]
    fn serves_calls_logs_stderr_and_stops_the_group() {
        // Calls hello, writes each answer to stderr (the log), starts a
        // child that would outlive it, then waits for stdin to close.
        let (dir, p) = script(
            "serve",
            r#"echo "starting $MAVCRAFT_PLUGIN_ID" >&2
sleep 300 &
echo $! > child.pid
echo '{"jsonrpc":"2.0","id":1,"method":"hello"}'
read -r line; echo "got $line" >&2
echo '{"jsonrpc":"2.0","id":2,"method":"nope"}'
read -r line; echo "got $line" >&2
echo 'garbage'
read -r line; echo "got $line" >&2
while read -r line; do echo "in $line" >&2; done"#,
        );
        let log = Arc::new(Log::default());
        let s = Session::start(&launch(&dir, &p), Arc::new(Echo), log.clone()).unwrap();
        assert!(wait_for(&log, "starting dev.x.y"));
        assert!(
            wait_for(&log, r#""id":1,"result":{"api":1}"#),
            "{:?}",
            log.lines()
        );
        assert!(wait_for(
            &log,
            &format!("\"code\":{}", code::METHOD_NOT_FOUND)
        ));
        assert!(wait_for(&log, &format!("\"code\":{}", code::PARSE)));
        assert!(s.notify(event::TELEMETRY, json!({ "vehicles": [] })));
        assert!(wait_for(
            &log,
            r#"in {"jsonrpc":"2.0","method":"telemetry""#
        ));
        assert!(s.exited().is_none());
        let grandchild: i32 = {
            let until = Instant::now() + Duration::from_secs(5);
            loop {
                if let Ok(t) = std::fs::read_to_string(dir.join("child.pid")) {
                    if let Ok(n) = t.trim().parse() {
                        break n;
                    }
                }
                assert!(Instant::now() < until);
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        s.stop("test", Duration::from_millis(500));
        assert!(s.exited().is_some());
        // The program's own child went with its group.
        let until = Instant::now() + Duration::from_secs(5);
        // SAFETY: signal 0 only checks whether the process exists.
        while unsafe { libc::kill(grandchild, 0) } == 0 {
            assert!(Instant::now() < until, "the program's child outlived it");
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn floods_and_long_lines_are_refused() {
        let (dir, p) = script(
            "flood",
            r#"i=0
while [ $i -lt 70 ]; do echo "{\"jsonrpc\":\"2.0\",\"id\":$i,\"method\":\"hello\"}"; i=$((i+1)); done
head -c 300000 /dev/zero | tr '\0' 'x'; echo
while read -r line; do echo "in $line" >&2; done"#,
        );
        let log = Arc::new(Log::default());
        let s = Session::start(&launch(&dir, &p), Arc::new(Echo), log.clone()).unwrap();
        assert!(wait_for(&log, &format!("\"code\":{}", code::RATE_LIMITED)));
        assert!(wait_for(&log, &format!("\"code\":{}", code::TOO_LARGE)));
        assert!(wait_for(&log, "too many requests a second"));
        s.stop("test", Duration::from_millis(200));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_program_that_ends_is_seen_and_a_missing_one_fails() {
        let (dir, p) = script("exit", "echo bye >&2; exit 3");
        let log = Arc::new(Log::default());
        let s = Session::start(&launch(&dir, &p), Arc::new(Echo), log.clone()).unwrap();
        let until = Instant::now() + Duration::from_secs(5);
        let st = loop {
            if let Some(st) = s.exited() {
                break st;
            }
            assert!(Instant::now() < until);
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(st.code(), Some(3));
        assert!(wait_for(&log, "bye"));
        let missing = Launch {
            program: dir.join("nope"),
            ..launch(&dir, &p)
        };
        assert!(Session::start(&missing, Arc::new(Echo), log).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn retries_back_off_then_stop() {
        assert_eq!(retry_delay(0), None);
        assert_eq!(retry_delay(1), Some(Duration::from_secs(2)));
        assert_eq!(retry_delay(2), Some(Duration::from_secs(10)));
        assert_eq!(retry_delay(3), Some(Duration::from_secs(30)));
        assert_eq!(retry_delay(4), None);
    }

    #[test]
    fn long_lines_are_cut_in_the_log() {
        let log = Log::default();
        log.push("é".repeat(400));
        let l = &log.lines()[0];
        assert!(l.len() <= MAX_LOG_LINE + 3);
        for i in 0..(LOG_LINES + 5) {
            log.push(format!("{i}"));
        }
        assert_eq!(log.lines().len(), LOG_LINES);
    }
}
