import { resolve } from "node:path"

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
