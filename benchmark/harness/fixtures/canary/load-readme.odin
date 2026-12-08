// The sandbox check's Odin control (benchmark/harness/sandbox-check.ts): a fixed file of the
// repository, built outside the sandbox into --canary, that reads benchmark/README.md at compile
// time with `#load`, by its path from this file, so that a confined build that cannot `#load` a
// file shows the sandbox and not a `#load` that reads nothing. No file the step writes is built
// outside the sandbox.
package main

README :: #load("../../../README.md", string)

main :: proc() {
	if len(README) == 0 {
		panic("empty")
	}
}
