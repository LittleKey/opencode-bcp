import { dlopen, FFIType } from "bun:ffi"

export const LOCK_EX = 2
export const LOCK_NB = 4
export const LOCK_UN = 8

export function nativeLibraryPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "/usr/lib/libSystem.B.dylib"
  if (platform === "linux") return "libc.so.6"
  throw new Error(`unsupported_native_platform: ${platform}`)
}

/** Both implementations atomically refuse an existing destination, including
 * an empty directory. Never replace this with an existence check plus rename. */
export function loadArchiveNative(platform: NodeJS.Platform = process.platform, open = dlopen) {
  const library = nativeLibraryPath(platform)
  const flock = { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } as const
  if (platform === "darwin") {
    const lib = open(library, {
      flock,
      renamex_np: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
    })
    return {
      flock: lib.symbols.flock,
      // Darwin stdio.h: RENAME_EXCL = 0x00000004.
      renameNoReplace: (from: string, to: string) => lib.symbols.renamex_np(Buffer.from(from + "\0"), Buffer.from(to + "\0"), 4),
    }
  }
  const lib = open(library, {
    flock,
    renameat2: { args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
  })
  return {
    flock: lib.symbols.flock,
    // Linux: AT_FDCWD = -100, RENAME_NOREPLACE = 1.
    renameNoReplace: (from: string, to: string) => lib.symbols.renameat2(-100, Buffer.from(from + "\0"), -100, Buffer.from(to + "\0"), 1),
  }
}
