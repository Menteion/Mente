---
date: 2026-12-24
fixed-by: https://github.com/Menteion/Mente/pull/302
area: checker
missed-by: The test of how the gate's work grows, which repeated mistakes in one item and never functions, and counted no text gone through, so the split of the whole module for each function the parser refused cost the square of the module unseen.
guard: fn test_what_the_gate_goes_through_grows_with_the_functions_the_parser_refuses in mente-sema
---

The checker handed the gate the parser's errors of each function by themselves, and the gate split
the whole module into its items each time it was asked: in debug, a check of 800 functions the
parser refuses took 1,080 ms or more, where it had taken 363 ms or less. They are handed over in
one call now, each function's apart, which splits the module once, and the split counts the text it
goes through.
