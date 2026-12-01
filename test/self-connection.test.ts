import { describe, expect, test } from "bun:test"
import {
  deriveLoopbackConnection, SelfConnectionError,
} from "../src/adapters/v2/self-connection"

const tcpHeader = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"

const tcpRow = (address: string, port: number, inode: number, state = "0A") =>
  `  0: ${address}:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000  ${state} 00000000:000000 00:00000000 00000000     0        0 ${inode} ffff880000000000 100 0 0 10 0`

describe("deriveLoopbackConnection", () => {
  const deps = (tcp: string, tcp6 = "", links: string[] = [], env: Record<string, string | undefined> = {}) => ({
    readProcFile: (path: string) => path.endsWith("tcp6") ? tcp6 : tcp,
    listFds: () => links.map(link => ({ link })),
    env,
    pid: 4242,
    platform: "linux" as const,
  })

  test("derives the single own loopback listener with password precedence", () => {
    const connection = deriveLoopbackConnection(deps(
      tcpHeader + tcpRow("0100007F", 40019, 9001),
      "",
      [`socket:[9001]`, `socket:[9002]`, "/dev/null"],
      { OPENCODE_PASSWORD: "pw-a", OPENCODE_SERVER_PASSWORD: "pw-b" },
    ))
    expect(connection.baseUrl).toBe("http://127.0.0.1:40019")
    expect(connection.serverPid).toBe(4242)
    expect(connection.headers.Authorization).toBe(`Basic ${Buffer.from("opencode:pw-a").toString("base64")}`)
  })

  test("falls back to OPENCODE_SERVER_PASSWORD then no header", () => {
    const onlyServer = deriveLoopbackConnection(deps(
      tcpHeader + tcpRow("0100007F", 1, 1), "", ["socket:[1]"], { OPENCODE_SERVER_PASSWORD: "pw-b" },
    ))
    expect(onlyServer.headers.Authorization).toBe(`Basic ${Buffer.from("opencode:pw-b").toString("base64")}`)
    // An EMPTY OPENCODE_PASSWORD is not a credential: it falls through too.
    const emptyPrimary = deriveLoopbackConnection(deps(
      tcpHeader + tcpRow("0100007F", 1, 1), "", ["socket:[1]"],
      { OPENCODE_PASSWORD: "", OPENCODE_SERVER_PASSWORD: "pw-b" },
    ))
    expect(emptyPrimary.headers.Authorization).toBe(`Basic ${Buffer.from("opencode:pw-b").toString("base64")}`)
    const none = deriveLoopbackConnection(deps(
      tcpHeader + tcpRow("0100007F", 1, 1), "", ["socket:[1]"], {},
    ))
    expect(none.headers).toEqual({})
  })

  test("supports the ipv6 loopback form", () => {
    const connection = deriveLoopbackConnection(deps(
      tcpHeader,
      tcpHeader + tcpRow("00000000000000000000000001000000", 33107, 77),
      ["socket:[77]"],
    ))
    expect(connection.baseUrl).toBe("http://[::1]:33107")
  })

  test("ignores non-loopback listeners and sockets owned by other processes", () => {
    const tcp = tcpHeader + [
      tcpRow("0100007F", 40019, 9001),            // loopback but not ours
      tcpRow("0100007F", 40020, 9002),            // ours
      tcpRow("00000000", 40021, 9003),            // 0.0.0.0, not loopback
      tcpRow("0100007F", 40022, 9004, "01"),      // ESTABLISHED, not LISTEN
    ].join("\n")
    const connection = deriveLoopbackConnection(deps(tcp, "", ["socket:[9002]"], {}))
    expect(connection.baseUrl).toBe("http://127.0.0.1:40020")
  })

  test("refuses zero listeners", () => {
    expect(() => deriveLoopbackConnection(deps(tcpHeader))).toThrow(SelfConnectionError)
    try { deriveLoopbackConnection(deps(tcpHeader)) } catch (error) {
      expect((error as SelfConnectionError).reason).toBe("no_listener")
    }
  })

  test("refuses several distinct own listeners", () => {
    const tcp = tcpHeader + tcpRow("0100007F", 1, 11) + "\n" + tcpRow("0100007F", 2, 22)
    expect(() => deriveLoopbackConnection(deps(tcp, "", ["socket:[11]", "socket:[22]"])))
      .toThrow(SelfConnectionError)
    try { deriveLoopbackConnection(deps(tcp, "", ["socket:[11]", "socket:[22]"])) } catch (error) {
      expect((error as SelfConnectionError).reason).toBe("ambiguous_listener")
    }
  })

  test("refuses dual-stack v4+v6 listeners even on the same port", () => {
    // Two distinct sockets (one per family) on one port are still two
    // candidates; a single kernel dual-stack listener appears in tcp6 only.
    const tcp = tcpHeader + tcpRow("0100007F", 33107, 11)
    const tcp6 = tcpHeader + tcpRow("00000000000000000000000001000000", 33107, 22)
    expect(() => deriveLoopbackConnection(deps(tcp, tcp6, ["socket:[11]", "socket:[22]"])))
      .toThrow(SelfConnectionError)
    try { deriveLoopbackConnection(deps(tcp, tcp6, ["socket:[11]", "socket:[22]"])) } catch (error) {
      expect((error as SelfConnectionError).reason).toBe("ambiguous_listener")
    }
  })
})

describe("Darwin own-process listener probe", () => {
  const file = (address = "127.0.0.1:40019", protocol = "TCP", state = "LISTEN", fd = "12") =>
    `f${fd}\0P${protocol}\0n${address}\0TST=${state}\0\n`
  const derive = (stdout: string, status: number | null = 0) => deriveLoopbackConnection({
    platform: "darwin", pid: 4242, env: {},
    readProcFile: () => { throw new Error("Darwin must not read proc") },
    listFds: () => { throw new Error("Darwin must not enumerate proc") },
    runLsof: (command, args) => {
      expect(command).toBe("/usr/sbin/lsof")
      expect(args).toEqual(["-nP", "-a", "-p", "4242", "-iTCP", "-sTCP:LISTEN", "-F0pfPnT", "-Ts"])
      return { status, stdout }
    },
  })

  test("accepts exact own IPv4/IPv6 listeners and deduplicates descriptors", () => {
    expect(derive(`p4242\0\n${file()}${file(undefined, undefined, undefined, "13")}`))
      .toEqual({ baseUrl: "http://127.0.0.1:40019", headers: {}, serverPid: 4242 })
    expect(derive(`p4242\0\n${file("[::1]:40019")}`).baseUrl).toBe("http://[::1]:40019")
  })

  test("state-only TCP selection follows field selection that enables all TCP info", () => {
    // Apple lsof main.c:545-548 ORs a selected field's options, and
    // store.c:235 maps T to TCPTPI_ALL. main.c:892-908 resets options
    // when processing -Ts, then enables TCPTPI_STATE alone.
    const probe = (_command: string, args: string[]) => {
      let tcpInfo: "none" | "all" | "state" = "none"
      for (const arg of args) {
        if (arg.startsWith("-F") && arg.slice(2).includes("T")) tcpInfo = "all"
        if (arg === "-Ts") tcpInfo = "state"
      }
      const extra = tcpInfo === "all" ? "TQR=0\0TQS=0\0" : ""
      const state = tcpInfo === "none" ? "" : "TST=LISTEN\0"
      return { status: 0, stdout: `p4242\0\nf12\0PTCP\0n127.0.0.1:40019\0${state}${extra}\n` }
    }
    expect(() => deriveLoopbackConnection({
      platform: "darwin", pid: 4242, env: {},
      runLsof: (command, args) => probe(command, [...args.filter(arg => arg !== "-Ts"), "-Ts", "-F0pfPnT"]),
    })).toThrow("no_listener")
    expect(deriveLoopbackConnection({ platform: "darwin", pid: 4242, env: {}, runLsof: probe }).baseUrl)
      .toBe("http://127.0.0.1:40019")
  })

  test("rejects other PID, missing provenance, wildcard, remote, malformed, non-TCP and non-LISTEN records", () => {
    for (const output of [
      `p123\0\n${file()}`, file(), `p4242x\0\n${file()}`,
      ...["*:40019", "0.0.0.0:40019", "[::]:40019", "127.0.0.2:40019", "10.0.0.1:40019", "localhost:40019", "[::ffff:127.0.0.1]:40019", "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:12x", "127.0.0.1:40019->127.0.0.1:12"].map(address => `p4242\0\n${file(address)}`),
      `p4242\0\n${file(undefined, "UDP")}`, `p4242\0\n${file(undefined, undefined, "ESTABLISHED")}`,
      `p4242\0\nf12\0PTCP\0n127.0.0.1:40019\0\n`,
      `p4242\0\n${file(undefined, undefined, undefined, "cwd")}`,
    ]) expect(() => derive(output)).toThrow("no_listener")
  })

  test("does not inherit fields across files or process records", () => {
    expect(() => derive("p4242\0\nf12\0PTCP\0n127.0.0.1:40019\0\nf13\0TST=LISTEN\0\n")).toThrow("no_listener")
    expect(() => derive(`p4242\0\nf12\0PTCP\0p123\0\n${file()}`)).toThrow("no_listener")
    expect(derive(`p123\0\n${file("127.0.0.1:1")}p4242\0\n${file()}`).baseUrl).toBe("http://127.0.0.1:40019")
  })

  test("refuses distinct ports and dual-stack ambiguity", () => {
    for (const address of ["127.0.0.1:40020", "[::1]:40019"]) {
      expect(() => derive(`p4242\0\n${file()}${file(address)}`)).toThrow("ambiguous_listener")
    }
  })

  test("command failure, timeout and missing executable fail closed even with partial output", () => {
    for (const status of [1, null]) expect(() => derive(`p4242\0\n${file()}`, status)).toThrow("no_listener")
    expect(() => deriveLoopbackConnection({ platform: "darwin", runLsof: () => { throw new Error("ENOENT") } })).toThrow("no_listener")
  })

  test("Darwin authentication retains password precedence", () => {
    const connection = deriveLoopbackConnection({
      platform: "darwin", pid: 4242,
      env: { OPENCODE_PASSWORD: "primary", OPENCODE_SERVER_PASSWORD: "fallback" },
      runLsof: () => ({ status: 0, stdout: `p4242\0\n${file()}` }),
    })
    expect(connection.headers.Authorization).toBe(`Basic ${Buffer.from("opencode:primary").toString("base64")}`)
  })
})
