//! A child process run with input, for the tests: the one place a test writes a child's standard
//! input, which `test_only_the_child_helper_feeds_a_childs_input` holds
//! ([`child-input-race`](../../../../docs/escapes/child-input-race.md)).

use std::io::{self, Write};
use std::process::{ChildStdin, Command, Output, Stdio};
use std::thread::JoinHandle;

/// Runs `command` with `input` on its standard input, its output and its error read beside the
/// write, so that a child that writes much before it reads all its input cannot stall it, and
/// gives its status, output and error.
pub fn output_with_input(command: &mut Command, input: &[u8]) -> io::Result<Output> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = child.stdout.take().map(mente_threads::read_to_end_beside);
    let stderr = child.stderr.take().map(mente_threads::read_to_end_beside);
    feed(child.stdin.take(), input)?;
    let status = child.wait()?;
    let joined = |reader: Option<JoinHandle<Vec<u8>>>| {
        reader
            .map(|r| r.join().unwrap_or_default())
            .unwrap_or_default()
    };
    Ok(Output {
        status,
        stdout: joined(stdout),
        stderr: joined(stderr),
    })
}

/// Writes `input` to a child's standard input, then closes it. A child may exit before it reads its
/// input, as a program that refuses its arguments does, which closes the pipe: the write then
/// breaks the pipe, and that is the child's answer, which its status and output give, never the
/// test's failure. Whether the write comes before or after that exit is a matter of timing alone.
fn feed(stdin: Option<ChildStdin>, input: &[u8]) -> io::Result<()> {
    let Some(mut stdin) = stdin else {
        return Ok(());
    };
    match stdin.write_all(input) {
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => Ok(()),
        written => written,
    }
}
