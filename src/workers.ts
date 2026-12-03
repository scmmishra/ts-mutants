import { spawn, type ChildProcess } from "node:child_process"

/** One copy of the project, where one test run at a time happens. */
export interface Worker {
  /** The copy's root. */
  folder: string
  /** Where the tests run in the copy. */
  cwd: string
  env: Record<string, string | undefined>
}

export interface Run {
  code: number | null
  timedOut: boolean
  output: string
  ms: number
}

const running = new Set<ChildProcess>()

/** Runs `bun` in its own process group, so a timeout stops the processes the tests started too. */
export function runBun(worker: Worker, args: string[], timeoutMs: number, env: Record<string, string> = {}): Promise<Run> {
  return new Promise((done) => {
    const started = Date.now()
    const child = spawn(process.execPath, args, { cwd: worker.cwd, env: { ...worker.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    running.add(child)
    let output = ""
    child.stdout!.on("data", (data) => (output += data))
    child.stderr!.on("data", (data) => (output += data))
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      stopGroup(child)
    }, timeoutMs)
    child.on("close", (code) => {
      clearTimeout(timer)
      running.delete(child)
      done({ code, timedOut, output, ms: Date.now() - started })
    })
  })
}

function stopGroup(child: ChildProcess) {
  try {
    process.kill(-child.pid!, "SIGKILL")
  } catch {
    // The group has already ended.
  }
}

/** Stops every test run still going. */
export function stopAll() {
  for (const child of running) stopGroup(child)
}

/** Runs each item on a free worker, one at a time per worker. */
export async function onWorkers<T>(items: T[], workers: Worker[], work: (item: T, worker: Worker) => Promise<void>) {
  const queue = [...items]
  await Promise.all(
    workers.map(async (worker) => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item, worker)
    }),
  )
}

/** The first test that failed, as `bun test` prints it, with its describe blocks before it. */
export const firstFailure = (output: string) => /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/m.exec(output.replace(/\x1b\[[0-9;]*m/g, ""))?.[1]
