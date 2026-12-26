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
  search: 3, // most memory_search calls per user message; false removes the tool
}

const header = (count, searches) => `This chat never ends. Below is your memory of all ${count} messages so far, oldest first, one line each:

  id+n|text   the n messages from id on, summarized

Recent lines cover one message; older lines cover more. Nothing is lost: ${ZOOM}({ id, n }) opens line id+n into
the two lines it was made from, and ${ZOOM}({ id, n: 1 }) returns message id whole. When a detail matters and a
line only hints at it, zoom in before answering instead of guessing or saying you don't remember.${searches > 0 ? `
Only when zooming failed, or no line gives you a place to zoom, ${SEARCH}({ pattern }) finds a keyword in the original
messages: an exact name, number, path or error. It is limited to ${searches} per user message.` : ""}`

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
    if (options.search === true) options.search = DEFAULTS.search
    const dir = options.dir ?? path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode-forever")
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
      // Never falls back to the chat's own model: summaries are many calls, so the user picks what they cost.
      const chosen = session.metadata[modelKey]
      memory.summarize = async (prompt) => {
        if (!chosen) throw new Error("no summary model chosen, pick one with /forever")
        return (await ctx.experimental.generate.text({ prompt, model: modelRef(chosen) })).text
      }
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

    /** Counts a search against the current user message; false once its limit is reached. */
    const searched = new Map()
    const maySearch = async (sessionID) => {
      const turn = (await ctx.session.context({ sessionID })).findLast((message) => message.type === "user")?.id
      let spent = searched.get(sessionID)
      if (spent?.turn !== turn) searched.set(sessionID, spent = { turn, count: 0 })
      return ++spent.count <= options.search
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
        description: `Find a keyword in the original messages of this chat, tool output included. Use it only after ${ZOOM} failed to find what you need, or when no memory line gives you a place to zoom. Never use it first, for anything already in your context, to get an overview, or to search files. Search for keywords only: one distinctive name, number, path or error code, not a question, a sentence or a common word. Limited to ${options.search} calls per user message. Returns matching lines with message ids, newest first; ${ZOOM} with n: 1 opens one.`,
        input: {
          type: "object",
          properties: {
            pattern: { type: "string", minLength: 1, description: "The keyword, or alternatives as a|b. A JavaScript regular expression matched line by line; ignores case unless it has a capital" },
            before: { type: "integer", minimum: 0, description: "Only messages before this id, to continue an earlier search" },
          },
          required: ["pattern"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const memory = await open(context.sessionID)
          if (!memory) return { content: "This session has no long-term memory." }
          if (!(await maySearch(context.sessionID))) {
            return { content: `Not searched: the limit of ${options.search} searches for this user message is used up. Use ${ZOOM}, or say what you could not find.` }
          }
          return { content: await memory.search(input.pattern, input.before, context.signal) }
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
      const hidden = !(await open(event.sessionID)) ? TOOLS : options.search > 0 ? [] : [SEARCH]
      for (const tool of hidden) delete event.tools[tool]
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
      event.result = { summary: `\`\`\`${fence}\n${header(memory.count, options.search)}\n\n${view}\n\`\`\`` }
    })
  },
}
