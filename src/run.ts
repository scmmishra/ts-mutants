import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { copyProject } from "./copies"
import { exactly, measureTests, printed, testArg, type Unit } from "./coverage"
import { changesSince, gitRoot, projectFiles, type Changes } from "./git"
import { findMutants, parses, type Mutant } from "./mutants"
import { addProbes } from "./probes"
import { firstFailure, onWorkers, runBun, stopAll, type Run, type Worker } from "./workers"

const SOURCE_FILE = /\.[cm]?[jt]sx?$/
/** The files `bun test` takes for tests. */
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/
/** A test run may take this many times as long as the tests took when coverage was measured, plus the margin. */
const TIMEOUT_FACTOR = 3
const TIMEOUT_MARGIN_MS = 10_000

/**
 * - caught: a test failed, twice.
 * - missed: every test that runs the changed code passed.
 * - timeout: the tests ran on past their time, so they likely hung.
 * - uncovered: no test runs the changed code.
 * - flaky: a test failed once, and passed when run again.
 */
export type Status = "caught" | "missed" | "timeout" | "uncovered" | "flaky"

export interface Result extends Omit<Mutant, "probe"> {
  status: Status
  /**
   * The tests run, as `<file> > <full name>`, or a file alone where the whole file ran. A missed mutant has none
   * when its value differed in no test that reaches it.
   */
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
    stopAll()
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

    const jobs = Math.max(1, options.jobs)
    log(`Copying the project for ${jobs} ${jobs === 1 ? "worker" : "workers"}…`)
    const workers: Worker[] = await Promise.all(
      Array.from({ length: jobs }, async (_, index) => {
        const folder = join(scratch, `copy-${index}`)
        await copyProject(root, folder)
        // Each worker's tests get a home folder of their own, so a mutant cannot reach the user's files through ~.
        const home = join(scratch, `home-${index}`)
        mkdirSync(home)
        return { folder, cwd: join(folder, base), env: { ...process.env, HOME: home } }
      }),
    )

    const wanted = new Map<string, Set<number>>()
    for (const mutant of plan.mutants) {
      const lines = wanted.get(mutant.file) ?? wanted.set(mutant.file, new Set()).get(mutant.file)!
      for (let line = mutant.firstLine; line <= mutant.lastLine; line++) lines.add(line)
    }
    const withProbes = new Map<string, string>()
    for (const [file, source] of sources) {
      const probes = plan.mutants.flatMap((mutant, id) => (mutant.file === file && mutant.probe ? [{ id, probe: mutant.probe }] : []))
      const probed = addProbes(source, withProbes.size, probes, (result) => parses(file, result))
      if (probed === null) log(`${file} does not parse with probes in it, so every test that reaches a mutant in it runs.`)
      else withProbes.set(file, probed)
    }
    log(`Running ${testFiles.length} test files with coverage…`)
    const units = await measureTests({ testFiles, workers, base, scratch, wanted, sources, withProbes, log })
    for (const worker of workers) {
      for (const [file, source] of sources) {
        if (readFileSync(join(worker.folder, file), "utf8") !== source) throw new Error(`${file} in a copy is not as it is in the project.`)
      }
    }

    log(`Running ${plan.mutants.length} mutants…`)
    const results: Result[] = []
    const numbered = plan.mutants.map((mutant, id) => ({ mutant, id }))
    // The test that caught each mutant so far, by mutated file, with the mutant's line.
    const catches = new Map<string, { line: number; unit: Unit }[]>()
    await onWorkers(numbered, workers, async ({ mutant: { probe, ...mutant }, id }, worker) => {
      const reaching = units.filter((unit) => {
        const lines = unit.lines.get(mutant.file)
        if (!lines) return false
        for (let line = mutant.firstLine; line <= mutant.lastLine; line++) if (lines.has(line)) return true
        return false
      })
      // A test where the mutant computes the same value as the code as it is cannot fail on the mutant.
      const differing = reaching.filter((unit) => !probe || !unit.probed.has(mutant.file) || unit.differs.has(id))
      const result: Result = {
        ...mutant,
        status: reaching.length ? "missed" : "uncovered",
        tests: differing.map((unit) => (unit.path === null ? unit.file : `${unit.file} > ${printed(unit.path)}`)),
      }
      if (differing.length) {
        const source = sources.get(mutant.file)!
        const path = join(worker.folder, mutant.file)
        writeFileSync(path, source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end))
        try {
          // A test that caught a mutant a few lines away is the most likely to catch this one.
          const nearby = (catches.get(mutant.file) ?? [])
            .filter(({ unit }) => differing.includes(unit))
            .sort((a, b) => Math.abs(a.line - mutant.line) - Math.abs(b.line - mutant.line))
          const likely = [...new Set(nearby.map(({ unit }) => unit))].slice(0, LIKELY)
          const { by, ...outcome } = await runMutant(worker, base, differing, likely)
          if (by) (catches.get(mutant.file) ?? catches.set(mutant.file, []).get(mutant.file)!).push({ line: mutant.line, unit: by })
          Object.assign(result, outcome)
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

/** How many tests that caught a mutant nearby run before the others. */
const LIKELY = 3

type Outcome = Pick<Result, "status" | "failed" | "ms"> & { by?: Unit }

/**
 * Runs the tests on a mutant, and stops at the first failure. `likely` are the tests most likely to fail, and they
 * run first, since a mutant most tests pass on costs the time of every test before the one that fails. If they
 * pass, all of `units` run, so a mutant is missed only when every test passed in one run.
 *
 * A failure counts only if it happens twice, since a test that fails under load may pass when it runs again. The
 * second time, only the test that failed runs.
 */
async function runMutant(worker: Worker, base: string, units: Unit[], likely: Unit[]): Promise<Outcome> {
  const msOf = (group: Unit[]) => group.reduce((sum, unit) => sum + unit.ms, 0)
  const timeoutOf = (group: Unit[]) => msOf(group) * TIMEOUT_FACTOR + TIMEOUT_MARGIN_MS
  const argsOf = (group: Unit[]) => {
    const files = [...new Set([...group].sort((a, b) => a.ms - b.ms).map((unit) => testArg(base, unit.file)))]
    const named = group.flatMap((unit) => (unit.path ? [unit.path] : []))
    return ["test", ...files, ...(named.length ? ["-t", exactly(named)] : []), "--bail"]
  }
  // `-t` applies to every file in a run, so tests picked by name run apart from files that run whole.
  const byName = units.filter((unit) => unit.path !== null)
  const whole = units.filter((unit) => unit.path === null)
  const all = [byName, whole].filter((group) => group.length).sort((a, b) => msOf(a) - msOf(b))
  const first = likely.length && likely.length < byName.length ? [likely] : []

  let ms = 0
  const runTests = async (group: Unit[]) => {
    const run: Run = await runBun(worker, argsOf(group), timeoutOf(group))
    ms += run.ms
    return run
  }
  for (const [index, group] of [...first, ...all].entries()) {
    const run = await runTests(group)
    if (run.timedOut) return { status: "timeout", ms }
    if (run.code === 0) continue
    const failed = firstFailure(run.output)
    const by = group.filter((unit) => unit.path && printed(unit.path) === failed)
    // Two files can hold a test of one name. Then all of the run runs again.
    if (by.length === 1) {
      const again = await runTests(by)
      if (again.code !== 0 || again.timedOut) return { status: "caught", failed, ms, by: by[0] }
    }
    const again = await runTests(group)
    if (again.code !== 0 || again.timedOut) return { status: "caught", failed, ms }
    // The likely tests are among all the tests, which run next and so say whether the failure happens again.
    if (index >= first.length) return { status: "flaky", failed, ms }
  }
  return { status: "missed", ms }
}
