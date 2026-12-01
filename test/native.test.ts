import { afterEach, expect, test } from "bun:test"
import { type dlopen } from "bun:ffi"
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { loadArchiveNative, nativeLibraryPath, LOCK_EX, LOCK_NB, LOCK_UN } from "../src/native"

const base = resolve(".opencode/test-artifacts")
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, "native-"))
  roots.push(root)
  return root
}

test("native platform selection binds only its supported rename API and preserves syscall results", () => {
  for (const platform of ["darwin", "linux"] as const) {
    const calls: unknown[][] = []
    const open = ((path: string, definitions: object) => {
      expect(path).toBe(platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6")
      expect(Object.keys(definitions).sort()).toEqual(["flock", platform === "darwin" ? "renamex_np" : "renameat2"])
      return { symbols: {
        flock: (...args: unknown[]) => { calls.push(args); return -1 },
        [platform === "darwin" ? "renamex_np" : "renameat2"]: (...args: unknown[]) => { calls.push(args); return -1 },
      } }
    }) as unknown as typeof dlopen
    const native = loadArchiveNative(platform, open)
    expect(native.flock(23, LOCK_EX | LOCK_NB)).toBe(-1)
    expect(native.renameNoReplace("/from", "/to")).toBe(-1)
    expect(calls).toEqual([
      [23, 6],
      platform === "darwin" ? [Buffer.from("/from\0"), Buffer.from("/to\0"), 4]
        : [-100, Buffer.from("/from\0"), -100, Buffer.from("/to\0"), 1],
    ])
  }
  expect(() => nativeLibraryPath("win32")).toThrow("unsupported_native_platform")
})

test("host native rename publishes a directory and refuses existing files, directories and symlinks", () => {
  const root = fixture()
  const native = loadArchiveNative()
  const source = join(root, "source")
  const target = join(root, "target")
  mkdirSync(source)
  writeFileSync(join(source, "body"), "original")
  expect(native.renameNoReplace(source, target)).toBe(0)
  expect(existsSync(source)).toBe(false)
  expect(readFileSync(join(target, "body"), "utf8")).toBe("original")
  mkdirSync(source)
  writeFileSync(join(source, "body"), "replacement")
  for (const kind of ["nonempty-directory", "empty-directory", "file", "symlink"]) {
    const destination = join(root, kind)
    if (kind.endsWith("directory")) {
      mkdirSync(destination)
      if (kind === "nonempty-directory") writeFileSync(join(destination, "body"), "untouched")
    } else if (kind === "file") writeFileSync(destination, "untouched")
    else symlinkSync(target, destination)
    expect(native.renameNoReplace(source, destination)).not.toBe(0)
    expect(readFileSync(join(source, "body"), "utf8")).toBe("replacement")
    if (kind === "file") expect(readFileSync(destination, "utf8")).toBe("untouched")
    if (kind === "nonempty-directory") expect(readFileSync(join(destination, "body"), "utf8")).toBe("untouched")
  }
})

test("host native flock excludes a second descriptor and explicitly unlocks", () => {
  const path = join(fixture(), "lock")
  const native = loadArchiveNative()
  const first = openSync(path, "a+")
  const second = openSync(path, "a+")
  try {
    expect(native.flock(first, LOCK_EX | LOCK_NB)).toBe(0)
    expect(native.flock(second, LOCK_EX | LOCK_NB)).not.toBe(0)
    expect(native.flock(first, LOCK_UN)).toBe(0)
    expect(native.flock(second, LOCK_EX | LOCK_NB)).toBe(0)
    expect(native.flock(second, LOCK_UN)).toBe(0)
  } finally { closeSync(first); closeSync(second) }
})
