import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { findMutants, parseSource, type Kind } from "../src/mutants"

const apply = (source: string, mutant: { start: number; end: number; replacement: string }) =>
  source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end)

/** Each mutant of `source` of one kind, as the whole mutated source. */
const mutated = (source: string, kind?: Kind, file = "a.ts") =>
  findMutants(file, source)
    .filter((mutant) => !kind || mutant.kind === kind)
    .map((mutant) => apply(source, mutant))

test("swaps each operator for its opposites", () => {
  expect(mutated("f(a === b)", "equality")).toEqual(["f(a !== b)"])
  expect(mutated("f(a < b)", "comparison")).toEqual(["f(a <= b)", "f(a >= b)"])
  expect(mutated("f(a * b)", "arithmetic")).toEqual(["f(a / b)"])
  expect(mutated("f(a ?? b)", "logical")).toEqual(["f(a && b)"])
})

test("leaves a string join alone", () => {
  expect(mutated('f("a" + b, `c` + d)', "arithmetic")).toEqual([])
})

test("keeps the grouping of a chain when it swaps && and ||", () => {
  expect(mutated("f(a && b && c)", "logical")).toEqual(["f((a || b) && c)", "f((a && b) || c)"])
  expect(mutated("f(a || b && c)", "logical")).toEqual(["f(a && (b && c))", "f(a || (b || c))"])
  expect(mutated("f(a ?? b ?? c)", "logical")).toEqual(["f((a && b) ?? c)", "f((a ?? b) && c)"])
})

test("sets a condition to true and to false, and a loop's only to false", () => {
  expect(mutated("if (a.b) f()", "condition")).toEqual(["if (true) f()", "if (false) f()"])
  expect(mutated("list.find((item) => item.id === id)", "condition")).toEqual([
    "list.find((item) => true)",
    "list.find((item) => false)",
  ])
  expect(mutated("while (i < n) i++", "condition")).toEqual(["while (false) i++"])
})

test("drops a negation, a ?. and the items of an array, and flips a boolean", () => {
  expect(mutated("f(!a)", "negation")).toEqual(["f(a)"])
  expect(mutated("f(a?.b, a?.[0], a?.())", "optional")).toEqual(["f(a.b, a?.[0], a?.())", "f(a?.b, a[0], a?.())", "f(a?.b, a?.[0], a())"])
  expect(mutated("f([1, 2], [])", "array")).toEqual(["f([], [])"])
  expect(mutated("f(true)", "boolean")).toEqual(["f(false)"])
})

test("empties the body of a function", () => {
  expect(mutated("function f() { return 1 }", "body")).toEqual(["function f() {}"])
  expect(mutated("const f = () => ({ a: 1 })", "body")).toEqual(["const f = () => (undefined)"])
  expect(mutated("const f = () => {}", "body")).toEqual([])
})

test("leaves types and log lines alone", () => {
  expect(mutated("let a: true = true as true\ntype B = C extends true ? 1 : 2\ninterface D { e: false }", "boolean")).toEqual(["let a: true = false as true\ntype B = C extends true ? 1 : 2\ninterface D { e: false }"])
  expect(mutated('declare const x: boolean\nconsole.log("a", a === b)')).toEqual([])
})

test("keeps a statement that begins with a bracket from joining the line before it", () => {
  // Code with no semicolons: without the added one, the line would call g's result.
  const source = "g()\n!(a).b"
  expect(mutated(source, "negation")).toEqual(["g()\n;(a).b"])
  expect(parseSource("a.ts", mutated(source, "negation")[0]!).program.body).toHaveLength(2)
})

test("finds mutants in TSX", () => {
  expect(mutated("const a = <b c={d === 1} />", "equality", "a.tsx")).toEqual(["const a = <b c={d !== 1} />"])
})

test("says where each mutant is, and which lines run it", () => {
  const [mutant] = findMutants("a.ts", "const f = (a: number) =>\n  a > 1\n    && a < 9").filter((mutant) => mutant.kind === "logical")
  expect(mutant).toMatchObject({ line: 2, column: 3, firstLine: 2, lastLine: 3, original: "a > 1\n    && a < 9" })
})

test("every mutant of this project's own code still parses", () => {
  const folder = join(import.meta.dir, "../src")
  let count = 0
  for (const file of readdirSync(folder)) {
    const source = readFileSync(join(folder, file), "utf8")
    for (const mutant of findMutants(file, source)) {
      expect(() => parseSource(file, apply(source, mutant))).not.toThrow()
      count++
    }
  }
  expect(count).toBeGreaterThan(100)
})
