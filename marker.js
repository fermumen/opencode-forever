// Session metadata marks a forever chat with its own id. Forks and subagents inherit
// metadata, so a copied marker names another session and they stay ordinary sessions.
export const marker = "forever"
/** The project folder a chat belongs to; missing on the global one. */
export const projectKey = "foreverProject"
/** The model that writes a chat's summaries, as provider/model#variant; missing to use the default. */
export const modelKey = "foreverModel"

export const isForever = (session) => session.metadata?.[marker] === session.id

export const modelRef = (text) => {
  const [, providerID, id, variant] = /^([^/]+)\/([^#]+)(?:#(.+))?$/.exec(text) ?? []
  if (!id) throw new Error(`the summary model must look like provider/model#variant, got "${text}"`)
  return { providerID, id, ...(variant ? { variant } : {}) }
}

/** The code block a compaction's memory is written in, so the TUI can draw it as a card. */
export const fence = "forever-memory"

/** The lines "id+n|text" of a memory view, oldest first. */
export const readView = (text) =>
  [...text.matchAll(/^(\d+)\+(\d+)\|(.*)$/gm)].map(([, id, n, text]) => ({ id: Number(id), n: Number(n), text }))

/** `width` cells from the first message to the last, taller where memory is more detailed. */
export const detail = (lines, width) => {
  const count = lines.at(-1).id + lines.at(-1).n
  return Array.from({ length: width }, (_, k) => {
    const id = Math.ceil(((k + 1) * count) / width) - 1
    const { n } = lines.find((line) => id < line.id + line.n)
    return n === 1 ? "█" : n <= 4 ? "▆" : n <= 32 ? "▄" : "▂"
  }).join("")
}

/** Reads the arguments of /forever: [global | here] [model [provider/model#variant | default]]. */
export const parse = (input = "") => {
  const words = input.trim().split(/\s+/).filter(Boolean)
  const scope = words[0] === "here" || words[0] === "global" ? words.shift() : undefined
  const pick = words[0] === "model"
  if (pick) words.shift()
  const model = pick ? words.shift() : undefined
  if (words.length > 0) throw new Error("use /forever [global | here] [model [provider/model#variant | default]]")
  return { scope, pick, model }
}
