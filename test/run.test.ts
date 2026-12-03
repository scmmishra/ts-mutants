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
