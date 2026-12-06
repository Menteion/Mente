//! The one place the workspace starts threads or asks how many cores the machine has, so that
//! work on more than one thread at once is work the test runner knows of.
//!
//! nextest runs the tests side by side, one test on each core. A test that spreads its own work
//! over more threads besides puts more threads than cores on the machine, and the time the tests
//! next to it get then depends on what else runs: on a runner with four cores, their times and the
//! limits of `.config/nextest.toml` measure the schedule, not the test. So a test that runs more
//! than one item through [`threads_for`] or [`parallel`], or more than one thread through
//! [`concurrently`], must be in the group `all-cores` of `.config/nextest.toml`, whose tests run
//! alone, each taking every test thread; under nextest, any other test that does fails and says
//! so, and so does a process it starts, which inherits its environment. Whether a test does
//! depends on its items and threads, not on the machine's cores, so it fails or passes alike on
//! every machine.
//!
//! The other threads this crate starts cannot run work beside their caller: [`alone`] runs a
//! closure on a thread with a stack of the size asked and waits for it, and the readers
//! ([`read_to_end_beside`], [`lines_beside`], [`append_beside`]) take no closure, only a child
//! process's standard output or error ([`Pipe`], which no other type can implement), so the
//! only work they do is waiting for its bytes.
//!
//! It is also the one place a child process's standard input is set, piped or closed:
//! [`output_with_input`] runs a child with its input and takes a child that ends before it reads
//! that input, as a program refusing its arguments does, for the child's answer; [`Fed`] holds a
//! worker that reads its input in a loop, written only through [`Fed::send`], which tells that
//! end apart the same way; and [`output_within`] runs a child with its input closed, waited for or
//! stopped at a limit. A raw write of a child's input races the child's end, and so passes or fails
//! by timing (`docs/escapes/child-input-race.md`).
//!
//! Clippy's `disallowed-methods` (clippy.toml) bans `std::thread::available_parallelism`,
//! `std::thread::spawn` and the `spawn` methods of `std::thread::Builder` and `std::thread::Scope`,
//! and the workspace forbids that lint (Cargo.toml), so that no `allow`, `expect` or lint group can
//! lower it in any other crate; this crate alone denies it, and names each use with `#[expect]`.
//! clippy.toml also bans `std::env::set_var`, `std::env::remove_var` and
//! `std::process::Command::env_clear`, which could hide from a test, or from an `mn` it starts,
//! the variables the group check reads, and `std::process::Command::stdin` and `std::io::pipe`,
//! which would give a child's input outside this crate.
//!
//! The check runs in every build of `mn`, not only in tests: under any nextest run, its own or
//! another project's, `mn fuzz --jobs 2` or `mn test --mutate` over several programs panics with
//! the message below unless the test that started it is in a group named `all-cores`; outside
//! nextest it never fires. It counts threads, not processes: a test that starts several child
//! processes before waiting for any runs work at once without it, which no test does today.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::{
    Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Output, Stdio,
};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

/// The test group of `.config/nextest.toml` whose tests run alone, given every core.
pub const GROUP: &str = "all-cores";

/// The stack every thread that runs a phase of the compiler takes: `mn`'s work, the workers of
/// [`parallel`] and [`concurrently`], and the tests'. Every phase after the parser recurses over
/// a function's tree, which the parser cuts at the nesting limit (`NESTING_LIMIT`, `grammar.md`
/// item 8), so the stack a phase needs is bounded by the limit times its cost per level. Measured
/// in a debug build on Windows, on a chain of `+` of 64, 128 and 255 links, run on a thread of
/// the least stack it passes on:
///
/// | Phase | 64 links | 128 | 255 | Per level |
/// |---|---|---|---|---|
/// | the parser | 20 KiB | 20 | 20 | none: it reads in loops |
/// | names and types | 132 | 324 | 580 | about 2.3 KiB |
/// | the whole check, Tier 1 included | 324 | 580 | 1,092 | about 4 KiB |
/// | the lowering | 772 | 1,476 | 2,948 | about 11.4 KiB |
/// | the native build | 196 | 196 | 196 | none |
///
/// The lowering's 11.4 KiB a level, rounded up to 12 KiB, held a program at the limit on x86-64
/// Linux and Windows but not on AArch64 Linux, whose debug frames are larger: there 3 MiB
/// overflowed (CI of pull request 225's fourth round). So the cost per level is set past every
/// platform CI builds, 16 KiB, and the stack is the limit times it, [`MEASURED_STACK`], 4 MiB,
/// times a margin of four, 16 MiB. Half the measured stack, 2 MiB, overflowed on all three
/// platforms in that pull request's first round. A program at the limit runs through
/// every phase and execution path on the measured stack alone, without the margin, in a test
/// (`test_a_program_at_the_nesting_limit_runs_on_the_measured_stack` in mente-cli), on every
/// platform CI builds, so that a phase whose cost per level outgrows the measure fails there
/// before it eats the margin users run with. The default stack of a thread, 2 MiB, held none of
/// the lowering's 2,948 KiB at the limit, on any of the three platforms.
pub const WORK_STACK: usize = MEASURED_STACK * MARGIN;

/// The stack a program at the nesting limit needs by the measure [`WORK_STACK`] is derived from:
/// the limit times the costliest phase's stack per level, with no margin. Only the test that
/// holds the measure runs on it ([`Stack::MEASURED`]).
pub const MEASURED_STACK: usize = mente_syntax::body::NESTING_LIMIT as usize * COST_PER_LEVEL;

/// The costliest phase's stack per level of nesting, the lowering's in a debug build, set past
/// every platform CI builds.
const COST_PER_LEVEL: usize = 16 << 10;

/// How many times the measured stack the work stack holds.
const MARGIN: usize = 4;

/// The stack of each thread the reference interpreter runs on, a segment of its run: room for
/// 1024 of its steps, each at most 48 KiB of host stack in the build that takes the most, which
/// `mente-interp`'s `host` measures (`STEP`) and holds this size to, so that a deep run starts
/// few segments: 1024 times 48 KiB, 48 MiB, written as the number itself so that no mutant of an
/// operator here leaves the interpreter a segment it cannot even build with (its margin is taken
/// from it at compile time); `test_a_segment_is_room_for_1024_steps` there and
/// `test_each_stack_names_its_bytes` here hold it. It runs no phase of the compiler, so it takes
/// no [`WORK_STACK`].
pub const SEGMENT_STACK: usize = 50_331_648;

/// The stack of a thread [`alone`] starts: one of the named stacks below, each of a size this
/// crate states with its reason. There is no default and no other size, since no caller can make
/// one: a thread that runs a phase of the compiler takes the work stack, and the interpreter's
/// segments take theirs, so that no phase is started on the system's default stack, which held
/// none of a program at the nesting limit, nor on a size a caller made up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stack(usize);

impl Stack {
    /// [`WORK_STACK`]: every thread that runs a phase of the compiler, the fuzzer's included.
    pub const WORK: Stack = Stack(WORK_STACK);
    /// [`MEASURED_STACK`], the work stack without its margin: only for the test that holds a
    /// program at the nesting limit to the cost per level the work stack is derived from.
    pub const MEASURED: Stack = Stack(MEASURED_STACK);
    /// [`SEGMENT_STACK`]: a segment of the reference interpreter's run.
    pub const SEGMENT: Stack = Stack(SEGMENT_STACK);

    /// The bytes of the stack.
    pub fn bytes(self) -> usize {
        self.0
    }
}

/// A child process's standard output or error, the only things the readers read: a type whose
/// `read` did work would run that work beside the caller, so no other type may implement this.
pub trait Pipe: sealed::Sealed + Read + Send + 'static {}

impl Pipe for ChildStdout {}
impl Pipe for ChildStderr {}

mod sealed {
    pub trait Sealed {}
    impl Sealed for std::process::ChildStdout {}
    impl Sealed for std::process::ChildStderr {}
}

/// How many threads `items` pieces of work spread over every core run on: one for each core the
/// machine has (1 if it does not say), no more than the items, and at least one. More than one
/// item fails a test that nextest runs beside others.
#[expect(
    clippy::disallowed_methods,
    reason = "the one place that reads the machine's core count"
)]
pub fn threads_for(items: usize) -> usize {
    if items > 1 {
        held_to_the_group();
    }
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    cores.min(items).max(1)
}

/// `f(0)` to `f(threads - 1)`, each on a thread of its own, all at once; what each returned, or
/// its panic, in that order. More than one thread fails a test that nextest runs beside others.
#[expect(
    clippy::disallowed_methods,
    reason = "the one place that starts threads which run at once"
)]
pub fn concurrently<U: Send>(
    threads: usize,
    f: impl Fn(usize) -> U + Sync,
) -> Vec<std::thread::Result<U>> {
    if threads > 1 {
        held_to_the_group();
    }
    let f = &f;
    std::thread::scope(|s| {
        let handles: Vec<_> = (0..threads)
            .map(|k| {
                let worker = std::thread::Builder::new().stack_size(WORK_STACK);
                match worker.spawn_scoped(s, move || f(k)) {
                    Ok(handle) => handle,
                    Err(e) => panic!("could not start a worker: {}", e),
                }
            })
            .collect();
        handles.into_iter().map(|h| h.join()).collect()
    })
}

/// `f` on every item, spread over [`threads_for`] threads, the results in the items' order. A
/// panic of `f` is raised again here, once every thread has stopped.
pub fn parallel<T: Send, U: Send>(items: Vec<T>, f: impl Fn(T) -> U + Sync) -> Vec<U> {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let count = items.len();
    let threads = threads_for(count);
    let next = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<T>>> = items.into_iter().map(|t| Mutex::new(Some(t))).collect();
    let mut done: Vec<(usize, U)> = Vec::with_capacity(count);
    for joined in concurrently(threads, |_| {
        let mut mine = Vec::new();
        loop {
            let k = next.fetch_add(1, Ordering::Relaxed);
            let Some(slot) = slots.get(k) else {
                return mine;
            };
            // Each slot is taken once, by the thread that drew its index; nothing panics while
            // its lock is held, so the lock is never poisoned.
            if let Some(item) = slot.lock().ok().and_then(|mut held| held.take()) {
                mine.push((k, f(item)));
            }
        }
    }) {
        match joined {
            Ok(mine) => done.extend(mine),
            Err(panic) => std::panic::resume_unwind(panic),
        }
    }
    assert_eq!(done.len(), count, "parallel lost an item");
    done.sort_by_key(|(k, _)| *k);
    done.into_iter().map(|(_, u)| u).collect()
}

/// `f` on a thread of its own, named `name` and on the stack `stack` names, which the caller waits
/// for: what `f` returned or its panic, or why the thread could not start. Only one of the two
/// threads works at a time, so no test needs the group for it.
#[expect(
    clippy::disallowed_methods,
    reason = "the one place that starts a thread the caller waits for"
)]
pub fn alone<T: Send>(
    name: Option<&str>,
    stack: Stack,
    f: impl FnOnce() -> T + Send,
) -> std::io::Result<std::thread::Result<T>> {
    let mut builder = std::thread::Builder::new().stack_size(stack.bytes());
    if let Some(name) = name {
        builder = builder.name(name.to_string());
    }
    std::thread::scope(|s| builder.spawn_scoped(s, f).map(|handle| handle.join()))
}

/// Reads `pipe` to its end on a thread of its own, beside the caller, so that a child process
/// printing more than a pipe holds is not stopped in its write while the caller waits for it.
/// Joining the handle gives the bytes read, or the error of a read that failed.
#[expect(
    clippy::disallowed_methods,
    reason = "the one place that starts a reader of a pipe"
)]
pub fn read_to_end_beside(mut pipe: impl Pipe) -> JoinHandle<io::Result<Vec<u8>>> {
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        pipe.read_to_end(&mut bytes).map(|_| bytes)
    })
}

/// The bytes a reader of [`read_to_end_beside`] gives, none where there was no pipe to read; a
/// reader that panicked panics here.
fn joined(reader: Option<JoinHandle<io::Result<Vec<u8>>>>) -> io::Result<Vec<u8>> {
    match reader {
        Some(r) => r
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic)),
        None => Ok(Vec::new()),
    }
}

/// Runs `command` with `input` on its standard input, and gives its status, output and error,
/// read beside the write, so that a child that writes much before it reads all its input cannot
/// stall it. A child may end before it reads its input, as a program refusing its arguments does,
/// which closes the pipe: the write then breaks the pipe, and that is the child's answer, which
/// its status and output give, never an error. Any other failure to write, which kills the child,
/// or to read its output or error, is an error, given once the child has ended.
#[expect(
    clippy::disallowed_methods,
    reason = "the one place a child's input is piped"
)]
pub fn output_with_input(command: &mut Command, input: &[u8]) -> io::Result<Output> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = child.stdout.take().map(read_to_end_beside);
    let stderr = child.stderr.take().map(read_to_end_beside);
    // The input is written, then closed when `stdin` drops, before the child is waited for.
    let written = match child.stdin.take() {
        Some(mut stdin) => delivered(stdin.write_all(input)).map(|_| ()),
        None => Ok(()),
    };
    // A child whose input failed is not waited for: `ended` stops it.
    let status = written.and_then(|()| child.wait());
    ended(child);
    let (stdout, stderr) = (joined(stdout), joined(stderr));
    Ok(Output {
        status: status?,
        stdout: stdout?,
        stderr: stderr?,
    })
}

/// What a write of a child's input comes to: `true` where the child took it; `false` where the
/// pipe broke, the child having closed its input before it read it, which is its answer or its
/// end and so no error; and the error of every other failure.
fn delivered(written: io::Result<()>) -> io::Result<bool> {
    match written {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => Ok(false),
        Err(e) => Err(e),
    }
}

/// `child`'s status if it exits within `limit`, and `None` if it has not by then: a millisecond
/// at a time, at most `limit` of them; sleeping can only make the wait longer.
fn within(child: &mut Child, limit: Duration) -> io::Result<Option<ExitStatus>> {
    for _ in 0..limit.as_millis() {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    Ok(None)
}

/// Gives up `child` once its wait is over, however it went. A child not seen to exit is stopped
/// and waited for first: one past its limit, or whose input or wait failed. The child's own state
/// decides, not the way its wait went, so that no reader of its output waits on a child left
/// running. A child that exited keeps its status, which std holds from its wait.
fn ended(mut child: Child) {
    if !matches!(child.try_wait(), Ok(Some(_))) {
        child.kill().ok();
        child.wait().ok();
    }
}

/// How long [`Fed::stop`] gives a child to end of itself once its input is closed, before it is
/// killed.
const STOP_GRACE: Duration = Duration::from_secs(2);

/// A child fed its input in a loop, a worker, as `mn fuzz`'s is. Its input is written only
/// through [`Fed::send`], which tells a child that has closed its input from a failure, and no
/// handle to it is given out; its output and error are given once, at [`Fed::spawn`], for the
/// caller to read beside it.
pub struct Fed {
    child: Child,
    stdin: ChildStdin,
}

impl Fed {
    /// Starts `command` with its input, output and error piped, and gives the child with its
    /// output and error.
    #[expect(
        clippy::disallowed_methods,
        reason = "the one place a child's input is piped"
    )]
    pub fn spawn(command: &mut Command) -> io::Result<(Fed, ChildStdout, ChildStderr)> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            child.kill().ok();
            child.wait().ok();
            return Err(io::Error::other("the child has no pipes"));
        };
        Ok((Fed { child, stdin }, stdout, stderr))
    }

    /// Writes `bytes` to the child's input and flushes it: `true` where the child took them,
    /// `false` where it had closed its input, its end, and an error for any other failure.
    pub fn send(&mut self, bytes: &[u8]) -> io::Result<bool> {
        delivered(
            self.stdin
                .write_all(bytes)
                .and_then(|()| self.stdin.flush()),
        )
    }

    /// Closes the child's input and waits for it to end, as a worker ends at the end of its input.
    pub fn finish(self) -> io::Result<ExitStatus> {
        let Fed { mut child, stdin } = self;
        drop(stdin);
        child.wait()
    }

    /// Stops the child, and gives how it ended: its input is closed, and it has [`STOP_GRACE`] to
    /// end of itself, as an idle worker does at the end of its input; one still running then,
    /// busy, is killed. So an idle child is never killed in its own exit, where an instrumented
    /// build writes its coverage profile, which a kill there leaves half written (the Coverage
    /// job's "file header is corrupt", 2026-12-06). A busy child, or one [`ended`] kills past its
    /// limit, still can be; the Coverage job drops such a profile by name, within a budget.
    pub fn stop(self) -> io::Result<ExitStatus> {
        let Fed { mut child, stdin } = self;
        drop(stdin);
        if let Ok(Some(status)) = within(&mut child, STOP_GRACE) {
            return Ok(status);
        }
        child.kill().ok();
        child.wait()
    }
}

/// Runs `command` with its input closed and its output and error read beside it, so that a child
/// printing more than a pipe holds is not stopped in its write while this waits, and gives its
/// status, output and error; with a `limit`, a child that runs longer is stopped and gives
/// `None`. A failed read of its output or error is an error whichever way it is waited for, as for
/// a child given its input ([`output_with_input`]).
#[expect(
    clippy::disallowed_methods,
    reason = "the one place a child's input is set, here closed"
)]
pub fn output_within(command: &mut Command, limit: Option<Duration>) -> io::Result<Option<Output>> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = child.stdout.take().map(read_to_end_beside);
    let stderr = child.stderr.take().map(read_to_end_beside);
    let waited = match limit {
        None => child.wait().map(Some),
        Some(limit) => within(&mut child, limit),
    };
    ended(child);
    let (stdout, stderr) = (joined(stdout), joined(stderr));
    let Some(status) = waited? else {
        return Ok(None);
    };
    Ok(Some(Output {
        status,
        stdout: stdout?,
        stderr: stderr?,
    }))
}

/// Reads `pipe` line by line on a thread of its own, beside the caller, sending each line as it
/// comes; the channel closes at the pipe's end, at a read that fails, or when the receiver is
/// dropped.
#[expect(
    clippy::disallowed_methods,
    reason = "the one place that starts a reader of a pipe"
)]
pub fn lines_beside(pipe: impl Pipe) -> Receiver<String> {
    let (tx, lines) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(pipe).lines() {
            let Ok(line) = line else { break };
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    lines
}

/// Reads `pipe` on a thread of its own, beside the caller, appending what it reads to `tail`
/// (lossily, as UTF-8) until the pipe's end or a read that fails.
#[expect(
    clippy::disallowed_methods,
    reason = "the one place that starts a reader of a pipe"
)]
pub fn append_beside(mut pipe: impl Pipe, tail: Arc<Mutex<String>>) -> JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = pipe.read(&mut buf) {
            if n == 0 {
                break;
            }
            if let Ok(mut t) = tail.lock() {
                t.push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        }
    })
}

/// Fails the test, under nextest, unless it is a test of [`GROUP`].
fn held_to_the_group() {
    let nextest = std::env::var_os("NEXTEST");
    let group = std::env::var("NEXTEST_TEST_GROUP").ok();
    if let Err(problem) = may_use_every_core(nextest.is_some(), group.as_deref()) {
        panic!("{}", problem);
    }
}

/// Whether a process may run work on more than one thread at once: always outside nextest; under
/// it, only in a test of [`GROUP`], or a process such a test started.
fn may_use_every_core(under_nextest: bool, group: Option<&str>) -> Result<(), String> {
    if !under_nextest || group == Some(GROUP) {
        return Ok(());
    }
    Err(format!(
        "this test runs work on more than one thread while nextest runs other tests beside it \
         (its test group is {}): name it in the override of .config/nextest.toml that puts tests \
         in the group `{}`, and in ALL_CORES_TESTS of .github/scripts/policy/test-runs.test.mjs, so that it \
         runs alone. An ignored test runs through `cargo test`, outside nextest, and a nextest \
         older than 0.9.90 names no group",
        group.map_or("unknown".to_string(), |g| format!("`{}`", g)),
        GROUP
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A write the child took is told from a broken pipe, the child's answer or end, and both
    /// from every other failure to write its input: one no child can be made to give, so it is
    /// held here.
    #[test]
    fn test_only_a_broken_pipe_is_taken_for_the_childs_answer() {
        assert_eq!(delivered(Ok(())).map_err(|e| e.kind()), Ok(true));
        assert_eq!(
            delivered(Err(io::Error::from(io::ErrorKind::BrokenPipe))).map_err(|e| e.kind()),
            Ok(false)
        );
        for kind in [
            io::ErrorKind::PermissionDenied,
            io::ErrorKind::Other,
            io::ErrorKind::WriteZero,
        ] {
            assert_eq!(
                delivered(Err(io::Error::from(kind))).map_err(|e| e.kind()),
                Err(kind)
            );
        }
    }

    /// A child that reads its input to its end and prints it: `cat`, or `findstr` on Windows.
    fn echo() -> Command {
        if cfg!(windows) {
            let mut c = Command::new("findstr");
            c.arg("^");
            c
        } else {
            Command::new("cat")
        }
    }

    /// A fed child takes what is sent while it reads, and ends at the end of its input; one that
    /// has ended without reading is told by its closed input, however much is sent, never as a
    /// failure. A worker that fails gives its own status at its end.
    #[test]
    fn test_a_fed_child_takes_its_input_or_has_closed_it() {
        let (mut fed, stdout, _stderr) = Fed::spawn(&mut echo()).unwrap();
        let out = read_to_end_beside(stdout);
        assert!(fed.send(b"fed\n").unwrap());
        assert!(fed.finish().unwrap().success());
        assert_eq!(
            String::from_utf8_lossy(&out.join().unwrap().unwrap()).trim(),
            "fed"
        );
        let exe = std::env::current_exe().unwrap();
        let (mut fed, stdout, _stderr) = Fed::spawn(Command::new(&exe).arg("--list")).unwrap();
        let listed = read_to_end_beside(stdout);
        assert!(!fed.send(&vec![b'x'; 2 << 20]).unwrap());
        fed.stop().unwrap();
        assert!(!listed.join().unwrap().unwrap().is_empty());
        // A worker that fails gives its own status when it ends, not a success.
        let (fed, _stdout, _stderr) =
            Fed::spawn(Command::new(&exe).arg("--no-such-option")).unwrap();
        assert!(!fed.finish().unwrap().success());
    }

    /// A child stopped at the end of its input ends of itself, as an idle worker does, and is not
    /// killed in its exit, where an instrumented build writes its coverage profile; one still busy
    /// after the grace is killed then, not before.
    #[test]
    fn test_a_stopped_child_ends_of_itself_or_is_killed_after_its_grace() {
        let (mut fed, stdout, _stderr) = Fed::spawn(&mut echo()).unwrap();
        let out = read_to_end_beside(stdout);
        assert!(fed.send(b"fed\n").unwrap());
        let status = fed.stop().unwrap();
        assert!(status.success(), "the idle child was killed: {:?}", status);
        assert_eq!(
            String::from_utf8_lossy(&out.join().unwrap().unwrap()).trim(),
            "fed"
        );
        let (fed, _stdout, _stderr) = Fed::spawn(&mut long()).unwrap();
        let started = std::time::Instant::now();
        assert!(!fed.stop().unwrap().success());
        let took = started.elapsed();
        assert!(
            took >= STOP_GRACE && took < Duration::from_secs(20),
            "{:?}",
            took
        );
    }

    /// A child that runs half a minute, printing as it goes on Windows.
    fn long() -> Command {
        if cfg!(windows) {
            let mut c = Command::new("ping");
            c.args(["-n", "30", "127.0.0.1"]);
            c
        } else {
            let mut c = Command::new("sleep");
            c.arg("30");
            c
        }
    }

    /// A child given up before it was seen to exit, as one whose wait failed is, is stopped, so
    /// that the reader of its output ends at once rather than when the child would.
    #[test]
    fn test_a_child_given_up_without_exiting_is_stopped() {
        let mut child = long().stdout(Stdio::piped()).spawn().unwrap();
        let stdout = child.stdout.take().map(read_to_end_beside);
        let started = std::time::Instant::now();
        ended(child);
        joined(stdout).unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "{:?}",
            started.elapsed()
        );
    }

    /// A child run with its input closed gives its status and output, waited for or within a
    /// limit; one that runs past its limit is stopped and gives none.
    #[test]
    fn test_a_child_is_waited_for_or_stopped_at_its_limit() {
        let exe = std::env::current_exe().unwrap();
        let name = "test_a_child_is_waited_for_or_stopped_at_its_limit";
        for limit in [None, Some(Duration::from_secs(60))] {
            let out = output_within(Command::new(&exe).arg("--list"), limit)
                .unwrap()
                .unwrap();
            assert!(out.status.success(), "{:?}", limit);
            assert!(
                String::from_utf8_lossy(&out.stdout).contains(name),
                "{:?}",
                limit
            );
        }
        // With its input closed, the echo ends at once, printing nothing.
        let out = output_within(&mut echo(), None).unwrap().unwrap();
        assert!(out.stdout.is_empty(), "{:?}", out);
        let started = std::time::Instant::now();
        assert!(output_within(&mut long(), Some(Duration::from_millis(200)))
            .unwrap()
            .is_none());
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "{:?}",
            started.elapsed()
        );
    }

    /// A child that ends before it reads its input gives its answer however much input is fed
    /// it: two MiB, more than any platform's pipe holds (a 64 KiB-page Linux kernel's holds one),
    /// so the write must outlast the child, and the broken pipe is the child's answer
    /// (`docs/escapes/child-input-race.md`). A child that does not start is the caller's error.
    #[test]
    fn test_a_child_that_ends_before_reading_its_input_gives_its_answer() {
        let exe = std::env::current_exe().unwrap();
        // The test binary's `--list` prints its tests and ends, reading nothing of its input.
        let out =
            output_with_input(Command::new(&exe).arg("--list"), &vec![b'x'; 2 << 20]).unwrap();
        assert!(out.status.success(), "{:?}", out.status);
        let listed = String::from_utf8_lossy(&out.stdout);
        assert!(
            listed.contains("test_a_child_that_ends_before_reading_its_input_gives_its_answer"),
            "{}",
            listed
        );
        assert!(output_with_input(
            &mut Command::new(exe.with_file_name("no-such-program")),
            b"x"
        )
        .is_err());
    }

    #[test]
    fn test_only_a_test_of_the_group_may_use_every_core_under_nextest() {
        assert_eq!(may_use_every_core(false, None), Ok(()));
        assert_eq!(may_use_every_core(false, Some("@global")), Ok(()));
        assert_eq!(may_use_every_core(true, Some(GROUP)), Ok(()));
        for group in [None, Some("@global"), Some("all-cores-2"), Some("")] {
            let problem = may_use_every_core(true, group).unwrap_err();
            assert!(problem.contains(".config/nextest.toml"), "{}", problem);
            assert!(problem.contains("ALL_CORES_TESTS"), "{}", problem);
        }
    }

    #[test]
    fn test_one_item_or_one_thread_runs_in_any_test() {
        // None of these asks whether the test may use every core, so none fails under nextest.
        assert_eq!(threads_for(0), 1);
        assert_eq!(threads_for(1), 1);
        let ran: Vec<usize> = concurrently(1, |k| k + 7)
            .into_iter()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(ran, vec![7]);
        assert!(concurrently(0, |k| k).is_empty());
        assert_eq!(parallel(vec![5], |x: u32| x * 3), vec![15]);
        assert_eq!(parallel(Vec::<u32>::new(), |x| x), Vec::<u32>::new());
    }

    #[test]
    fn test_more_than_one_item_or_thread_fails_a_test_outside_the_group_under_nextest() {
        // This test is in no group. Under nextest (the required jobs and the mutation runs), each
        // call must fail; under `cargo test` each may run, and returns what it ran.
        let under_nextest = std::env::var_os("NEXTEST").is_some();
        let spread = std::panic::catch_unwind(|| threads_for(2));
        let at_once = std::panic::catch_unwind(|| concurrently(2, |k| k * 10));
        let mapped = std::panic::catch_unwind(|| parallel(vec![1, 2, 3], |x: u32| x + 1));
        if under_nextest {
            assert!(spread.is_err() && at_once.is_err() && mapped.is_err());
        } else {
            assert!(matches!(spread, Ok(1..=2)), "{:?}", spread);
            let at_once: Vec<usize> = at_once.unwrap().into_iter().map(|r| r.unwrap()).collect();
            assert_eq!(at_once, vec![0, 10]);
            assert_eq!(mapped.unwrap(), vec![2, 3, 4]);
            // A panic among several items comes back once every thread has stopped.
            let raised = std::panic::catch_unwind(|| {
                parallel(vec![1u32, 2, 3, 4], |x| {
                    assert!(x != 3, "planted");
                    x
                })
            });
            assert!(raised.is_err());
        }
    }

    /// The workers of [`concurrently`] and [`parallel`] run on the work stack: one item's work
    /// holds an array of 3 MiB, which a thread's default stack of 2 MiB would not.
    #[test]
    fn test_the_workers_run_on_the_work_stack() {
        let held = parallel(vec![1u8], |b| {
            let big = [b; 3 << 20];
            std::hint::black_box(&big)
                .iter()
                .map(|&x| usize::from(x))
                .sum::<usize>()
        });
        assert_eq!(held, vec![3 << 20]);
    }

    /// Each stack names its bytes: the work stack is the measured stack times the margin, and the
    /// interpreter's segment is room for 1024 of its steps.
    #[test]
    fn test_each_stack_names_its_bytes() {
        assert_eq!(Stack::WORK.bytes(), WORK_STACK);
        assert_eq!(Stack::MEASURED.bytes(), MEASURED_STACK);
        assert_eq!(WORK_STACK, MEASURED_STACK * MARGIN);
        assert_eq!(
            MEASURED_STACK,
            mente_syntax::body::NESTING_LIMIT as usize * (16 << 10)
        );
        assert_eq!(Stack::SEGMENT.bytes(), 48 << 20);
    }

    #[test]
    fn test_a_panic_of_the_work_is_raised_once_every_thread_has_stopped() {
        // One item, so that the test needs no group: the panic comes back through the join.
        let raised = std::panic::catch_unwind(|| parallel(vec![0u32], |_| panic!("planted")));
        assert!(raised.is_err());
        let joined = concurrently(1, |_| -> u32 { panic!("planted") });
        assert!(joined[0].is_err());
    }

    #[test]
    fn test_a_thread_alone_has_its_name_and_stack_and_is_waited_for() {
        let mut written = 0;
        let named = alone(Some("worker"), Stack::WORK, || {
            // The work stack holds an array of 3 MiB, which the default 2 MiB would not.
            let big = [1u8; 3 << 20];
            written = big.iter().map(|&b| b as usize).sum::<usize>();
            std::thread::current().name().map(str::to_string)
        })
        .unwrap()
        .unwrap();
        assert_eq!(named.as_deref(), Some("worker"));
        // The caller waited: what the thread wrote is there.
        assert_eq!(written, 3 << 20);
        assert!(alone(None, Stack::WORK, || panic!("planted"))
            .unwrap()
            .is_err());
        assert_eq!(alone(None, Stack::MEASURED, || 5).unwrap().unwrap(), 5);
    }

    /// This test binary run as a child: `--list` prints its tests to standard output, and an
    /// option it does not know prints an error to standard error.
    fn child(arg: &str) -> std::process::Child {
        std::process::Command::new(std::env::current_exe().unwrap())
            .arg(arg)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap()
    }

    #[test]
    fn test_the_readers_give_what_the_pipe_held() {
        let name = "test_the_readers_give_what_the_pipe_held";
        let mut listed = child("--list");
        let bytes = read_to_end_beside(listed.stdout.take().unwrap());
        let bytes = String::from_utf8(bytes.join().unwrap().unwrap()).unwrap();
        listed.wait().unwrap();
        assert!(bytes.contains(name), "{}", bytes);
        let mut listed = child("--list");
        let lines: Vec<String> = lines_beside(listed.stdout.take().unwrap()).iter().collect();
        listed.wait().unwrap();
        assert!(lines.iter().any(|l| l.contains(name)), "{:?}", lines);
        let mut refused = child("--no-such-option-here");
        let tail = Arc::new(Mutex::new(String::from(">")));
        append_beside(refused.stderr.take().unwrap(), Arc::clone(&tail))
            .join()
            .unwrap();
        refused.wait().unwrap();
        let tail = tail.lock().unwrap();
        assert!(
            tail.starts_with('>') && tail.contains("no-such-option-here"),
            "{}",
            tail
        );
    }
}

#[cfg(test)]
mod overflow_traps;
