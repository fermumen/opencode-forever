import { afterEach, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { detail, modelRef, parse, readView } from "./marker.js"
import { Memory, NODE } from "./memory.js"

const dirs = []
const memory = (summarize = async () => "S".repeat(200)) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forever-"))
  dirs.push(dir)
  return new Memory(dir, summarize)
}
const say = (n, size = 900) => Array.from({ length: n }, (_, k) => ({ id: `msg_${k}`, date: "2026-01-01", text: `user: ${k} ` + "x".repeat(size) }))
const spans = (view) => view.split("\n").map((line) => /^(\d+)\+(\d+)\|/.exec(line).slice(1).map(Number))

afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true })))

test("a view covers every message once, with detail fading with age", async () => {
  const m = memory()
  m.push(say(1000))
  await m.build()
  const view = m.view(20_000)
  expect(Buffer.byteLength(view)).toBeLessThanOrEqual(20_000)
  let next = 0
  for (const [id, n] of spans(view)) {
    expect(id).toBe(next)
    next += n
  }
  expect(next).toBe(1000)
  expect(spans(view)[0][1]).toBeGreaterThan(8)
  expect(spans(view).at(-1)[1]).toBe(1)
})

test("zoom walks from a root to the original message", async () => {
  const m = memory()
  m.push(say(8))
  await m.build()
  expect(spans(m.zoom(0, 8))).toEqual([[0, 4], [4, 4]])
  expect(m.zoom(5, 1)).toContain("user: 5 xxx")
  expect(m.zoom(3, 2)).toStartWith("No line")
  expect(m.zoom(8, 1)).toStartWith("No line")
})

test("messages are logged once and survive a reload and a torn line", async () => {
  const m = memory()
  m.push(say(3))
  m.push(say(4))
  await m.build()
  fs.appendFileSync(m.main, '{"i":4,"id":"torn')
  const again = new Memory(m.dir, m.summarize)
  expect(again.count).toBe(4)
  again.push(say(6))
  expect(again.count).toBe(6)
  expect(again.message(4).text).toStartWith("user: 4")
  m.refresh()
  expect(m.count).toBe(6)
  expect(new Memory(m.dir).count).toBe(6)
})

test("a failed summarizer keeps what was built, and the view still covers everything", async () => {
  let calls = 0
  const m = memory(async () => {
    if (++calls > 5) throw new Error("down")
    return "ok"
  })
  m.push(say(20))
  await expect(m.build()).rejects.toThrow("down")
  expect(spans(m.view(1000)).reduce((sum, [, n]) => sum + n, 0)).toBe(20)
  m.summarize = async () => "ok"
  await m.build()
  expect(m.todo()).toEqual([])
})

test("lines too long are asked again, then cut", async () => {
  const m = memory(async () => "é".repeat(1000))
  m.push(say(1))
  await m.build()
  expect(Buffer.byteLength(m.node(0, 0))).toBeLessThanOrEqual(NODE)
})

test("search finds original text newest first, pages, and follows smart case", async () => {
  const m = memory()
  m.push([...say(50), { id: "msg_err", date: "2026-01-02", text: `assistant: ok\n${"y".repeat(500)} Error E1234 here` }])
  expect(await m.search("e1234")).toMatch(/^message 50, 2026-01-02\n  \.\.\.y+ Error E1234 here$/)
  expect(await m.search("ERROR")).toBe("No matches.")
  expect(await m.search("(")).toStartWith("Invalid pattern")
  const page = await m.search("user: \\d+")
  expect(page).toStartWith("message 49,")
  expect(page).toEndWith("[more matches: search with before: 30]")
  expect(await m.search("user: \\d+", 30)).toStartWith("message 29,")
})

test("a view is read back, and its detail grows towards the newest messages", async () => {
  const m = memory()
  m.push([...say(999), { id: "msg_fence", date: "2026-01-01", text: "user: a\r```\nb" }])
  await m.build()
  const view = m.view(20_000)
  const lines = readView(`Header id+n|text\n${view}`)
  expect(lines.map(({ id, n }) => [id, n])).toEqual(spans(view))
  expect(lines.at(-1).text).toBe("user: a ``` b")
  expect(detail(lines, 40)).toMatch(/^▂*▄+▆*█+$/)
  expect(detail(lines, 40)).toHaveLength(40)
  expect(detail([{ id: 0, n: 1 }], 5)).toBe("█████")
})

test("/forever arguments", () => {
  expect(parse()).toEqual({ scope: undefined, pick: false, model: undefined })
  expect(parse(" here ")).toEqual({ scope: "here", pick: false, model: undefined })
  expect(parse("global")).toEqual({ scope: "global", pick: false, model: undefined })
  expect(parse("model")).toEqual({ scope: undefined, pick: true, model: undefined })
  expect(parse("here model a/b/c#low")).toEqual({ scope: "here", pick: true, model: "a/b/c#low" })
  expect(() => parse("heer")).toThrow("use /forever")
  expect(() => parse("model a/b c")).toThrow("use /forever")
  expect(modelRef("a/b/c#low")).toEqual({ providerID: "a", id: "b/c", variant: "low" })
  expect(() => modelRef("nope")).toThrow("provider/model")
})
