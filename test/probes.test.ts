import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findMutants, parses } from "../src/mutants"
import { addProbes, parseRecord, RECORD } from "../src/probes"

const dir = mkdtempSync(join(tmpdir(), "ts-mutants-probes-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let runs = 0

const withProbes = (source: string) => {
  const probes = findMutants("m.ts", source).flatMap((mutant, id) => (mutant.probe ? [{ id, probe: mutant.probe }] : []))
  return addProbes(source, 0, probes, (result) => parses("m.ts", result))!
}

/**
 * Runs `calls` on the module `source` with its probes in. It returns what the calls print, and the code of each
 * mutant whose value differed.
 */
function probe(source: string, calls: string) {
  const folder = join(dir, String(runs++))
  const record = join(folder, "record")
  const run = (module: string) => {
    rmSync(folder, { recursive: true, force: true })
    Bun.spawnSync(["mkdir", "-p", folder])
    writeFileSync(join(folder, "m.ts"), module)
    writeFileSync(join(folder, "calls.ts"), `import * as m from "./m"\n${calls}\n`)
    const result = Bun.spawnSync([process.execPath, "calls.ts"], { cwd: folder, env: { ...process.env, [RECORD]: record }, stderr: "pipe" })
    return result.stdout.toString() + result.stderr.toString()
  }
  const asItIs = run(source)
  const output = run(withProbes(source))
  // The probes change nothing the code does.
  expect(output).toBe(asItIs)
  const { loaded, differs } = parseRecord(existsSync(record) ? readFileSync(record, "utf8") : "")
  expect([...loaded]).toEqual([0])
  const mutants = findMutants("m.ts", source)
  return mutants.filter((_, id) => differs.has(id)).map((mutant) => source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end))
}

test("an operator differs only for values that tell the two operators apart", () => {
  const source = "export const f = (a: number) => a >= 100"
  // No call passes 100, so > gives what >= gives.
  expect(probe(source, "console.log(m.f(200))")).toEqual(["export const f = (a: number) => false", "export const f = (a: number) => a < 100"])
  expect(probe(source, "console.log(m.f(100))")).toEqual([
    "export const f = (a: number) => false",
    "export const f = (a: number) => a > 100",
    "export const f = (a: number) => a < 100",
  ])
})

test("an operator that throws on the mutant differs, and one that throws as it is differs too", () => {
  expect(probe("export const f = (a: bigint, b: bigint) => a * b", "console.log(String(m.f(1n, 0n)))")).toEqual([
    "export const f = (a: bigint, b: bigint) => a / b",
  ])
  expect(probe("export const f = (a: bigint, b: bigint) => a / b", "try { m.f(1n, 0n) } catch { console.log('threw') }")).toEqual([
    "export const f = (a: bigint, b: bigint) => a * b",
  ])
})

test("a condition that is only tested differs from a constant by truthiness, and any other by value", () => {
  const tested = "export const f = (a: unknown) => (a ? 1 : 2)"
  expect(probe(tested, "console.log(m.f(5))")).toEqual(["export const f = (a: unknown) => (false ? 1 : 2)"])
  const kept = "export const f = (a: any) => [a.b || a.c]"
  // 5 is truthy as true is, but the array would hold another value.
  expect(probe(kept, "console.log(m.f({ b: 5 }))")).toContain("export const f = (a: any) => [true]")
})

test("code that does more than read values takes no probe for a constant in its place", () => {
  const probed = (source: string) =>
    findMutants("m.ts", source)
      .filter((mutant) => mutant.probe)
      .map((mutant) => `${mutant.kind} ${mutant.replacement}`)
  // if (true) would not call shift, and () => undefined would not call save.
  expect(probed("if (list.shift()) f()")).toEqual([])
  expect(probed("const f = () => save()")).toEqual([])
  expect(probed("if (await x) f()")).toEqual([])
  expect(probed("if (a.b) f()")).toEqual(["condition true", "condition false"])
  // The always-differing kinds take none either.
  expect(probed("f(!a, true, [1])")).toEqual([])
  // A wrap around a method would call it without its object.
  expect(probed("a.b?.()")).toEqual([])
  expect(probed("a?.b()")).toEqual(["optional ."])
})

test("&& and || differ when the mutant gives another value, or runs code the other skips", () => {
  const reads = "export const f = (a: any) => a && a.b"
  // With null, a || a.b reads a property of null and throws.
  expect(probe(reads, "console.log(m.f(null))")).toContain("export const f = (a: any) => a || a.b")
  // With an object whose b is the object itself, both give the same value.
  expect(probe(reads, "const a: any = {}; a.b = a; console.log(m.f(a) === a)")).not.toContain("export const f = (a: any) => a || a.b")
  const same = "export const f = (a: any, b: any) => a || b"
  expect(probe(same, "console.log(m.f(1, 1))")).toEqual(["export const f = (a: any, b: any) => true", "export const f = (a: any, b: any) => false"])

  const calls = "export const f = (a: any, g: () => number) => a ?? g()"
  // 0 ?? g() and 0 && g() both give 0 and neither calls g.
  expect(probe(calls, "console.log(m.f(0, () => 1))")).toEqual([])
  // 5 ?? g() gives 5, and 5 && g() calls g.
  expect(probe(calls, "console.log(m.f(5, () => 5))")).toEqual(["export const f = (a: any, g: () => number) => a && g()"])
})

test("a ?. differs from a . only on null and undefined", () => {
  const source = "export const f = (a: any) => a?.b"
  expect(probe(source, "console.log(m.f({ b: 1 }))")).toEqual([])
  expect(probe(source, "console.log(m.f(undefined))")).toEqual(["export const f = (a: any) => a.b"])
})

test("probes keep commas, objects, brackets and nesting whole", () => {
  const source = [
    "export const f = (a: any, b: any) => {",
    "  let n = 0",
    "  if ((n++, a) && b) n += 10",
    "  const o = (a, b) + 1 < 5 ? { x: a?.[0]?.y ?? 2 } : {}",
    "  while (n < 3) n++",
    "  return [n, o, a === b || !(a > b && b !== 0)]",
    "}",
  ].join("\n")
  probe(source, "console.log(JSON.stringify([m.f(1, 2), m.f([{ y: 0 }], 0), m.f(null, null)]))")
})

test("no line moves, and every probe of this project's own code parses", () => {
  const folder = join(import.meta.dir, "../src")
  // What the probes' own functions add below the file.
  const added = addProbes("", 0, [], () => true)!.split("\n").length - 1
  for (const file of readdirSync(folder)) {
    const source = readFileSync(join(folder, file), "utf8")
    const result = withProbes(source)
    expect(result).not.toBeNull()
    expect(result.split("\n").length - source.split("\n").length).toBe(added)
  }
})
