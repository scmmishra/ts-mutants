import { expect, test } from "bun:test"
import { findMutants } from "../src/mutants"
import { describeResult, duration, showChange, summary } from "../src/report"
import type { Result } from "../src/run"

test("shows the changed line before and after", () => {
  const source = "const a = 1\nif (total >= 100) f()\n"
  const mutant = findMutants("a.ts", source).find((mutant) => mutant.replacement === ">")!
  expect(showChange(mutant, source)).toBe("  - if (total >= 100) f()\n  + if (total > 100) f()")
  expect(describeResult({ ...mutant, status: "missed", tests: [] }, source)).toBe(
    "missed    a.ts:2:11  comparison\n  - if (total >= 100) f()\n  + if (total > 100) f()",
  )
})

test("shows at most four lines of a long change", () => {
  const source = "function f() {\n  a()\n  b()\n  c()\n  d()\n}\n"
  const mutant = findMutants("a.ts", source).find((mutant) => mutant.kind === "body")!
  expect(showChange(mutant, source)).toBe("  - function f() {\n  - a()\n  - b()\n  - c()\n  - …\n  + function f() {}")
})

test("counts each result, and says how long the run took", () => {
  const result = (status: Result["status"]) => ({ status }) as Result
  expect(summary([result("caught"), result("caught"), result("missed"), result("flaky")], 61_400)).toBe(
    "4 mutants: 2 caught, 1 missed, 0 timeout, 0 uncovered, 1 flaky. Took 1m 1s.",
  )
  expect(duration(59_499)).toBe("59s")
  expect(duration(120_000)).toBe("2m 0s")
})
