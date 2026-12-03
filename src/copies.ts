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
    const to = join(folder, packages)
    makeFolder(dirname(to))
    // cp keeps the links in node_modules, so a workspace package resolves to the copy and not to the project.
    // macOS's cp clones each file with -c, and GNU cp with --reflink.
    const args = process.platform === "darwin" ? ["-cRp"] : ["-a", "--reflink=auto"]
    const copy = Bun.spawn(["cp", ...args, join(root, packages), to], { stderr: "pipe" })
    if ((await copy.exited) !== 0) throw new Error(`Could not copy ${packages}: ${(await new Response(copy.stderr).text()).trim()}`)
  }
}
