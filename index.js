import * as os from "node:os"
import * as path from "node:path"
import { Memory } from "./memory.js"
import { fence, isForever, modelKey, modelRef } from "./marker.js"

const ZOOM = "memory_zoom"
const SEARCH = "memory_search"
const TOOLS = [ZOOM, SEARCH]
const DEFAULTS = {
  view: 96_000, // bytes of memory put in the context by a compaction
  compactAt: 150_000, // tokens of context past which an idle chat compacts; 0 leaves it to OpenCode
  wait: 120_000, // most ms a compaction waits for missing summaries
}

const header = (count) => `This chat never ends. Below is your memory of all ${count} messages so far, oldest first, one line each:

  id+n|text   the n messages from id on, summarized

Recent lines cover one message; older lines cover more. Nothing is lost: ${ZOOM}({ id, n }) opens line id+n into
the two lines it was made from, and ${ZOOM}({ id, n: 1 }) returns message id whole. When a detail matters and a
line only hints at it, zoom in before answering instead of guessing or saying you don't remember.
If no line points to it, ${SEARCH}({ pattern }) finds exact text in the original messages. Use it sparingly.`

const toolText = (state) => {
  const content = (state.content ?? []).map((item) => item.type === "text" ? item.text : `[${item.mime} ${item.name ?? "file"}]`)
  return [...content, ...(state.status === "error" ? [`error: ${state.error.message}`] : [])].join("\n")
}

/** A session message as memory keeps it; empty for ones that are not part of the conversation. */
const render = (message) => {
  switch (message.type) {
    case "user":
      return ["user: " + message.text, ...(message.files ?? []).map((file) => `[attached ${file.mime} ${file.name ?? "file"}]`)].join("\n")
    case "assistant": {
      const parts = message.content.flatMap((part) => {
        if (part.type === "text") return part.text.trim() ? [part.text] : []
        // Memory tools only repeat what is logged already; keeping them would make searches find past searches.
        if (part.type !== "tool" || TOOLS.includes(part.name)) return []
        const input = typeof part.state.input === "string" ? part.state.input : JSON.stringify(part.state.input)
        return [`[tool ${part.name}] ${input}\n[result] ${toolText(part.state)}`]
      })
      if (message.error) parts.push(`[failed: ${message.error.message}]`)
      return parts.length > 0 ? "assistant: " + parts.join("\n") : ""
    }
    case "shell":
      return `user ran: ${message.command}\n${message.output?.output ?? ""}`
    case "synthetic":
      // AGENTS.md files OpenCode loads by itself; they are re-read when needed.
      return Array.isArray(message.metadata?.instruction?.paths) ? "" : "notice: " + message.text
    case "location-switched":
      return `notice: moved to ${message.location.directory}`
    default:
      return ""
  }
}

const iso = (time) => new Date(typeof time === "object" && "epochMilliseconds" in time ? time.epochMilliseconds : time).toISOString()

export default {
  id: "forever",
  async setup(ctx) {
    const options = { ...DEFAULTS, ...ctx.options }
    const dir = options.dir ?? path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode-forever")
    const compactor = options.model ? modelRef(options.model) : undefined
    const memories = new Map()

    /** The memory of a forever session; undefined for any other. */
    const open = async (sessionID) => {
      const session = await ctx.session.get({ sessionID })
      if (!isForever(session)) return
      let memory = memories.get(sessionID)
      if (!memory) {
        memory = new Memory(path.join(dir, sessionID))
        memories.set(sessionID, memory)
      }
      const chosen = session.metadata[modelKey]
      const model = chosen ? modelRef(chosen) : compactor ?? session.model
      memory.summarize = async (prompt) =>
        (await ctx.experimental.generate.text({ prompt, ...(model ? { model } : {}) })).text
      return memory
    }

    /** Logs what the session said since the last call, up to a reply still being written. */
    const record = async (memory, sessionID) => {
      const messages = await ctx.session.context({ sessionID })
      const last = messages.at(-1)
      const done = last?.type === "assistant" && !last.time.completed ? messages.slice(0, -1) : messages
      memory.push(done.map((message) => ({ id: message.id, date: iso(message.time.created), text: render(message) })))
      return messages
    }

    const warn = (what) => (error) => console.warn(`opencode-forever: ${what}: ${String(error)}`)

    await ctx.tool.transform((editor) => {
      editor.add({
        name: ZOOM,
        description: "Open a line of this chat's long-term memory. A line \"id+n|text\" summarizes the n messages from id on. With n > 1, returns the two more detailed lines it was made from; with n = 1, message id in full with its date.",
        input: {
          type: "object",
          properties: {
            id: { type: "integer", minimum: 0, description: "The line's id" },
            n: { type: "integer", minimum: 1, description: "The line's n; 1 for the whole message" },
            at: { type: "integer", minimum: 0, description: "Character to start from, for a long message" },
          },
          required: ["id", "n"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const memory = await open(context.sessionID)
          return { content: memory ? memory.zoom(input.id, input.n, input.at) : "This session has no long-term memory." }
        },
      })
      editor.add({
        name: SEARCH,
        description: "Search the full original text of this chat, every message ever sent and tool output included, with a regular expression, like rg. A last resort: use it only for something said or done earlier that is not in your context and that no memory line points to, such as an exact error, name or path. Try memory_zoom first, make the pattern specific, and don't repeat searches with small variations. Not for searching files. Returns matching lines with message ids, newest first; memory_zoom with n: 1 opens one.",
        input: {
          type: "object",
          properties: {
            pattern: { type: "string", minLength: 1, description: "JavaScript regular expression, matched line by line; ignores case unless it has a capital" },
            before: { type: "integer", minimum: 0, description: "Only messages before this id, to continue an earlier search" },
          },
          required: ["pattern"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const memory = await open(context.sessionID)
          return { content: memory ? await memory.search(input.pattern, input.before, context.signal) : "This session has no long-term memory." }
        },
      })
    })

    // Runs before every model call, and before OpenCode decides to compact. Logging must be done by then: a summary
    // OpenCode prepared earlier in the background is swapped in without another "compaction" hook, and what was said
    // since it leaves the context. Summaries start as messages arrive, so a compaction rarely waits for them.
    await ctx.session.hook("experimental.model.resolve", async (event) => {
      if (event.kind !== "primary" && event.kind !== "compaction") return
      const memory = await open(event.sessionID)
      if (!memory) return
      await record(memory, event.sessionID)
      void memory.build().catch(warn("summaries delayed"))
    })

    await ctx.session.hook("context", async (event) => {
      if (await open(event.sessionID)) return
      for (const tool of TOOLS) delete event.tools[tool]
    })

    await ctx.session.hook("experimental.idle", async (event) => {
      const memory = await open(event.sessionID)
      if (!memory) return
      const messages = await record(memory, event.sessionID)
      void memory.build().catch(warn("summaries delayed"))
      const tokens = messages.findLast((message) => message.type === "assistant")?.tokens
      const used = tokens ? tokens.input + tokens.cache.read + tokens.cache.write + tokens.output : 0
      if (options.compactAt > 0 && used > options.compactAt) await ctx.session.compact({ sessionID: event.sessionID })
    })

    // The view replaces OpenCode's summary. It keeps the newest messages verbatim beside it, as always.
    await ctx.session.hook("compaction", async (event) => {
      const memory = await open(event.sessionID)
      if (!memory) return
      await record(memory, event.sessionID)
      let timer
      const late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), options.wait)
      })
      await Promise.race([memory.build(), late]).catch(warn("compacting with some summaries missing"))
      clearTimeout(timer)
      const view = memory.view(options.view)
      // With most summaries missing the view can't shrink; OpenCode's own summary is better than an oversized one.
      if (!view || Buffer.byteLength(view) > 2 * options.view) return
      event.result = { summary: `\`\`\`${fence}\n${header(memory.count)}\n\n${view}\n\`\`\`` }
    })
  },
}
