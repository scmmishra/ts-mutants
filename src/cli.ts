#!/usr/bin/env bun
import { availableParallelism } from "node:os"
import { writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { describeResult, place, showChange, summary } from "./report"
import { plan, testMutants, type Status } from "./run"

const HELP = `Usage: ts-mutants [files…] [options]

Makes one small change to the code at a time, a mutant, and runs the tests that
run the changed line. It lists each mutant no test notices.

With no files and no --since, it takes the lines changed since the last commit.

Options:
  --since <commit>  Take only the lines changed since this commit.
  --tests <path>    Run only the test files under this path. Repeat it for more.
  --jobs <n>        How many mutants run at once. The default is <jobs>.
  --list            List the mutants, and run nothing.
  --json <file>     Write every mutant and its result to this file.
  -h, --help        Show this help.

It exits with 1 when a mutant is missed, uncovered or flaky, and 2 on an error.`

/** Results that say a test is missing. */
const FAILING: Status[] = ["missed", "uncovered", "flaky"]

async function main(): Promise<number> {
  const defaultJobs = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)))
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      since: { type: "string" },
      tests: { type: "string", multiple: true, default: [] },
      jobs: { type: "string", default: String(defaultJobs) },
      list: { type: "boolean", default: false },
      json: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  })
  if (values.help) {
    console.log(HELP.replace("<jobs>", String(defaultJobs)))
    return 0
  }
  const jobs = Number(values.jobs)
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error("--jobs takes a whole number above 0.")

  const since = values.since ?? (positionals.length ? undefined : "HEAD")
  const found = plan({ cwd: process.cwd(), files: positionals, since })
  if (!found.mutants.length) {
    console.log(since ? `No code changed since ${since}.` : "Found no mutants.")
    return 0
  }
  if (values.list) {
    for (const mutant of found.mutants) console.log(`${place(mutant)}  ${mutant.kind}\n${showChange(mutant, found.sources.get(mutant.file)!)}\n`)
    console.log(`${found.mutants.length} mutants.`)
    return 0
  }

  const started = Date.now()
  const progress = process.stderr.isTTY
  const results = await testMutants(found, {
    tests: values.tests,
    jobs,
    log: (message) => console.error(message),
    onResult: (result, done, total) => {
      if (progress) process.stderr.write(`\r\x1b[K${done}/${total}`)
      if (result.status === "caught") return
      if (progress) process.stderr.write("\r\x1b[K")
      console.log(`${describeResult(result, found.sources.get(result.file)!)}\n`)
    },
  })
  if (progress) process.stderr.write("\r\x1b[K")
  console.log(summary(results, Date.now() - started))
  if (values.json) writeFileSync(values.json, JSON.stringify(results, null, 2))
  return results.some((result) => FAILING.includes(result.status)) ? 1 : 0
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 2
}
