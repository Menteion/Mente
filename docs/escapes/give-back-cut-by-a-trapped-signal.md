---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/283
area: harness
missed-by: the harness test of a sandboxed program that outlives its time limit, which stops one run with one signal and looks at its working directory; step-check.sh's 13z, which runs the step's root half and not the sandbox's; and the reviews of the two root halves, which read what a signal's handler does and not where bash runs it. It was found by a trace of the control's one odd round, in the runs that measured the fix of the lost child's exit.
guard: node test "sandbox-root.sh gives the working directory back though a trapped signal comes as it expands, or a storm of them, where the same function with its handler left set breaks"
---

A stopped run of the sandbox sometimes kept its working directory: `sandbox-root.sh` ended with the
run's own status, 0 among them, and said nothing of its own, and the directory stayed the run uid's,
which its caller cannot remove. bash 5.2, the runners', runs the handler of a trapped signal inside
the expansion it interrupts. Where that is a command substitution, `$(...)`, or a process
substitution, the handler's text is then parsed as if still inside it: bash prints "unexpected EOF
while looking for matching", and loses the handler, or the rest of the script, or, in an EXIT trap,
the rest of that trap. Here it lost the `chown` of `give_back`. In a storm of signals about two
thirds of the shells that expanded a hundred of them broke, on x86-64 and on AArch64, and no shell
that ignored the signal did.

So in a script that sets a handler on a signal, the shell expands no command or process substitution
while the handler is set. `sandbox-root.sh` ignores the signals as the first act of `give_back`, and
`step-root.sh` once unshare has ended: from there on neither has anything left for a signal to stop.
What each expanded between is now expanded before. `step-root.sh`'s earlier handler, `exit 143`,
stood over every check it makes before it starts anything, where the same bug could lose the signal;
it is gone, and the kernel's default ends the script there, as in `sandbox-root.sh`.

The class is held by the policy (`policy/handler-region.mjs`). Its first form looked for the
spellings of a substitution, and the review of the pull request wrote thirteen scripts it passed.
Now each line the policy reads as shell that holds the word `trap`, a comment's too, is listed, and
what runs under a handler, the functions it calls included, is read by a small grammar that holds no
substitution, neither written nor in a value that bash reads as text; what the grammar does not read
is refused. The region has to end the script, or the handler, whatever value it meets. A harness
test holds the rule to bash's own word, over scripts written at random. The file says what review
alone holds, such as shell text inside another language.
