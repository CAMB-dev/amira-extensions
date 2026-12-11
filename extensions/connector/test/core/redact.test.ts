import { describe, expect, test } from "bun:test"
import { maskId, maskSecret, redact, stripInvisible } from "../../src/core/redact.ts"

describe("redact", () => {
  const cases: [string, string, string][] = [
    ["openai key", "key sk-proj-abcdefghijklmnopqrstuv end", "sk-proj"],
    ["anthropic key", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz", "api03"],
    ["slack token", "xoxb-1234567890-abcdefghij", "xoxb-1234567890"],
    ["github token", "ghp_abcdefghijklmnopqrstuvwxyz0123", "ghp_abc"],
    ["aws key", "AKIAABCDEFGHIJKLMNOP", "AKIAABCD"],
    ["bearer", "Authorization: Bearer abc.def.ghi-jkl", "abc.def"],
    ["private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", "MIIE"],
    ["env secret", "APP_SECRET=hunter2hunter2", "hunter2"],
    ["json token", '{"access_token": "abcd1234efgh"}', "abcd1234"],
    ["password", "DB_PASSWORD: s3cr3tpass", "s3cr3t"],
  ]
  for (const [name, input, leaked] of cases) {
    test(name, () => {
      const out = redact(input)
      expect(out).not.toContain(leaked)
      expect(out).toContain("[redacted]")
    })
  }

  test("exact secrets are masked; short ones are ignored", () => {
    expect(redact("the secret is AbCdEf123456 ok", ["AbCdEf123456"])).toBe("the secret is [redacted] ok")
    expect(redact("a b c", ["a"])).toBe("a b c")
  })

  test("keeps ordinary text", () => {
    const text = "Run bun test in packages/core; the key insight is caching. tokens: 1234"
    expect(redact(text)).toBe(text)
  })

  test("strips bidi controls and zero-width characters", () => {
    expect(stripInvisible("a‮b​c⁦d﻿")).toBe("abcd")
    expect(redact("rm‮ -rf")).toBe("rm -rf")
  })

  test("masks ids and secrets for display", () => {
    expect(maskId("cli_a1b2c3d4e5f60718")).toBe("cli_a1b2…")
    expect(maskSecret("supersecretvalueabcd")).toBe("****abcd")
    expect(maskSecret(undefined)).toBe("")
  })
})
