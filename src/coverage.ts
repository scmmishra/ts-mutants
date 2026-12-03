import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { onWorkers, runBun, type Worker } from "./workers"

/** A coverage run of one test file that takes longer than this has hung. */
const FILE_TIMEOUT_MS = 10 * 60_000
/** A test run alone may take this many times as long as its whole file did, plus the margin. */
const ALONE_FACTOR = 3
const ALONE_MARGIN_MS = 10_000

/** One test, or a whole test file, and the lines of the mutated files it runs. */
export interface Unit {
  /** The test file, from the root. */
  file: string
  /** The test's full name, as `bun test -t` matches it. Null stands for every test in the file. */
  name: string | null
  ms: number
  lines: Map<string, Set<number>>
}

/** Reads an lcov report: for each file, how many times each line ran. Paths in the report are from `cwd`. */
export function parseLcov(report: string, cwd: string): Map<string, Map<number, number>> {
  const files = new Map<string, Map<number, number>>()
  let lines: Map<number, number> | undefined
  for (const row of report.split("\n")) {
    if (row.startsWith("SF:")) {
      lines = new Map()
      files.set(resolve(cwd, row.slice(3)), lines)
    } else if (row.startsWith("DA:") && lines) {
      const [line, count] = row.slice(3).split(",").map(Number)
      if (Number.isInteger(line) && Number.isFinite(count)) lines.set(line!, Math.max(count!, lines.get(line!) ?? 0))
    } else if (row === "end_of_record") lines = undefined
  }
  return files
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }
const decode = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (entity, code: string) =>
    code.startsWith("#x") || code.startsWith("#X")
      ? String.fromCodePoint(parseInt(code.slice(2), 16))
      : code.startsWith("#")
        ? String.fromCodePoint(Number(code.slice(1)))
        : (ENTITIES[code] ?? entity),
  )

/**
 * Reads the full names of the tests that ran, from the JUnit report of one test file. A full name is the names of
 * the describe blocks around a test and the test's own name, joined by spaces. That is what `bun test -t` matches.
 */
export function parseJunit(report: string): string[] {
  const names: string[] = []
  // The first suite is the file. The ones inside it are describe blocks.
  const suites: string[] = []
  let open: { name: string; skipped: boolean } | undefined
  const nameOf = (attributes: string) => decode(/\bname="([^"]*)"/.exec(attributes)?.[1] ?? "")
  const fullName = (name: string) => [...suites.slice(1), name].join(" ")
  for (const [, closing, tag, attributes, selfClosing] of report.matchAll(/<(\/?)(testsuite|testcase|skipped)\b([^>]*?)(\/?)>/g)) {
    if (tag === "testsuite") {
      if (closing) suites.pop()
      else if (!selfClosing) suites.push(nameOf(attributes!))
    } else if (tag === "testcase") {
      if (closing) {
        if (open && !open.skipped) names.push(open.name)
        open = undefined
      } else if (selfClosing) names.push(fullName(nameOf(attributes!)))
      else open = { name: fullName(nameOf(attributes!)), skipped: false }
    } else if (open && !closing) open.skipped = true
  }
  return names
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** A `bun test -t` pattern that matches these full names and no others. */
export const exactly = (names: string[]) => `^(?:${names.map(escape).join("|")})$`

export interface Measure {
  /** Test files, from the root. */
  testFiles: string[]
  workers: Worker[]
  /** The folder the tests run in, from the root. */
  base: string
  /** Where coverage reports go. */
  scratch: string
  /** The lines that hold a mutant, in each mutated file. */
  wanted: Map<string, Set<number>>
  log: (message: string) => void
}

/** A test file as `bun test` takes it, from the folder the tests run in. */
export const testArg = (base: string, file: string) => `./${relative(base, file)}`

/**
 * Finds the tests that run the mutated lines. Each test file runs once with coverage, which also checks that it
 * passes. In each file that runs a mutated line, each test then runs alone with coverage, so a mutant runs only the
 * tests that reach it. A file with a test that fails alone, twice, runs whole.
 */
export async function measureTests({ testFiles, workers, base, scratch, wanted, log }: Measure): Promise<Unit[]> {
  let reports = 0
  const coverage = async (worker: Worker, args: string[], timeoutMs: number) => {
    const dir = join(scratch, "coverage", String(reports++))
    const run = await runBun(worker, ["test", ...args, "--coverage", "--coverage-reporter=lcov", `--coverage-dir=${dir}`], timeoutMs)
    return { run, dir, lines: () => linesRun(join(dir, "lcov.info"), worker) }
  }
  const linesRun = (report: string, worker: Worker) => {
    const lines = new Map<string, Set<number>>()
    if (!existsSync(report)) return lines
    for (const [path, counts] of parseLcov(readFileSync(report, "utf8"), worker.cwd)) {
      const file = relative(worker.folder, path)
      if (!wanted.has(file)) continue
      lines.set(file, new Set([...counts].filter(([, count]) => count > 0).map(([line]) => line)))
    }
    return lines
  }

  // Bun writes no JUnit report into a folder that does not exist.
  mkdirSync(join(scratch, "junit"), { recursive: true })
  // Names are null when Bun wrote no JUnit report. Then the file runs whole.
  const files = new Map<string, { names: string[] | null; ms: number; lines: Map<string, Set<number>> }>()
  const failures: string[] = []
  await onWorkers(testFiles, workers, async (file, worker) => {
    const junit = join(scratch, "junit", `${testFiles.indexOf(file)}.xml`)
    const { run, lines } = await coverage(worker, [testArg(base, file), "--reporter=junit", `--reporter-outfile=${junit}`], FILE_TIMEOUT_MS)
    if (run.code !== 0) {
      failures.push(`${file} ${run.timedOut ? "timed out" : "fails"} with no mutant:\n${run.output.trim().split("\n").slice(-15).join("\n")}`)
      return
    }
    files.set(file, { names: existsSync(junit) ? parseJunit(readFileSync(junit, "utf8")) : null, ms: run.ms, lines: lines() })
  })
  if (failures.length) throw new Error(`The tests must pass before any mutant runs.\n\n${failures.join("\n\n")}`)

  const units: Unit[] = []
  const alone: { file: string; name: string }[] = []
  for (const [file, { names, ms, lines }] of files) {
    const reaches = [...wanted].some(([source, wantedLines]) => [...(lines.get(source) ?? [])].some((line) => wantedLines.has(line)))
    if (!reaches || names?.length === 0) continue
    if (names === null) units.push({ file, name: null, ms, lines })
    else if (names.length === 1) units.push({ file, name: names[0]!, ms, lines })
    else alone.push(...names.map((name) => ({ file, name })))
  }

  log(`Measuring which of ${alone.length} tests run the mutated lines…`)
  const found = new Map<string, Unit[]>()
  const together = new Set<string>()
  await onWorkers(alone, workers, async ({ file, name }, worker) => {
    if (together.has(file)) return
    const args = [testArg(base, file), "-t", exactly([name])]
    const timeout = files.get(file)!.ms * ALONE_FACTOR + ALONE_MARGIN_MS
    let measured = await coverage(worker, args, timeout)
    // A test that fails under load may pass when it runs again.
    if (measured.run.code !== 0) measured = await coverage(worker, args, timeout)
    if (measured.run.code !== 0) {
      together.add(file)
      return
    }
    ;(found.get(file) ?? found.set(file, []).get(file)!).push({ file, name, ms: measured.run.ms, lines: measured.lines() })
  })
  for (const file of new Set(alone.map(({ file }) => file))) {
    const { ms, lines } = files.get(file)!
    if (together.has(file)) units.push({ file, name: null, ms, lines })
    else units.push(...(found.get(file) ?? []))
  }
  if (together.size) log(`These test files run whole, as a test in each fails when it runs alone: ${[...together].join(", ")}`)
  return units
}
