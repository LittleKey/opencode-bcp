import { readFileSync, readdirSync, readlinkSync } from "node:fs"
import { spawnSync } from "node:child_process"

/** Connection to the OpenCode server this plugin instance runs inside.
 * Derived only from the process's own listening sockets and environment;
 * never from tool arguments or plugin JSON.
 */
export type LoopbackConnection = {
  baseUrl: string
  headers: Record<string, string>
  serverPid: number
}

export type SelfConnectionReason = "no_listener" | "ambiguous_listener"

export class SelfConnectionError extends Error {
  constructor(public readonly reason: SelfConnectionReason) { super(reason) }
}

export type SelfConnectionDeps = {
  /** Read a /proc file (utf8). */
  readProcFile?: (path: string) => string
  /** List this process's open file descriptors with their link targets. */
  listFds?: () => Array<{ link: string }>
  env?: Record<string, string | undefined>
  pid?: number
  platform?: NodeJS.Platform
  runLsof?: (command: string, args: string[]) => { status: number | null; stdout: string }
}

const IPV4_LOOPBACK = "0100007F" // 127.0.0.1 in /proc/net/tcp byte order
const IPV6_LOOPBACK = "00000000000000000000000001000000" // ::1 in /proc/net/tcp6 byte order

type Listener = { address: string; port: number; inode: string }

function parseListeners(text: string): Listener[] {
  const out: Listener[] = []
  for (const line of text.split("\n").slice(1)) {
    const columns = line.trim().split(/\s+/)
    if (columns.length < 10) continue
    const [local, state, inode] = [columns[1], columns[3], columns[9]]
    if (state !== "0A") continue // TCP_LISTEN
    const separator = local.lastIndexOf(":")
    if (separator < 0) continue
    const address = local.slice(0, separator)
    const port = Number.parseInt(local.slice(separator + 1), 16)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue
    if (!/^\d+$/.test(inode)) continue
    out.push({ address, port, inode })
  }
  return out
}

function darwinCandidates(pid: number, run: NonNullable<SelfConnectionDeps["runLsof"]>): Set<string> {
  const candidates = new Set<string>()
  try {
    // -a intersects PID and network selections; field records are NUL-delimited.
    // Selecting field T enables all TCP info; -Ts must follow -F to retain
    // only TST=LISTEN rather than additional TQR/TQS/etc. fields.
    const result = run("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-F0pfPnT", "-Ts"])
    if (result.status !== 0) return candidates
    let owner = ""
    let file: Map<string, string> | undefined
    let valid = true
    const flush = () => {
      if (!file || !valid || owner !== String(pid) || !/^\d+$/.test(file.get("f") ?? "") ||
        file.get("P") !== "TCP" || file.get("T") !== "ST=LISTEN") return
      const match = /^(127\.0\.0\.1|\[::1\]):([0-9]+)$/.exec(file.get("n") ?? "")
      if (!match) return
      const port = Number(match[2])
      if (Number.isInteger(port) && port > 0 && port <= 65535) candidates.add(`http://${match[1]}:${port}`)
    }
    for (const field of result.stdout.split(/[\0\n]/)) {
      if (!field) continue
      const key = field[0]!
      const value = field.slice(1)
      if (key === "p") { flush(); file = undefined; owner = value }
      else if (key === "f") { flush(); file = new Map([[key, value]]); valid = true }
      else if (file && ["P", "n", "T"].includes(key)) {
        if (file.has(key)) valid = false
        file.set(key, value)
      }
    }
    flush()
  } catch { /* unavailable probe: fail closed */ }
  return candidates
}

/** Derive the loopback connection for THIS server process.
 * Exactly one loopback LISTEN socket owned by the process is accepted;
 * zero or several distinct candidates are refused, never guessed.
 * The password is never returned or logged outside the Authorization header.
 */
export function deriveLoopbackConnection(deps: SelfConnectionDeps = {}): LoopbackConnection {
  const readProcFile = deps.readProcFile ?? ((path: string) => readFileSync(path, "utf8"))
  const listFds = deps.listFds ?? (() => {
    const links: Array<{ link: string }> = []
    for (const fd of readdirSync("/proc/self/fd")) {
      try { links.push({ link: readlinkSync(`/proc/self/fd/${fd}`) }) } catch { /* closed */ }
    }
    return links
  })
  const env = deps.env ?? process.env
  const pid = deps.pid ?? process.pid
  const platform = deps.platform ?? process.platform
  let candidates: Set<string>
  if (platform === "darwin") {
    candidates = darwinCandidates(pid, deps.runLsof ?? ((command, args) => spawnSync(command, args, {
      encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024,
    })))
  } else if (platform === "linux") {
    const socketInodes = new Set<string>()
    for (const { link } of listFds()) {
      const match = /^socket:\[(\d+)\]$/.exec(link)
      if (match) socketInodes.add(match[1]!)
    }
    candidates = new Set<string>()
    for (const { ipv6, text } of [
      { ipv6: false, text: readProcFile("/proc/self/net/tcp") },
      { ipv6: true, text: readProcFile("/proc/self/net/tcp6") },
    ]) {
      for (const listener of parseListeners(text)) {
        if (listener.address !== (ipv6 ? IPV6_LOOPBACK : IPV4_LOOPBACK)) continue
        if (!socketInodes.has(listener.inode)) continue
        candidates.add(ipv6 ? `http://[::1]:${listener.port}` : `http://127.0.0.1:${listener.port}`)
      }
    }
  } else {
    candidates = new Set<string>()
  }
  if (candidates.size === 0) throw new SelfConnectionError("no_listener")
  if (candidates.size > 1) throw new SelfConnectionError("ambiguous_listener")
  const headers: Record<string, string> = {}
  // Fixed username "opencode": the host's built-in Basic-auth name. A host
  // using a custom username cannot be self-derived and stays fail-closed.
  const password = env.OPENCODE_PASSWORD || env.OPENCODE_SERVER_PASSWORD
  if (password) headers.Authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  return { baseUrl: [...candidates][0]!, headers, serverPid: pid }
}
