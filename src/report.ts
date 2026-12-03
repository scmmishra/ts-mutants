import type { Result, Status } from "./run"
import type { Mutant } from "./mutants"

/** Lines of code shown for each side of a change. */
const SHOWN_LINES = 4

/** The lines a mutant changes, before and after, as in a diff. */
export function showChange(mutant: Mutant, source: string): string {
  const from = source.lastIndexOf("\n", mutant.start - 1) + 1
  const lineEnd = (text: string, offset: number) => {
    const end = text.indexOf("\n", offset)
    return end < 0 ? text.length : end
  }
  const mutated = source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end)
  const before = source.slice(from, lineEnd(source, mutant.end))
  const after = mutated.slice(from, lineEnd(mutated, mutant.start + mutant.replacement.length))
  const side = (sign: string, text: string) => {
    const lines = text.split("\n")
    const shown = lines.slice(0, SHOWN_LINES).map((line) => `  ${sign} ${line.trim()}`)
    if (lines.length > SHOWN_LINES) shown.push(`  ${sign} …`)
    return shown.join("\n")
  }
  return `${side("-", before)}\n${side("+", after)}`
}

export const place = (mutant: Mutant) => `${mutant.file}:${mutant.line}:${mutant.column}`

export function describeResult(result: Result, source: string): string {
  return `${result.status.padEnd(9)} ${place(result)}  ${result.kind}\n${showChange(result, source)}`
}

const ORDER: Status[] = ["caught", "missed", "timeout", "uncovered", "flaky"]

export function summary(results: Result[], ms: number): string {
  const counts = ORDER.map((status) => {
    const count = results.filter((result) => result.status === status).length
    return `${count} ${status}`
  })
  return `${results.length} mutants: ${counts.join(", ")}. Took ${duration(ms)}.`
}

export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}
