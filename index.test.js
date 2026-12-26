import { expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import plugin from "./index.js"

const setup = async (options, metadata = { foreverModel: "a/b#low" }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forever-"))
  const tools = {}
  const hooks = {}
  const asked = []
  const messages = [{ id: "u1", type: "user", text: "the port is 5433", time: { created: 0 } }]
  await plugin.setup({
    options: { dir, ...options },
    session: {
      get: async ({ sessionID }) => ({ id: sessionID, metadata: sessionID === "plain" ? {} : { forever: sessionID, ...metadata } }),
      context: async () => messages,
      hook: async (name, run) => { hooks[name] = run },
    },
    tool: { transform: async (edit) => edit({ add: (tool) => { tools[tool.name] = tool } }) },
    experimental: { generate: { text: async (input) => { asked.push(input.model); return { text: "summary" } } } },
  })
  await hooks["experimental.model.resolve"]({ kind: "primary", sessionID: "s" })
  const search = async () => (await tools.memory_search.execute({ pattern: "5433" }, { sessionID: "s" })).content
  const visible = async (sessionID) => {
    const event = { sessionID, tools: { memory_zoom: {}, memory_search: {}, read: {} } }
    await hooks.context(event)
    return Object.keys(event.tools)
  }
  return { messages, search, visible, hooks, asked }
}

test("searches are limited per user message, parallel calls included", async () => {
  const { messages, search } = await setup({ search: 2 })
  const results = await Promise.all([search(), search(), search()])
  expect(results.filter((text) => text.startsWith("message 0"))).toHaveLength(2)
  expect(results.filter((text) => text.startsWith("Not searched"))).toHaveLength(1)
  messages.push({ id: "u2", type: "user", text: "again", time: { created: 1 } })
  expect(await search()).toStartWith("message 0")
})

test("search: false removes the tool and its mention; plain chats get neither tool", async () => {
  const off = await setup({ search: false })
  expect(await off.visible("s")).toEqual(["memory_zoom", "read"])
  const event = { sessionID: "s" }
  await off.hooks.compaction(event)
  expect(event.result.summary).not.toContain("memory_search")
  const on = await setup({ search: true })
  expect(await on.search()).toStartWith("message 0")
  expect(await on.visible("s")).toEqual(["memory_zoom", "memory_search", "read"])
  expect(await on.visible("plain")).toEqual(["read"])
})

test("only the chosen model writes summaries", async () => {
  const long = { id: "u2", type: "user", text: "x".repeat(2000), time: { created: 1 } }
  const chosen = await setup({})
  chosen.messages.push(long)
  await chosen.hooks.compaction({ sessionID: "s" })
  expect(chosen.asked.length).toBeGreaterThan(0)
  expect(chosen.asked[0]).toEqual({ providerID: "a", id: "b", variant: "low" })
  const none = await setup({ model: "a/b" }, {})
  none.messages.push(long)
  const event = { sessionID: "s" }
  await none.hooks.compaction(event)
  expect(none.asked).toEqual([])
  expect(event.result.summary).toContain("0+1|user: the port is 5433")
})
