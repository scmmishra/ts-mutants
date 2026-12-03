import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { copyProject } from "./copies"
import { parseLcov } from "./coverage"
import { changesSince, gitRoot, projectFiles, type Changes } from "./git"
import { findMutants, type Mutant } from "./mutants"

const SOURCE_FILE = /\.[cm]?[jt]sx?$/
/** The files `bun test` takes for tests. */
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/
/** A test run may take this many times as long as the run that measured coverage, plus the margin below. */
const TIMEOUT_FACTOR = 3
const TIMEOUT_MARGIN_MS = 10_000
/** A coverage run that takes longer than this has hung. */
const COVERAGE_TIMEOUT_MS = 10 * 60_000

/**
 * - caught: a test failed, twice.
 * - missed: every test that runs the changed code passed.
 * - timeout: the tests ran on past their time, so they likely hung.
 * - uncovered: no test runs the changed code.
 * - flaky: a test failed once, and passed when run again.
 */
export type Status = "caught" | "missed" | "timeout" | "uncovered" | "flaky"

export interface Result extends Mutant {
  status: Status
  /** The test files run, from the root. */
  tests: string[]
  /** The first test that failed. */
  failed?: string
  ms?: number
}

export interface Plan {
  /** The Git root, where paths start. */
  root: string
  /** The folder the tests run in, from the root. */
  base: string
  mutants: Mutant[]
  sources: Map<string, string>
}

const inside = (path: string, folder: string) => folder === "" || path === folder || path.startsWith(`${folder}/`)

/**
 * Finds the mutants to run. With `since`, it takes only the lines changed since that commit, in `files` if any
 * are named. Without it, it takes all of `files`.
 */
export function plan({ cwd, files, since }: { cwd: string; files: string[]; since?: string }): Plan {
  const here = realpathSync(cwd)
  const root = gitRoot(here)
  const base = relative(root, here)
  const named = files.map((file) => {
    const path = relative(root, resolve(here, file))
    if (path.startsWith("..")) throw new Error(`${file} is outside the project.`)
    if (!existsSync(join(root, path))) throw new Error(`${file} does not exist.`)
    if (!SOURCE_FILE.test(path) || TEST_FILE.test(path) || path.endsWith(".d.ts")) throw new Error(`${file} is not a source file.`)
    return path
  })
  let targets: Changes
  if (since === undefined) targets = new Map(named.map((file) => [file, null]))
  else {
    const changes = changesSince(root, since)
    targets = new Map([...changes].filter(([file]) => (named.length ? named.includes(file) : true)))
  }

  const mutants: Mutant[] = []
  const sources = new Map<string, string>()
  for (const [file, lines] of targets) {
    if (!SOURCE_FILE.test(file) || TEST_FILE.test(file) || file.endsWith(".d.ts") || !existsSync(join(root, file))) continue
    const source = readFileSync(join(root, file), "utf8")
    const found = findMutants(file, source).filter((mutant) => {
      if (!lines) return true
      const last = mutant.line + mutant.original.split("\n").length - 1
      for (let line = mutant.line; line <= last; line++) if (lines.has(line)) return true
      return false
    })
    if (!found.length) continue
    sources.set(file, source)
    mutants.push(...found)
  }
  return { root, base, mutants, sources }
}

interface Run {
  code: number | null
  timedOut: boolean
  output: string
  ms: number
}

const running = new Set<ChildProcess>()

/** Runs `bun` in its own process group, so a timeout stops the processes the tests started too. */
function runBun(cwd: string, args: string[], env: Record<string, string | undefined>, timeoutMs: number): Promise<Run> {
  return new Promise((done) => {
    const started = Date.now()
    const child = spawn(process.execPath, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    running.add(child)
    let output = ""
    child.stdout!.on("data", (data) => (output += data))
    child.stderr!.on("data", (data) => (output += data))
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      stopGroup(child)
    }, timeoutMs)
    child.on("close", (code) => {
      clearTimeout(timer)
      running.delete(child)
      done({ code, timedOut, output, ms: Date.now() - started })
    })
  })
}

function stopGroup(child: ChildProcess) {
  try {
    process.kill(-child.pid!, "SIGKILL")
  } catch {
    // The group has already ended.
  }
}

const firstFailure = (output: string) => /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/m.exec(output.replace(/\x1b\[[0-9;]*m/g, ""))?.[1]

/** Runs each item on a free worker, one at a time per worker. */
async function onWorkers<T>(items: T[], workers: string[], work: (item: T, worker: string, index: number) => Promise<void>) {
  const queue = [...items]
  await Promise.all(
    workers.map(async (worker, index) => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item, worker, index)
    }),
  )
}

export interface TestOptions {
  /** Paths from the cwd. Only test files under them run. With none, every test file under the cwd may run. */
  tests: string[]
  jobs: number
  log?: (message: string) => void
  onResult?: (result: Result, done: number, total: number) => void
}

/** Runs the tests against each mutant, in copies of the project. */
export async function testMutants(plan: Plan, options: TestOptions): Promise<Result[]> {
  const { root, base, sources } = plan
  const log = options.log ?? (() => {})
  const scratch = mkdtempSync(join(tmpdir(), "ts-mutants-"))
  const stop = () => {
    for (const child of running) stopGroup(child)
    rmSync(scratch, { recursive: true, force: true })
    process.exit(130)
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  try {
    const limits = options.tests.map((path) => relative(root, resolve(root, base, path)))
    const testFiles = projectFiles(root).filter(
      (file) => TEST_FILE.test(file) && inside(file, base) && (!limits.length || limits.some((limit) => inside(file, limit))),
    )
    if (!testFiles.length) throw new Error("Found no test files to run.")

    const jobs = Math.max(1, Math.min(options.jobs, plan.mutants.length))
    log(`Copying the project for ${jobs} ${jobs === 1 ? "worker" : "workers"}…`)
    const workers = Array.from({ length: jobs }, (_, index) => join(scratch, `copy-${index}`))
    await Promise.all(workers.map((folder) => copyProject(root, folder)))
    // Each worker's tests get a home folder of their own, so a mutant cannot reach the user's files through ~.
    const envs = workers.map((_, index) => {
      const home = join(scratch, `home-${index}`)
      mkdirSync(home)
      return { ...process.env, HOME: home }
    })
    const testArg = (file: string) => `./${relative(base, file)}`

    // One coverage run for each test file says which test files run each line.
    log(`Measuring which of ${testFiles.length} test files run which lines…`)
    const covers = new Map<string, Map<number, Set<string>>>()
    const baseline = new Map<string, number>()
    const failures: string[] = []
    await onWorkers(testFiles, workers, async (file, worker, index) => {
      const dir = join(scratch, "coverage", file)
      const run = await runBun(
        join(worker, base),
        ["test", testArg(file), "--coverage", "--coverage-reporter=lcov", `--coverage-dir=${dir}`],
        envs[index]!,
        COVERAGE_TIMEOUT_MS,
      )
      if (run.code !== 0) {
        failures.push(`${file} ${run.timedOut ? "timed out" : "fails"} with no mutant:\n${run.output.trim().split("\n").slice(-15).join("\n")}`)
        return
      }
      baseline.set(file, run.ms)
      const report = join(dir, "lcov.info")
      if (!existsSync(report)) return
      for (const [path, lines] of parseLcov(readFileSync(report, "utf8"), join(worker, base))) {
        const source = relative(worker, path)
        if (!sources.has(source)) continue
        const byLine = covers.get(source) ?? covers.set(source, new Map()).get(source)!
        for (const [line, count] of lines) if (count > 0) (byLine.get(line) ?? byLine.set(line, new Set()).get(line)!).add(file)
      }
    })
    if (failures.length) throw new Error(`The tests must pass before any mutant runs.\n\n${failures.join("\n\n")}`)

    log(`Running ${plan.mutants.length} mutants…`)
    const results: Result[] = []
    await onWorkers(plan.mutants, workers, async (mutant, worker, index) => {
      const tests = new Set<string>()
      for (let line = mutant.firstLine; line <= mutant.lastLine; line++) for (const test of covers.get(mutant.file)?.get(line) ?? []) tests.add(test)
      // The fastest test files run first, and the run stops at the first failure.
      const ordered = [...tests].sort((a, b) => baseline.get(a)! - baseline.get(b)!)
      const result: Result = { ...mutant, status: "uncovered", tests: ordered }
      if (ordered.length) {
        const source = sources.get(mutant.file)!
        const path = join(worker, mutant.file)
        const timeout = ordered.reduce((sum, test) => sum + baseline.get(test)!, 0) * TIMEOUT_FACTOR + TIMEOUT_MARGIN_MS
        const args = ["test", ...ordered.map(testArg), "--bail"]
        writeFileSync(path, source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end))
        try {
          const run = await runBun(join(worker, base), args, envs[index]!, timeout)
          result.ms = run.ms
          if (run.timedOut) result.status = "timeout"
          else if (run.code === 0) result.status = "missed"
          else {
            // A test that fails under load may pass alone, so a failure counts only if it happens again.
            const again = await runBun(join(worker, base), args, envs[index]!, timeout)
            result.status = again.code === 0 && !again.timedOut ? "flaky" : "caught"
            result.failed = firstFailure(run.output)
          }
        } finally {
          writeFileSync(path, source)
        }
      }
      results.push(result)
      options.onResult?.(result, results.length, plan.mutants.length)
    })
    return results.sort((a, b) => a.file.localeCompare(b.file) || a.start - b.start || a.end - b.end)
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    rmSync(scratch, { recursive: true, force: true })
  }
}
