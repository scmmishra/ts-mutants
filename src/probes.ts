/**
 * A probe checks, while the tests run the code as it is, whether a mutant would compute another value there.
 * A mutant whose value never differs in a test cannot make that test fail, so the test need not run on it.
 *
 * A probe wraps an expression in a call that returns the expression's own value. It never runs code that the
 * code as it is would skip, except code that by its syntax only reads values.
 */
export type Probe =
  /** `left operator right`, where the mutant has the operator `to`. Both run both sides. */
  | { shape: "binary"; start: number; end: number; operatorStart: number; operatorEnd: number; operator: string; to: string; truthiness: boolean }
  /** An expression that only reads values, where the mutant is the constant `value`. */
  | { shape: "constant"; start: number; end: number; value: boolean; truthiness: boolean }
  /**
   * The left side of `left operator right`, where the mutant has the operator `to`. `right` is the right side's
   * code if it only reads values. Without it, a mutant differs whenever it runs the right side and the code as it is
   * does not, or the other way round.
   */
  | { shape: "logical"; start: number; end: number; operator: string; to: string; right: string | null; truthiness: boolean }
  /** The value before a `?.`, where the mutant has a plain `.` and so differs when the value is null or undefined. */
  | { shape: "optional"; start: number; end: number }

/** The variable that names the file a test run records into. */
export const RECORD = "TS_MUTANTS_RECORD"

/**
 * The functions the probes call, added at the end of each file that holds probes. Function declarations work in
 * the lines above them. Each line a run records is written once, as it happens, so a test that ends early loses
 * nothing: `L` and a file's number when the file loads, and `D` and a mutant's number when its value differs.
 */
const RUNTIME = `
function __tsmMark(line) {
  const state = (globalThis.__tsMutants ??= { seen: new Set(), fs: require("node:fs") })
  if (state.seen.has(line)) return
  state.seen.add(line)
  if (process.env.${RECORD}) state.fs.appendFileSync(process.env.${RECORD}, line + "\\n")
}
function __tsmDiffers(a, b, truthiness) {
  return truthiness ? !a !== !b : !Object.is(a, b)
}
function __tsmApply(operator, left, right) {
  switch (operator) {
    case "===": return left === right
    case "!==": return left !== right
    case "==": return left == right
    case "!=": return left != right
    case "<": return left < right
    case "<=": return left <= right
    case ">": return left > right
    case ">=": return left >= right
    case "+": return left + right
    case "-": return left - right
    case "*": return left * right
    case "/": return left / right
    case "%": return left % right
  }
  throw new Error("ts-mutants has no operator " + operator)
}
function __tsmBinary(left, right, operator, truthiness, mutants) {
  let value
  try {
    value = __tsmApply(operator, left, right)
  } catch (error) {
    for (const [, id] of mutants) __tsmMark("D" + id)
    throw error
  }
  for (const [to, id] of mutants) {
    let differs = true
    try {
      differs = __tsmDiffers(value, __tsmApply(to, left, right), truthiness)
    } catch {}
    if (differs) __tsmMark("D" + id)
  }
  return value
}
function __tsmConstant(value, truthiness, mutants) {
  for (const [constant, id] of mutants) if (__tsmDiffers(value, constant, truthiness)) __tsmMark("D" + id)
  return value
}
function __tsmRunsRight(operator, left) {
  return operator === "&&" ? !!left : operator === "||" ? !left : left == null
}
function __tsmLogical(left, right, operator, truthiness, mutants) {
  for (const [to, id] of mutants) {
    const original = __tsmRunsRight(operator, left)
    const mutant = __tsmRunsRight(to, left)
    if (original === mutant) continue
    let differs = true
    if (right) {
      try {
        const value = right()
        differs = __tsmDiffers(original ? value : left, mutant ? value : left, truthiness)
      } catch {}
    }
    if (differs) __tsmMark("D" + id)
  }
  return left
}
function __tsmOptional(value, id) {
  if (value == null) __tsmMark("D" + id)
  return value
}
`

interface Edit {
  at: number
  /** Edits at one place apply in this order: the ends of wraps, then the starts, then text that replaces code. */
  rank: number
  /** Among the ends of wraps at one place, the wrap that starts last ends first. Among the starts, the one that ends last starts first. */
  span: number
  sequence: number
  text: string
  /** How much code the text replaces. */
  removes: number
}

/**
 * Adds the probes of a file's mutants to its source. `mutants` pairs each probe with its mutant's number. No line
 * moves, so line coverage of the result still fits the file. It returns null if the result does not parse.
 */
export function addProbes(source: string, fileId: number, mutants: { id: number; probe: Probe }[], parses: (source: string) => boolean): string | null {
  // Mutants of one expression share one probe, so the expression runs once.
  const groups = new Map<string, { id: number; probe: Probe }[]>()
  for (const mutant of mutants) {
    const { shape, start, end } = mutant.probe
    const key = `${shape}:${start}:${end}`
    ;(groups.get(key) ?? groups.set(key, []).get(key)!).push(mutant)
  }

  const edits: Edit[] = []
  let sequence = 0
  const wrap = (start: number, end: number, before: string, after: string) => {
    sequence++
    // The brackets keep a comma or an object inside the wrap one argument.
    edits.push({ at: start, rank: 1, span: -end, sequence, text: `${before}((`, removes: 0 })
    edits.push({ at: end, rank: 0, span: -start, sequence: -sequence, text: `)${after})`, removes: 0 })
  }
  for (const group of groups.values()) {
    const probe = group[0]!.probe
    // Each mutant of the group, as what sets it apart and its number.
    const pairs = (key: "to" | "value") => JSON.stringify(group.map((mutant) => [(mutant.probe as unknown as Record<string, unknown>)[key], mutant.id]))
    switch (probe.shape) {
      case "binary":
        wrap(probe.start, probe.end, "__tsmBinary", `, ${JSON.stringify(probe.operator)}, ${probe.truthiness}, ${pairs("to")}`)
        edits.push({ at: probe.operatorStart, rank: 2, span: 0, sequence: 0, text: "), (", removes: probe.operatorEnd - probe.operatorStart })
        break
      case "constant":
        wrap(probe.start, probe.end, "__tsmConstant", `, ${probe.truthiness}, ${pairs("value")}`)
        break
      case "logical": {
        const right = probe.right === null ? "null" : `() => (${probe.right})`
        wrap(probe.start, probe.end, "__tsmLogical", `, ${right}, ${JSON.stringify(probe.operator)}, ${probe.truthiness}, ${pairs("to")}`)
        break
      }
      case "optional":
        wrap(probe.start, probe.end, "__tsmOptional", `, ${group[0]!.id}`)
        break
    }
  }
  edits.sort((a, b) => a.at - b.at || a.rank - b.rank || a.span - b.span || a.sequence - b.sequence)

  let result = ""
  let from = 0
  for (const edit of edits) {
    result += source.slice(from, edit.at) + edit.text
    from = edit.at + edit.removes
  }
  result += `${source.slice(from)}\n${RUNTIME}__tsmMark("L${fileId}")\n`
  return parses(result) ? result : null
}

/** What one test run recorded: the files that loaded, and the mutants whose value differed. */
export function parseRecord(record: string): { loaded: Set<number>; differs: Set<number> } {
  const loaded = new Set<number>()
  const differs = new Set<number>()
  for (const line of record.split("\n")) {
    if (line.startsWith("L")) loaded.add(Number(line.slice(1)))
    else if (line.startsWith("D")) differs.add(Number(line.slice(1)))
  }
  return { loaded, differs }
}
