// The reference solution of the stand-in held-out set (README.md beside it), in the shape of the
// real set's: the context first, then the arguments, integers as BigInt, through own.mjs as the
// public corpus's references read a member.

import { own } from "./own.mjs";

export const tasks = {
  "stand-in-sum": (_, a, b) => own({ sum: a + b }, "sum"),
};
