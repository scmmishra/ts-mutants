import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { plan, testMutants } from "../src/run"

const PRICE = `export function discount(total: number) {
  if (total >= 100) return total * 0.9
  return total
}

export function label(total: number) {
  return total > 0 ? "paid" : "free"
}

export function unused(a: number) {
  return a - 1
}
`

// No test checks a total of exactly 100, so >= and > look the same to them.
const PRICE_TEST = `import { expect, test } from "bun:test"
import { discount, label } from "../src/price"

test("takes a tenth off a total of 100 or more", () => {
  expect(discount(200)).toBe(180)
  expect(discount(50)).toBe(50)
})

test("calls a total above 0 paid", () => {
  expect(label(5)).toBe("paid")
  expect(label(0)).toBe("free")
})
`

function project(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "ts-mutants-test-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "ignore", stderr: "ignore" })
  git("init", "-q")
  git("add", ".")
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "first")
  return dir
}

test("lists the mutants no test notices, and leaves the project's files as they were", async () => {
  const dir = project({ "src/price.ts": PRICE, "test/price.test.ts": PRICE_TEST })
  const found = plan({ cwd: dir, files: ["src/price.ts"] })
  const results = await testMutants(found, { tests: [], jobs: 2 })

  const status = (line: number, replacement: string) => results.find((result) => result.line === line && result.replacement === replacement)?.status
  expect(status(2, ">")).toBe("missed")
  // No test passes 100, so > gives what >= gives in every test. The mutant is missed with no test run.
  const never = results.find((result) => result.line === 2 && result.replacement === ">")!
  expect([never.tests, never.ms]).toEqual([[], undefined])
  expect(status(2, "<")).toBe("caught")
  expect(status(2, "/")).toBe("caught")
  expect(status(7, ">=")).toBe("caught")
  expect(status(11, "+")).toBe("uncovered")
  // Each mutant runs only the tests that reach it.
  expect(results.find((result) => result.line === 7 && result.replacement === ">=")!.tests).toEqual(["test/price.test.ts > calls a total above 0 paid"])
  expect(results.every((result) => result.status !== "flaky" && result.status !== "timeout")).toBe(true)
  expect(readFileSync(join(dir, "src/price.ts"), "utf8")).toBe(PRICE)
}, 60_000)

test("takes only the lines changed since a commit", () => {
  const dir = project({ "src/price.ts": PRICE })
  writeFileSync(join(dir, "src/price.ts"), PRICE.replace("total > 0", "total > 1"))
  writeFileSync(join(dir, "src/new.ts"), "export const yes = () => true\n")
  const found = plan({ cwd: dir, files: [], since: "HEAD" })
  expect([...new Set(found.mutants.map((mutant) => `${mutant.file}:${mutant.line}`))]).toEqual(["src/price.ts:6", "src/price.ts:7", "src/new.ts:1"])
})

test("refuses the tests' own files and files outside the project", () => {
  const dir = project({ "src/price.ts": PRICE, "test/price.test.ts": PRICE_TEST })
  expect(() => plan({ cwd: dir, files: ["test/price.test.ts"] })).toThrow("is not a source file")
  expect(() => plan({ cwd: dir, files: ["../x.ts"] })).toThrow("is outside the project")
})

test("stops before any mutant when a test fails on the code as it is", async () => {
  const dir = project({ "src/price.ts": PRICE, "test/price.test.ts": PRICE_TEST.replace("toBe(180)", "toBe(181)") })
  const found = plan({ cwd: dir, files: ["src/price.ts"] })
  expect(testMutants(found, { tests: [], jobs: 1 })).rejects.toThrow("The tests must pass before any mutant runs")
}, 30_000)

test("runs a test file whole when one of its tests fails alone", async () => {
  // The second test needs the first to have run.
  const ordered = `import { expect, test } from "bun:test"
import { discount } from "../src/price"

let seen = 0

test("counts a discount", () => {
  seen = discount(200)
  expect(seen).toBe(180)
})

test("keeps what the test before saw", () => {
  expect(seen).toBe(180)
})
`
  const dir = project({ "src/price.ts": PRICE, "test/price.test.ts": ordered })
  const logs: string[] = []
  const results = await testMutants(plan({ cwd: dir, files: ["src/price.ts"] }), { tests: [], jobs: 2, log: (line) => logs.push(line) })
  expect(logs.at(-2)).toContain("run whole")
  expect(results.find((result) => result.line === 2 && result.replacement === "/")).toMatchObject({ status: "caught", tests: ["test/price.test.ts"] })
}, 60_000)

test("catches a mutant that a test sees only through what the code does, or through a throw", async () => {
  const source = `export function take(list: number[]) {
  if (list.shift()) return "took"
  return "empty"
}

export const first = (a: { b: number } | null) => a && a.b

export const counted = { calls: 0 }
const count = () => ++counted.calls
export const once = (seen: number) => seen || count()
`
  const tests = `import { expect, test } from "bun:test"
import { counted, first, once, take } from "../src/effects"

test("takes the first item off the list", () => {
  const list = [1, 2]
  expect(take(list)).toBe("took")
  expect(list).toEqual([2])
})

test("gives null for null", () => {
  expect(first(null)).toBe(null)
})

test("does not count what it has seen", () => {
  expect(once(1)).toBe(1)
  expect(counted.calls).toBe(0)
})
`
  const dir = project({ "src/effects.ts": source, "test/effects.test.ts": tests })
  const results = await testMutants(plan({ cwd: dir, files: ["src/effects.ts"] }), { tests: [], jobs: 2 })
  const status = (line: number, replacement: string) => results.find((result) => result.line === line && result.replacement === replacement)?.status
  // if (true) gives the same answer, and leaves the item on the list.
  expect(status(2, "true")).toBe("caught")
  // a || a.b reads a property of null.
  expect(status(6, "a || a.b")).toBe("caught")
  // seen && count() gives 1 as well, and counts.
  expect(status(10, "seen && count()")).toBe("caught")
}, 60_000)

test("runs a test on every mutant it reaches when the test fails with probes in the code", async () => {
  // The test reads the function's own code, which the probes change.
  const tests = `import { expect, test } from "bun:test"
import { discount } from "../src/price"

test("takes a tenth off a total of 100 or more", () => {
  expect(discount.toString()).not.toContain("__tsm")
  expect(discount(200)).toBe(180)
  expect(discount(50)).toBe(50)
})
`
  const dir = project({ "src/price.ts": PRICE, "test/price.test.ts": tests })
  const logs: string[] = []
  const results = await testMutants(plan({ cwd: dir, files: ["src/price.ts"] }), { tests: [], jobs: 1, log: (line) => logs.push(line) })
  expect(logs.at(-2)).toContain("fail with the probes in the code")
  // Nothing is known about which mutants differ in the test, so it runs on this one too.
  expect(results.find((result) => result.line === 2 && result.replacement === ">")).toMatchObject({ status: "missed", tests: [expect.any(String)] })
}, 60_000)

test("counts a failure only if the test that failed fails again, and runs first the tests that caught a mutant nearby", async () => {
  const tests = `import { describe, expect, test } from "bun:test"
import { discount, label } from "../src/price"

describe("discount", () => {
  test("leaves a small total alone", () => {
    expect(discount(50)).toBe(50)
  })

  test("takes a tenth off a large total", () => {
    expect(discount(200)).toBe(180)
  })
})

test("calls a total above 0 paid", () => {
  expect(label(5)).toBe("paid")
  expect(label(0)).toBe("free")
})
`
  const dir = project({ "src/price.ts": PRICE, "test/price.test.ts": tests })
  const results = await testMutants(plan({ cwd: dir, files: ["src/price.ts"] }), { tests: [], jobs: 1 })
  const on = (line: number, replacement: string) => results.find((result) => result.line === line && result.replacement === replacement)!
  expect(on(2, "/")).toMatchObject({ status: "caught", failed: "discount > takes a tenth off a large total" })
  expect(on(2, "<")).toMatchObject({ status: "caught" })
  expect(on(2, ">").status).toBe("missed")
  expect(on(7, ">=")).toMatchObject({ status: "caught", failed: "calls a total above 0 paid" })
  expect(results.every((result) => result.status !== "flaky")).toBe(true)
}, 60_000)
