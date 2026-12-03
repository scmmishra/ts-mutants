import { parse, type ParserPlugin } from "@babel/parser"

/** The kinds of change ts-mutants makes. Each is a small bug that a test should notice. */
export type Kind = "equality" | "comparison" | "arithmetic" | "logical" | "negation" | "condition" | "boolean" | "optional" | "array" | "body"

/** One small change to one file. */
export interface Mutant {
  /** The file, as a path from the project's root. */
  file: string
  kind: Kind
  /** The offsets of the text the mutant replaces. */
  start: number
  end: number
  original: string
  replacement: string
  /** Where the change starts, from 1. */
  line: number
  column: number
  /** The lines of the code the change sits in. A test that runs any of them runs the change. */
  firstLine: number
  lastLine: number
}

interface Node {
  type: string
  start: number
  end: number
  extra?: { parenthesized?: boolean }
  [key: string]: unknown
}

const SWAPS: Record<string, { kind: Kind; to: string[] }> = {
  "===": { kind: "equality", to: ["!=="] },
  "!==": { kind: "equality", to: ["==="] },
  "==": { kind: "equality", to: ["!="] },
  "!=": { kind: "equality", to: ["=="] },
  "<": { kind: "comparison", to: ["<=", ">="] },
  "<=": { kind: "comparison", to: ["<", ">"] },
  ">": { kind: "comparison", to: [">=", "<="] },
  ">=": { kind: "comparison", to: [">", "<"] },
  "+": { kind: "arithmetic", to: ["-"] },
  "-": { kind: "arithmetic", to: ["+"] },
  "*": { kind: "arithmetic", to: ["/"] },
  "/": { kind: "arithmetic", to: ["*"] },
  "%": { kind: "arithmetic", to: ["*"] },
  "&&": { kind: "logical", to: ["||"] },
  "||": { kind: "logical", to: ["&&"] },
  "??": { kind: "logical", to: ["&&"] },
}

/** Operators whose result is true or false. */
const BOOLEAN_OPERATORS = new Set(["===", "!==", "==", "!=", "<", "<=", ">", ">=", "&&", "||"])

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"])

/** TypeScript nodes that hold code that runs. Every other TypeScript node only describes types, which are gone when the code runs. */
const RUNTIME_TS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "TSEnumDeclaration",
  "TSEnumBody",
  "TSEnumMember",
  "TSModuleDeclaration",
  "TSModuleBlock",
  "TSExportAssignment",
  "TSParameterProperty",
])

/** Keys of a node that hold no code. */
const NOT_CODE = new Set(["loc", "start", "end", "extra", "range", "leadingComments", "trailingComments", "innerComments"])

/** Text that, at the start of a statement, joins the line before it when the code has no semicolons. */
const JOINS_LINE_BEFORE = /^[([`+\-/]/

export function parseSource(file: string, source: string) {
  const plugins: ParserPlugin[] = /\.[cm]?tsx?$/.test(file) ? (file.endsWith("x") ? ["typescript", "jsx"] : ["typescript"]) : ["jsx"]
  return parse(source, { sourceType: "module", plugins })
}

const parses = (file: string, source: string) => {
  try {
    parseSource(file, source)
    return true
  } catch {
    return false
  }
}

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && typeof (value as Node).type === "string"

/** Calls `visit` on each node that holds code, with its parents. A node `visit` returns false for keeps its children unvisited. */
function walk(node: Node, parents: Node[], visit: (node: Node, parents: Node[]) => boolean) {
  if ((node.type.startsWith("TS") && !RUNTIME_TS.has(node.type)) || node.declare === true) return
  if (!visit(node, parents)) return
  parents.push(node)
  for (const key in node) {
    if (NOT_CODE.has(key)) continue
    const value = node[key]
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) walk(child, parents, visit)
    } else if (isNode(value)) walk(value, parents, visit)
  }
  parents.pop()
}

/** Finds the mutants of one file. Every mutant it returns still parses. */
export function findMutants(file: string, source: string): Mutant[] {
  const program = parseSource(file, source).program as unknown as Node
  const lineStarts = [0]
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") lineStarts.push(i + 1)
  const lineOf = (offset: number) => {
    let low = 0
    let high = lineStarts.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (lineStarts[middle]! <= offset) low = middle
      else high = middle - 1
    }
    return low + 1
  }

  const mutants: Mutant[] = []
  const seen = new Set<string>()
  // A loop whose condition is always true never ends, so its condition only becomes false.
  const loopTests = new Set<Node>()
  const text = (node: Node) => source.slice(node.start, node.end)

  const add = (kind: Kind, node: Node, parents: Node[], start: number, end: number, replacement: string) => {
    const key = `${start}:${end}:${replacement}`
    if (seen.has(key) || source.slice(start, end) === replacement) return
    seen.add(key)
    if (startsStatement(start, node, parents) && JOINS_LINE_BEFORE.test(replacement)) replacement = `;${replacement}`
    if (!parses(file, source.slice(0, start) + replacement + source.slice(end))) return
    const line = lineOf(start)
    mutants.push({
      file,
      kind,
      start,
      end,
      original: source.slice(start, end),
      replacement,
      line,
      column: start - lineStarts[line - 1]! + 1,
      firstLine: lineOf(node.start),
      lastLine: lineOf(Math.max(node.start, node.end - 1)),
    })
  }

  const swapOperator = (node: Node, parents: Node[]) => {
    const operator = node.operator as string
    const swap = SWAPS[operator]
    if (!swap) return
    const left = node.left as Node
    const right = node.right as Node
    // Swapping + for - in a string join only makes noise.
    if (operator === "+" && [left, right].some((side) => side.type === "StringLiteral" || side.type === "TemplateLiteral")) return
    const at = source.indexOf(operator, left.end)
    if (at < 0 || at >= right.start) return
    for (const to of swap.to) {
      if (node.type !== "LogicalExpression") {
        add(swap.kind, node, parents, at, at + operator.length, to)
        continue
      }
      // && and || bind with different strength, so the new operator could regroup the chain it sits in.
      // Brackets keep the grouping the code was parsed with.
      const grouped = (side: Node) => (side.type === "LogicalExpression" && !side.extra?.parenthesized ? `(${text(side)})` : text(side))
      let replacement =
        source.slice(node.start, left.start) +
        grouped(left) +
        source.slice(left.end, at) +
        to +
        source.slice(at + operator.length, right.start) +
        grouped(right) +
        source.slice(right.end, node.end)
      if (parents.at(-1)?.type === "LogicalExpression" && !node.extra?.parenthesized) replacement = `(${replacement})`
      add(swap.kind, node, parents, node.start, node.end, replacement)
    }
  }

  const condition = (node: Node, parents: Node[], values: boolean[]) => {
    for (const value of values) add("condition", node, parents, node.start, node.end, String(value))
  }

  walk(program, [], (node, parents) => {
    switch (node.type) {
      case "CallExpression": {
        // A log line is not behaviour, and changes to it only make noise.
        const callee = node.callee as Node
        return !(callee.type === "MemberExpression" && (callee.object as Node).type === "Identifier" && (callee.object as Node).name === "console")
      }
      case "BinaryExpression":
      case "LogicalExpression":
        swapOperator(node, parents)
        if (BOOLEAN_OPERATORS.has(node.operator as string)) condition(node, parents, loopTests.has(node) ? [false] : [true, false])
        break
      case "UnaryExpression":
        if (node.operator === "!") add("negation", node, parents, node.start, node.end, source.slice(node.start + 1, node.end))
        break
      case "IfStatement":
      case "ConditionalExpression":
        condition(node.test as Node, [...parents, node], [true, false])
        break
      case "WhileStatement":
      case "DoWhileStatement":
      case "ForStatement":
        if (isNode(node.test)) {
          loopTests.add(node.test)
          condition(node.test, [...parents, node], [false])
        }
        break
      case "BooleanLiteral":
        add("boolean", node, parents, node.start, node.end, String(!node.value))
        break
      case "OptionalMemberExpression":
      case "OptionalCallExpression": {
        if (!node.optional) break
        const before = (node.type === "OptionalCallExpression" ? node.callee : node.object) as Node
        const at = source.indexOf("?.", before.end)
        if (at < 0) break
        const after = source.slice(at + 2).trimStart()
        add("optional", node, parents, at, at + 2, after.startsWith("[") || after.startsWith("(") ? "" : ".")
        break
      }
      case "ArrayExpression":
        if ((node.elements as unknown[]).length) add("array", node, parents, node.start, node.end, "[]")
        break
    }
    if (FUNCTIONS.has(node.type)) {
      const body = node.body as Node
      if (body.type === "BlockStatement") {
        if ((body.body as unknown[]).length) add("body", body, [...parents, node], body.start, body.end, "{}")
      } else if (!(body.type === "Identifier" && body.name === "undefined")) {
        add("body", body, [...parents, node], body.start, body.end, "undefined")
      }
    }
    return true
  })
  return mutants.sort((a, b) => a.start - b.start || a.end - b.end)
}

/** Whether `start`, the start of `node`, is also the start of a statement in a list of statements. */
function startsStatement(start: number, node: Node, parents: Node[]) {
  if (start !== node.start) return false
  for (let i = parents.length - 1; i >= 0; i--) {
    const parent = parents[i]!
    if (parent.start !== start) return false
    if (parent.type === "ExpressionStatement") {
      const holder = parents[i - 1]
      return !!holder && (Array.isArray(holder.body) || holder.type === "SwitchCase")
    }
  }
  return false
}
