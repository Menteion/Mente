---
date: 2026-12-12
fixed-by: https://github.com/Menteion/Mente/pull/272
area: checker
missed-by: The parser's tests of idioms held each idiom in a statement that parses, and the assertion in Parser::note rested on a claim no test held, that an error stops its statement's parse before any idiom after it; mn fuzz met it on 2026-12-10, and its red night went unread.
guard: fn test_an_idiom_met_while_recovering_is_not_reported in mente-syntax
---

The nightly `mn fuzz` of 2026-12-10 (run 48500365485) found a panic in the parser, "an idiom
noted while recovering", on `fn l(){while{await x}}`. The parser reports another language's
idiom, such as `await`, `let` or `&mut`, with `Parser::note`. That function asserted that no idiom
is met while the parser recovers from an error, since an error stops its statement's parse. But a
`while` whose head fails still reads its block, and the idiom in that block was met during
recovery; an `if` whose head fails skips its block. A type read only to find where it ends, after `as`, is also read in recovery. A
build without debug assertions reported the idiom after the first error.

`Parser::note` now says nothing while the parser recovers, as `Parser::error` already did. So no
route that meets an idiom during recovery can panic or report a second error. The parser holds
the first idiom it drops, and gives it up where the parse reports nothing else, so a route that
sets the parser recovering without an error of its own cannot let the idiom pass unreported. The
test checks each idiom after the heads of a `while` that fail. The conformance program
`idiom_in_a_block_after_a_failed_head.mn` holds the case the fuzzer found.
