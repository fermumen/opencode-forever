import * as path from "node:path"
import { StyledText, TextRenderable, bold, fg } from "@opentui/core"
import { Show } from "solid-js"
import { detail, fence, isForever, marker, modelKey, modelRef, parse, projectKey, readView } from "./marker.js"

const DEFAULT = "default"
const GLOBAL = ""

const price = (model) => {
  const cost = model.cost?.[0]
  return cost ? `$${cost.input}/$${cost.output}` : undefined
}

const said = (text) => text.replace(/^user: /, "you: ").replace(/^assistant: /, "agent: ")

/** Draws the memory a compaction wrote for the agent as a short card. */
const card = (context, lines) => {
  const { hue, text } = context.theme
  const accent = fg(hue.accent[200])
  const muted = fg(text.muted)
  const base = fg(text.base)
  const count = lines.at(-1).id + lines.at(-1).n
  const widest = Math.max(...lines.map((line) => line.n))
  const latest = lines.findLast((line) => line.n === 1 && line.text.startsWith("user: ")) ?? lines.at(-1)
  const chunks = [
    bold(accent("∞ ")), bold(base(`${count.toLocaleString("en")} messages remembered\n`)),
    accent(detail(lines, 40)),
    muted(widest === 1 ? "  a line for every message\n" : `  old: 1 line per ${widest} messages, new: 1 each\n`),
    muted("first   "), base(said(lines[0].text)), muted("\nlatest  "), base(said(latest.text)),
  ]
  return new TextRenderable(context.renderer, {
    content: new StyledText(chunks),
    width: "100%",
    height: 4,
    wrapMode: "none",
  })
}

/** A strip above the prompt that tells a forever chat from an ordinary one. */
const Strip = (props) => {
  const theme = props.context.theme
  const session = () => {
    const session = props.context.data.session.get(props.sessionID)
    return session && isForever(session) ? session : undefined
  }
  return (
    <Show when={session()}>
      {(session) => {
        const project = () => session().metadata[projectKey]
        return (
          <box flexDirection="row" justifyContent="space-between" gap={2} paddingLeft={1} paddingRight={1} backgroundColor={theme.background.raised.high}>
            <text fg={theme.hue.accent[200]} flexShrink={0}>
              <b>∞ forever</b> · {project() ? path.basename(project()) : "global"}
            </text>
            <text fg={theme.text.muted} wrapMode="none">memory: {session().metadata[modelKey] ?? "default model"}</text>
          </box>
        )
      }}
    </Show>
  )
}

export default {
  id: "forever.ui",
  setup(context) {
    const { client, ui } = context
    const location = () => ({ directory: (context.location ?? context.data.location.default()).directory })

    /** Every forever chat, by project folder; the global one is under "". */
    const list = async () => {
      const chats = new Map()
      let cursor
      do {
        const page = await client.session.list({ parentID: null, limit: 200, order: "desc", ...(cursor ? { cursor } : {}) })
        for (const session of page.data) {
          const project = session.metadata?.[projectKey] ?? GLOBAL
          if (isForever(session) && !session.time.archived && !chats.has(project)) chats.set(project, session)
        }
        cursor = page.data.length > 0 ? page.cursor.next : undefined
      } while (cursor)
      return chats
    }

    /** The forever chat on screen, if that is what is on screen. */
    const current = async () => {
      const route = ui.router.current()
      if (route.type !== "session") return
      const session = await client.session.get({ sessionID: route.sessionID })
      return isForever(session) ? session : undefined
    }

    const create = async (project, directory) => {
      const title = project === GLOBAL ? "∞ Forever" : `∞ ${path.basename(project)}`
      const session = await client.session.create({ title, location: { directory } })
      const metadata = { ...session.metadata, [marker]: session.id, ...(project === GLOBAL ? {} : { [projectKey]: project }) }
      await client.session.update({ sessionID: session.id, metadata })
      return { ...session, metadata }
    }

    /** The summary model given or picked: provider/model#variant, "default", or undefined when cancelled. */
    const choose = async (given, selected) => {
      if (given === DEFAULT) return DEFAULT
      const models = (await client.model.list({ location: location() })).data
      if (given) {
        const ref = modelRef(given)
        const model = models.find((model) => model.providerID === ref.providerID && model.id === ref.id)
        if (!model) throw new Error(`no model ${ref.providerID}/${ref.id} is available here`)
        if (ref.variant && !model.variants.some((variant) => variant.id === ref.variant)) {
          const known = model.variants.map((variant) => variant.id).join(", ")
          throw new Error(`${ref.providerID}/${ref.id} has no variant "${ref.variant}"${known ? `, only ${known}` : ""}`)
        }
        return given
      }
      const [base, effort] = selected?.split("#") ?? []
      const id = await ui.dialog.select({
        title: "Model that writes this chat's memory",
        placeholder: "Search models",
        current: base ?? DEFAULT,
        options: [
          { title: "Default", value: DEFAULT, description: "the plugin's model option, or the chat's own model" },
          ...models.filter((model) => model.status !== "deprecated").map((model) => ({
            title: model.name,
            value: `${model.providerID}/${model.id}`,
            description: model.providerID,
            footer: price(model),
          })),
        ],
      })
      if (!id || id === DEFAULT) return id
      const { variants } = models.find((model) => `${model.providerID}/${model.id}` === id)
      if (variants.length === 0) return id
      const variant = await ui.dialog.select({
        title: "Effort",
        current: id === base ? effort ?? DEFAULT : DEFAULT,
        options: [DEFAULT, ...variants.map((variant) => variant.id)].map((value) => ({ title: value, value })),
      })
      if (!variant) return
      return variant === DEFAULT ? id : `${id}#${variant}`
    }

    const setModel = async (session, model) => {
      const { [modelKey]: _, ...metadata } = session.metadata
      await client.session.update({
        sessionID: session.id,
        metadata: model === DEFAULT ? metadata : { ...metadata, [modelKey]: model },
      })
      ui.toast.show({ message: `Summary model for "${session.title ?? "Forever"}": ${model}`, variant: "success" })
    }

    const show = async (session) => {
      await context.data.session.sync(session.id)
      if (ui.tabs.enabled()) ui.tabs.focus(session.id)
      else ui.router.navigate({ type: "session", sessionID: session.id })
    }

    /** Lists the chats until one is opened or the dialog is closed. */
    const picker = async (here) => {
      let selected
      while (true) {
        const chats = await list()
        selected ??= (await current())?.metadata[projectKey] ?? GLOBAL
        const option = (project, title, category) => {
          const session = chats.get(project)
          return {
            title,
            value: project,
            category,
            description: session ? (project === GLOBAL ? "one chat for every folder" : ui.format.path(project)) : "new",
            footer: session?.metadata[modelKey] ?? "default model",
          }
        }
        let edit = false
        const project = await new Promise((resolve, reject) => {
          ui.dialog.select({
            title: "Forever chats",
            placeholder: "Search chats",
            current: selected,
            options: [
              option(GLOBAL, "Global", "Open"),
              option(here.canonical, `This project: ${path.basename(here.canonical)}`, "Open"),
              ...[...chats.keys()].filter((project) => project !== GLOBAL && project !== here.canonical)
                .map((project) => option(project, path.basename(project), "Other projects")),
            ],
            actions: [{
              bind: "ctrl+t",
              title: "summary model",
              onTrigger: (project) => {
                edit = true
                resolve(project)
              },
            }],
          }).then(resolve, reject)
        })
        if (project === undefined) return
        const session = chats.get(project)
        const make = () => create(project, project === here.canonical ? here.directory : location().directory)
        if (!edit) return show(session ?? (await make()))
        const model = await choose(undefined, session?.metadata[modelKey])
        if (model) await setModel(session ?? (await make()), model)
        selected = project
      }
    }

    const run = async (input) => {
      const { scope, pick, model: given } = parse(input)
      const here = (await client.location.get({ location: location() })).project
      if (!scope && !pick) return picker(here)
      const project = scope === "here" ? here.canonical : GLOBAL
      let session = (scope ? undefined : await current()) ?? (await list()).get(project)
      const model = pick ? await choose(given, session?.metadata[modelKey]) : undefined
      if (pick && !model) return
      session ??= await create(project, scope === "here" ? here.directory : location().directory)
      if (model) await setModel(session, model)
      await show(session)
    }

    context.markdown.registerCodeBlockRenderer(fence, (block, render) => {
      const lines = readView(block.text)
      return lines.length > 0 ? card(context, lines) : render.defaultRender()
    })

    ui.slot({ append: "session.composer.top", render: (input) => <Strip context={context} sessionID={input.sessionID} /> })

    // The keymap needs the UI providers, which only a slot runs inside.
    return ui.slot({
      append: "app",
      render: () => {
        const command = (id, title, description, input, slash) => ({
          id,
          title,
          description,
          group: "Session",
          palette: true,
          ...(slash ? { slash } : {}),
          run: (typed) => run(input ?? typed).catch((error) => {
            ui.toast.show({ message: `Forever chat: ${error?.message ?? String(error)}`, variant: "error" })
          }),
        })
        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            command("forever.open", "Forever chats", "Pick a chat that never ends, or its summary model", undefined, { name: "forever", arguments: true }),
            command("forever.global", "Open the global forever chat", "One chat for every folder", "global"),
            command("forever.here", "Open this project's forever chat", "A separate chat and memory for this project", "here"),
            command("forever.model", "Choose the forever chat's summary model", "For the open forever chat, or the global one", "model"),
          ],
        }))
        return null
      },
    })
  },
}
