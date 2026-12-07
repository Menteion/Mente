---
date: 2026-12-08
fixed-by: https://github.com/Menteion/Mente/pull/260
area: harness
missed-by: The harness test of the held-out removal step, which ran the step without GitHub's `bash -e`, planted only names the harness chose, and never asked what the step printed; and the reviews of PR 258, which held by review alone the rule that a step over a tree agent code wrote prints counts and fixed text, never a name (regular-files.sh, copy-records.sh and no-sandbox-left.sh follow it). Whenever an entry of the held-out tree could not be removed, such as a directory a sandbox call killed by SIGKILL left owned by its run uid, `rm -rf` printed its full path, a name a held-out program chose, into the public log, and under `bash -e` ended the step there (the Fable final pass of PR 260, F1).
guard: policy check "every upload of a job that holds a secret takes only a copy of the harness's own records, made once no process of the sandbox is left and the held-out set is gone, and the harness's own run passes the same steps"
---

The removal step now opens with `exec 3>&1 > /dev/null 2>&1`: everything it and its commands print
goes to /dev/null, and only its own fixed messages reach the log, through descriptor 3. A failed
command goes on to the check that names only the two fixed places. The policy check above requires
that opening and refuses any other way to the log (`ownMessageProblems`, planted with a tool's
message, a listing, an echo of a name or of a command's output, the log opened again, the terminal
and another descriptor). The harness test "the held-out removal removes a build directory a program
left unwritable, fails only while anything is left, reports a build tree it took, and prints no
name from the tree" runs the step under `bash -e` over a held-out build directory whose name is a
marker that `rm` cannot remove, and requires the marker absent from its output; its control, the
step with its log not muted, prints the marker.
