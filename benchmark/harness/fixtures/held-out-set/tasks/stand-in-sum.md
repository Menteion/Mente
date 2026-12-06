---
id: stand-in-sum
milestone: M1
core: true
set: held-out
kind: solve
---

# Add two numbers, a stand-in

## Task

A stand-in task of the harness's held-out check: return the sum of `a` and `b`.

## Signature

    stand_in_sum(a: i32, b: i32) -> i32

## Examples

    stand_in_sum(1, 2) == 3

## Hidden tests

    stand_in_sum(0, 0) == 0
    stand_in_sum(-4, 9) == 5
