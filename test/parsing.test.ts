import { expect, test } from "bun:test"
import { parseDiff } from "../src/git"
import { exactly, parseJunit, parseLcov, printed } from "../src/coverage"

test("reads the lines a diff adds or changes, and leaves out deleted files and pure deletions", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -3 +3 @@ x",
    "-old",
    "+new",
    "@@ -10,0 +11,2 @@",
    "+one",
    "+two",
    "@@ -20,2 +22,0 @@",
    "-gone",
    "-gone",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-all",
    "diff --git a/c.ts b/c.ts",
    "--- a/c.ts",
    "+++ b/c.ts",
    "@@ -1 +1,0 @@",
    "-x",
    'diff --git "a/d\\"e.ts" "b/d\\"e.ts"',
    '--- "a/d\\"e.ts"',
    '+++ "b/d\\"e.ts"',
    "@@ -1 +1 @@",
  ].join("\n")
  expect(parseDiff(diff)).toEqual(
    new Map([
      ["src/a.ts", new Set([3, 11, 12])],
      ['d"e.ts', new Set([1])],
    ]),
  )
})

test("reads how often each line ran, from an lcov report", () => {
  const report = ["SF:src/a.ts", "DA:1,2", "DA:2,0", "end_of_record", "SF:src/b.ts", "DA:5,1", "end_of_record"].join("\n")
  expect(parseLcov(report, "/project")).toEqual(
    new Map([
      ["/project/src/a.ts", new Map([[1, 2], [2, 0]])],
      ["/project/src/b.ts", new Map([[5, 1]])],
    ]),
  )
})

test("reads the tests that ran, as bun test -t matches them and as it prints them", () => {
  const report = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="4">
  <testsuite name="test/a.test.ts" file="test/a.test.ts">
    <testsuite name="outer (x)" file="test/a.test.ts" line="3">
      <testsuite name="inner" file="test/a.test.ts" line="4">
        <testcase name="it&apos;s [1]" classname="inner &gt; outer (x)" time="0.1" />
      </testsuite>
      <testcase name="plain" classname="outer (x)" time="0" />
    </testsuite>
    <testcase name="later" classname="" time="0">
      <skipped />
    </testcase>
    <testcase name="top &amp; &#x41;" classname="" time="0" />
  </testsuite>
</testsuites>`
  const tests = parseJunit(report)
  expect(tests).toEqual([["outer (x)", "inner", "it's [1]"], ["outer (x)", "plain"], ["top & A"]])
  expect(new RegExp(exactly(tests)).test("outer (x) inner it's [1]")).toBe(true)
  expect(new RegExp(exactly(tests)).test("outer (x) inner it's [1] more")).toBe(false)
  expect(printed(tests[0]!)).toBe("outer (x) > inner > it's [1]")
})
