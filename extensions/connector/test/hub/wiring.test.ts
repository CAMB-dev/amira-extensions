/**
 * The hub with the real wiring (wiring.ts): A's createConnector, stores and RpcPool with a fake
 * `amira --rpc` child, and A's fake chat adapter in place of Feishu. Skipped until A's code is in
 * this tree (it lives on another builder's branch until the merge).
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { hubCall } from "../../src/hub/client.ts"
import { Hub } from "../../src/hub/daemon.ts"
import type { HubStatus } from "../../src/hub/protocol.ts"
import type { ClaimResult, HubThreadInfo } from "../../src/hub/results.ts"
import { readConfig } from "../../src/hub/store.ts"
import { defaultHubFactories } from "../../src/hub/wiring.ts"
import { type CaughtError, configure, fail, hubOptions, sandbox } from "./helpers.ts"

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1"))
const need = [
  "../../src/core/connector.ts",
  "../../src/adapters/fake/index.ts",
  "../helpers/fake-amira.ts",
  "../helpers/host-process.ts",
]
const available = need.every((p) => existsSync(path.join(here, p)))
// biome-ignore lint/suspicious/noExplicitAny: modules from another builder, loaded only when present.
const load = (p: string): Promise<any> => import(new URL(p, import.meta.url).href)

setDefaultTimeout(60_000)
let cleanup: (() => Promise<void>) | undefined
afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
})

test.skipIf(!available)(
  "real wiring: a DM is answered by a fake amira child; threads, status and claims go through IPC",
  async () => {
    const [{ createFakeAdapter }, fakeAmira, { installTestHostProcess }] = await Promise.all([
      load("../../src/adapters/fake/index.ts"),
      load("../helpers/fake-amira.ts"),
      load("../helpers/host-process.ts"),
    ])
    installTestHostProcess()
    await fakeAmira.warmUp()
    const h = sandbox()
    configure(h.home, h.cwd, (c) => {
      c.owner = "fake:owner"
      c.allowFrom = ["fake:owner"]
    })
    const fake = createFakeAdapter()
    const factories = defaultHubFactories({
      amiraArgv: fakeAmira.FAKE_AMIRA_ARGV,
      pool: {
        env: { FAKE_AMIRA_LOG: path.join(h.root, "amira.log") },
        reapIntervalMs: 0,
        startupTimeoutMs: 60_000,
      },
    })
    const hub = new Hub({ ...hubOptions(h.home).options, ...factories, createAdapter: () => fake })
    await hub.start()
    cleanup = async () => {
      await hub.stop()
      h.cleanup()
    }
    const owner = { platform: "fake", userId: "owner", name: "Owner" }
    const dm = fake.dm(owner, "hello there")
    await fake.inject(dm)
    await fakeAmira.eventually(
      () => fake.ops.some((o: { op: string }) => o.op === "stream.finish"),
      "reply",
      20_000,
    )

    const { threads } = await hubCall<{ threads: HubThreadInfo[] }>(h.home, { op: "threads.list" })
    expect(threads.map((t) => t.thread)).toContain(dm.thread)
    const status = await hubCall<HubStatus>(h.home, { op: "status" })
    expect(status.sessions.active).toBeGreaterThanOrEqual(1)
    const tail = await hubCall<{ entries: { kind: string }[] }>(h.home, {
      op: "thread.tail",
      thread: dm.thread,
    })
    expect(tail.entries.length).toBeGreaterThan(0)
    await hubCall(h.home, { op: "thread.release", thread: dm.thread })
    expect(
      (
        await hubCall(h.home, { op: "thread.stop", thread: "fake:ws:nope:dm" }).then(
          fail,
          (e: CaughtError) => e,
        )
      ).code,
    ).toBe("not_found")

    // The core gate owns claims: the code it hands out makes a DM sender the owner.
    const { code } = await hubCall<ClaimResult>(h.home, { op: "claim.create" })
    await fake.inject(fake.dm({ platform: "fake", userId: "alice", name: "Alice" }, code))
    await fakeAmira.eventually(() => readConfig(h.home)?.owner === "fake:alice", "claimed", 5000)
  },
)
