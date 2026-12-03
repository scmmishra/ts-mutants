import { existsSync } from "node:fs"
import { basename, join } from "node:path"

/** The lines changed in each file. A file Git does not track yet maps to null, as all of it is new. */
export type Changes = Map<string, Set<number> | null>

export function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "core.quotePath=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`)
  return result.stdout.toString()
}

const list = (output: string) => output.split("\0").filter(Boolean)

export const gitRoot = (cwd: string) => git(cwd, ["rev-parse", "--show-toplevel"]).trim()

/** The project's files: those Git tracks, and new ones it does not ignore. Paths are from the root. */
export function projectFiles(root: string): string[] {
  const files = list(git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]))
  return [...new Set(files)].filter((file) => existsSync(join(root, file)))
}

/** The node_modules folders Git ignores, which the tests need. */
export function packageFolders(root: string): string[] {
  return list(git(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]))
    .filter((path) => path.endsWith("/") && basename(path) === "node_modules")
    .map((path) => path.slice(0, -1))
}

/** The lines added or changed since `since`, in the working tree. */
export function changesSince(root: string, since: string): Changes {
  const changes: Changes = parseDiff(git(root, ["diff", "--no-color", "--no-ext-diff", "--unified=0", since, "--"]))
  for (const file of list(git(root, ["ls-files", "-z", "--others", "--exclude-standard"]))) changes.set(file, null)
  return changes
}

/** Reads the new side of a diff made with --unified=0. */
export function parseDiff(diff: string): Map<string, Set<number>> {
  const changes = new Map<string, Set<number>>()
  let lines: Set<number> | undefined
  for (const row of diff.split("\n")) {
    if (row.startsWith("+++ ")) {
      const path = unquote(row.slice(4))
      lines = path === "/dev/null" ? undefined : new Set()
      if (lines) changes.set(path.replace(/^b\//, ""), lines)
      continue
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(row)
    if (!hunk || !lines) continue
    const from = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    for (let line = from; line < from + count; line++) lines.add(line)
  }
  for (const [path, changed] of changes) if (!changed.size) changes.delete(path)
  return changes
}

/** Git quotes a path that holds a quote, a backslash or a control character, much as JSON does. */
const unquote = (path: string) => (path.startsWith('"') ? (JSON.parse(path) as string) : path)
