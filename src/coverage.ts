import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { parseRecord, RECORD } from "./probes"
import { onWorkers, runBun, type Worker } from "./workers"

/** A coverage run of one test file that takes longer than this has hung. */
const FILE_TIMEOUT_MS = 10 * 60_000
/** A test run alone may take this many times as long as its whole file did, plus the margin. */
const ALONE_FACTOR = 3
const ALONE_MARGIN_MS = 10_000

/** One test, or a whole test file, and what it does with the mutated files. */
export interface Unit {
  /** The test file, from the root. */
  file: string
  /** The names of the describe blocks around the test, then the test's own name. Null stands for every test in the file. */
  path: string[] | null
  ms: number
  /** The lines it runs, in each mutated file. */
  lines: Map<string, Set<number>>
  /** The mutated files whose probes it recorded. For any other file, nothing is known about which mutants differ. */
  probed: Set<string>
  /** The mutants whose value differed while it ran. */
  differs: Set<number>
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
 * Reads the tests that ran, from the JUnit report of one test file. Each is the names of the describe blocks around
 * the test, then the test's own name.
 */
export function parseJunit(report: string): string[][] {
  const tests: string[][] = []
  // The first suite is the file. The ones inside it are describe blocks.
  const suites: string[] = []
  let open: { path: string[]; skipped: boolean } | undefined
  const nameOf = (attributes: string) => decode(/\bname="([^"]*)"/.exec(attributes)?.[1] ?? "")
  const pathOf = (attributes: string) => [...suites.slice(1), nameOf(attributes)]
  for (const [, closing, tag, attributes, selfClosing] of report.matchAll(/<(\/?)(testsuite|testcase|skipped)\b([^>]*?)(\/?)>/g)) {
    if (tag === "testsuite") {
      if (closing) suites.pop()
      else if (!selfClosing) suites.push(nameOf(attributes!))
    } else if (tag === "testcase") {
      if (closing) {
        if (open && !open.skipped) tests.push(open.path)
        open = undefined
      } else if (selfClosing) tests.push(pathOf(attributes!))
      else open = { path: pathOf(attributes!), skipped: false }
    } else if (open && !closing) open.skipped = true
  }
  return tests
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** A `bun test -t` pattern that matches these tests and no others. Bun matches a test by its names joined by spaces. */
export const exactly = (tests: string[][]) => `^(?:${tests.map((path) => escape(path.join(" "))).join("|")})$`

/** A test as `bun test` prints it when it fails. */
export const printed = (path: string[]) => path.join(" > ")

export interface Measure {
  /** Test files, from the root. */
  testFiles: string[]
  workers: Worker[]
  /** The folder the tests run in, from the root. */
  base: string
  /** Where reports go. */
  scratch: string
  /** The lines that hold a mutant, in each mutated file. */
  wanted: Map<string, Set<number>>
  /** The mutated files as they are, by path from the root. */
  sources: Map<string, string>
  /** The mutated files that take probes, with their probes in. A file's number, in the records, is its place here. */
  withProbes: Map<string, string>
  log: (message: string) => void
}

/** A test file as `bun test` takes it, from the folder the tests run in. */
export const testArg = (base: string, file: string) => `./${relative(base, file)}`

/**
 * Finds the tests that run the mutated lines, and the mutants whose value differs in each.
 *
 * Each test file runs once with coverage, on the code as it is, which also checks that it passes. In each file that
 * runs a mutated line, each test then runs alone, with coverage and with the probes in the code. So a mutant runs
 * only the tests that reach it, and of those only the tests where its value differs. A file with a test that fails
 * alone, twice, runs whole, and nothing is known about which mutants differ in it.
 */
export async function measureTests({ testFiles, workers, base, scratch, wanted, sources, withProbes, log }: Measure): Promise<Unit[]> {
  let reports = 0
  const coverage = async (worker: Worker, args: string[], timeoutMs: number) => {
    const dir = join(scratch, "coverage", String(reports++))
    const record = join(dir, "record")
    mkdirSync(dir, { recursive: true })
    const run = await runBun(worker, ["test", ...args, "--coverage", "--coverage-reporter=lcov", `--coverage-dir=${dir}`], timeoutMs, { [RECORD]: record })
    return { run, lines: () => linesRun(join(dir, "lcov.info"), worker), record: () => recorded(record) }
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
  const probedFiles = [...withProbes.keys()]
  const recorded = (record: string) => {
    const { loaded, differs } = parseRecord(existsSync(record) ? readFileSync(record, "utf8") : "")
    return { probed: new Set([...loaded].map((id) => probedFiles[id]!)), differs }
  }
  const unknown = () => ({ probed: new Set<string>(), differs: new Set<number>() })
  const write = (worker: Worker, files: Map<string, string>) => {
    for (const [file, source] of files) writeFileSync(join(worker.folder, file), source)
  }
  const asItIs = new Map([...withProbes.keys()].map((file) => [file, sources.get(file)!]))

  // Bun writes no JUnit report into a folder that does not exist.
  mkdirSync(join(scratch, "junit"), { recursive: true })
  // Names are null when Bun wrote no JUnit report. Then the file runs whole.
  const files = new Map<string, { tests: string[][] | null; ms: number; lines: Map<string, Set<number>> }>()
  const failures: string[] = []
  await onWorkers(testFiles, workers, async (file, worker) => {
    const junit = join(scratch, "junit", `${testFiles.indexOf(file)}.xml`)
    const { run, lines } = await coverage(worker, [testArg(base, file), "--reporter=junit", `--reporter-outfile=${junit}`], FILE_TIMEOUT_MS)
    if (run.code !== 0) {
      failures.push(`${file} ${run.timedOut ? "timed out" : "fails"} with no mutant:\n${run.output.trim().split("\n").slice(-15).join("\n")}`)
      return
    }
    files.set(file, { tests: existsSync(junit) ? parseJunit(readFileSync(junit, "utf8")) : null, ms: run.ms, lines: lines() })
  })
  if (failures.length) throw new Error(`The tests must pass before any mutant runs.\n\n${failures.join("\n\n")}`)

  const units: Unit[] = []
  const alone: { file: string; path: string[] }[] = []
  for (const [file, { tests, ms, lines }] of files) {
    const reaches = [...wanted].some(([source, wantedLines]) => [...(lines.get(source) ?? [])].some((line) => wantedLines.has(line)))
    if (!reaches) continue
    if (tests === null) units.push({ file, path: null, ms, lines, ...unknown() })
    else alone.push(...tests.map((path) => ({ file, path })))
  }

  log(`Measuring what each of ${alone.length} tests does with the mutated lines…`)
  const found = new Map<string, Unit[]>()
  const together = new Set<string>()
  const blind = new Set<string>()
  for (const worker of workers) write(worker, withProbes)
  try {
    await onWorkers(alone, workers, async ({ file, path }, worker) => {
      if (together.has(file)) return
      const args = [testArg(base, file), "-t", exactly([path])]
      const timeout = files.get(file)!.ms * ALONE_FACTOR + ALONE_MARGIN_MS
      const units = found.get(file) ?? found.set(file, []).get(file)!
      let measured = await coverage(worker, args, timeout)
      // A test that fails under load may pass when it runs again.
      if (measured.run.code !== 0) measured = await coverage(worker, args, timeout)
      if (measured.run.code === 0) {
        units.push({ file, path, ms: measured.run.ms, lines: measured.lines(), ...measured.record() })
        return
      }
      // The test may fail because it needs the tests before it, or because of the probes. The code as it is tells.
      write(worker, asItIs)
      try {
        measured = await coverage(worker, args, timeout)
      } finally {
        write(worker, withProbes)
      }
      if (measured.run.code !== 0) together.add(file)
      else {
        blind.add(`${file} > ${printed(path)}`)
        units.push({ file, path, ms: measured.run.ms, lines: measured.lines(), ...unknown() })
      }
    })
  } finally {
    for (const worker of workers) write(worker, asItIs)
  }
  for (const file of new Set(alone.map(({ file }) => file))) {
    const { ms, lines } = files.get(file)!
    if (together.has(file)) units.push({ file, path: null, ms, lines, ...unknown() })
    else units.push(...(found.get(file) ?? []))
  }
  if (together.size) log(`These test files run whole, as a test in each fails when it runs alone: ${[...together].join(", ")}`)
  if (blind.size) log(`These tests fail with the probes in the code, so they run on every mutant they reach: ${[...blind].join(", ")}`)
  return units
}
