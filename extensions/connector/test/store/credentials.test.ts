import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync, statSync } from "node:fs"
import {
  ENV_APP_ID,
  ENV_APP_SECRET,
  readCredentialsFile,
  resolveLarkCredentials,
  writeLarkCredentials,
} from "../../src/store/credentials.ts"
import { connectorPaths } from "../../src/store/paths.ts"
import type { RunProgram } from "../../src/store/secure.ts"
import { sandbox } from "../helpers/fixtures.ts"

let box: ReturnType<typeof sandbox>
afterEach(() => box?.cleanup())

const lark = { appId: "cli_a1b2c3d4e5f60718", appSecret: "s3cr3t-value-abcd", brand: "feishu" as const }

describe("credentials", () => {
  test("written privately; the env overrides the file", async () => {
    box = sandbox()
    const calls: string[][] = []
    const run: RunProgram = async (argv) => {
      calls.push(argv)
      return { exitCode: 0, output: "" }
    }
    const warning = await writeLarkCredentials(box.home, lark, {
      run,
      env: { USERNAME: "me", USERDOMAIN: "PC" },
    })
    expect(warning).toBeUndefined()
    expect(readCredentialsFile(box.home).lark).toEqual(lark)
    if (process.platform === "win32")
      expect(calls).toEqual([
        ["icacls", connectorPaths(box.home).credentials, "/inheritance:r", "/grant:r", "PC\\me:F"],
      ])
    else expect(statSync(connectorPaths(box.home).credentials).mode & 0o777).toBe(0o600)

    expect(resolveLarkCredentials(box.home, {})).toEqual({ ...lark, source: "file" })
    expect(
      resolveLarkCredentials(box.home, {
        [ENV_APP_ID]: "cli_ffffffffffffffff",
        [ENV_APP_SECRET]: "envsecret",
      }),
    ).toEqual({
      appId: "cli_ffffffffffffffff",
      appSecret: "envsecret",
      brand: "feishu",
      source: "env",
    })
    // only one of the two variables does not count
    expect(resolveLarkCredentials(box.home, { [ENV_APP_ID]: "cli_ffffffffffffffff" })?.source).toBe("file")
  })

  test("none at all", () => {
    box = sandbox()
    expect(resolveLarkCredentials(box.home, {})).toBeUndefined()
    expect(readCredentialsFile(box.home)).toEqual({ version: 1 })
  })

  test("icacls failure is reported, not thrown", async () => {
    box = sandbox()
    const warning = await writeLarkCredentials(box.home, lark, {
      platform: "win32",
      env: { USERNAME: "me" },
      run: async () => ({ exitCode: 5, output: "Access is denied." }),
    })
    expect(warning).toContain("Access is denied")
    expect(JSON.parse(readFileSync(connectorPaths(box.home).credentials, "utf8")).lark.appId).toBe(lark.appId)
  })
})
