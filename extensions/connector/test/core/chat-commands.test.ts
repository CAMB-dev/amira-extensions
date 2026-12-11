import { describe, expect, test } from "bun:test"
import { parseChatCommand } from "../../src/core/chat-commands.ts"

describe("chat commands", () => {
  test("words alone are commands", () => {
    expect(parseChatCommand("stop")).toEqual({ name: "stop" })
    expect(parseChatCommand(" /NEW ")).toEqual({ name: "new" })
    expect(parseChatCommand("status")).toEqual({ name: "status" })
    expect(parseChatCommand("help")).toEqual({ name: "help" })
  })
  test("a command word inside a sentence is not a command", () => {
    expect(parseChatCommand("please stop the build")).toBeUndefined()
    expect(parseChatCommand("new feature idea")).toBeUndefined()
  })
  test("answers carry an 8-character id", () => {
    expect(parseChatCommand("yes a7k2m3qd")).toEqual({ name: "answer", verb: "yes", id: "a7k2m3qd" })
    expect(parseChatCommand("Always A7K2M3QD")).toEqual({ name: "answer", verb: "always", id: "a7k2m3qd" })
    expect(parseChatCommand("n a7k2m3qd")).toEqual({ name: "answer", verb: "no", id: "a7k2m3qd" })
    expect(parseChatCommand("yes")).toBeUndefined()
    expect(parseChatCommand("yes a7k2")).toBeUndefined()
  })
  test("there is no mode or model command", () => {
    for (const t of ["mode yolo", "/yolo", "model gpt", "cd /etc", "/permission-mode auto"])
      expect(parseChatCommand(t)).toBeUndefined()
  })
})
