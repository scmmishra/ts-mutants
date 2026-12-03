import { dlopen, FFIType } from "bun:ffi"
import { constants, copyFileSync, lstatSync, mkdirSync, readlinkSync, symlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { packageFolders, projectFiles } from "./git"

/**
 * Copies the project into `folder`, for one worker. A mutant is written into a copy, so the files being worked on
 * never change. The copy holds the project's files and its node_modules folders, and leaves out .git and other
 * ignored files, such as build output.
 */
export async function copyProject(root: string, folder: string) {
  const made = new Set<string>()
  const makeFolder = (path: string) => {
    if (made.has(path)) return
    mkdirSync(path, { recursive: true })
    made.add(path)
  }
  for (const file of projectFiles(root)) {
    const from = join(root, file)
    const to = join(folder, file)
    makeFolder(dirname(to))
    if (lstatSync(from).isSymbolicLink()) symlinkSync(readlinkSync(from), to)
    // On a file system that can, the copy shares the file's blocks until one changes, so it takes no room.
    else copyFileSync(from, to, constants.COPYFILE_FICLONE)
  }
  for (const packages of packageFolders(root)) {
    const from = join(root, packages)
    const to = join(folder, packages)
    makeFolder(dirname(to))
    if (cloneFolder(from, to)) continue
    // cp keeps the links in node_modules, so a workspace package resolves to the copy and not to the project.
    // macOS's cp clones each file with -c, and GNU cp with --reflink.
    const args = process.platform === "darwin" ? ["-cRp"] : ["-a", "--reflink=auto"]
    const copy = Bun.spawn(["cp", ...args, from, to], { stderr: "pipe" })
    if ((await copy.exited) !== 0) throw new Error(`Could not copy ${packages}: ${(await new Response(copy.stderr).text()).trim()}`)
  }
}

/**
 * macOS's clonefile, which clones a folder and all in it in one call. That takes about a tenth of the time cp takes
 * to clone a large node_modules file by file. No command line tool calls it on a folder.
 */
const clonefile =
  process.platform === "darwin"
    ? dlopen("libSystem.B.dylib", { clonefile: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 } }).symbols.clonefile
    : null

/** Clones a folder in one call. It says false where that cannot be done, such as off macOS or onto another volume. */
function cloneFolder(from: string, to: string): boolean {
  if (!clonefile) return false
  return clonefile(Buffer.from(`${from}\0`), Buffer.from(`${to}\0`), 0) === 0
}
