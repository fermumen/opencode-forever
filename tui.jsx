import * as path from "node:path"
import { StyledText, TextRenderable, bold, fg } from "@opentui/core"
import { Show } from "solid-js"
import { detail, fence, isForever, marker, modelKey, projectKey, readView } from "./marker.js"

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
            <text fg={theme.text.muted} wrapMode="none">memory: {session().metadata[modelKey] ?? "no model, choose one in /forever"}</text>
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

    const create = async (project, directory, model) => {
      const title = project === GLOBAL ? "∞ Forever" : `∞ ${path.basename(project)}`
      const session = await client.session.create({ title, location: { directory } })
      const metadata = {
        ...session.metadata,
        [marker]: session.id,
        [modelKey]: model,
        ...(project === GLOBAL ? {} : { [projectKey]: project }),
      }
      await client.session.update({ sessionID: session.id, metadata })
      return { ...session, metadata }
    }

    /** Asks for the summary model of a chat: provider/model#variant, or undefined when cancelled. */
    const choose = async (name, selected) => {
      const models = (await client.model.list({ location: location() })).data.filter((model) => model.status !== "deprecated")
      if (models.length === 0) throw new Error("no models are available; connect a provider first")
      const [base, effort = ""] = selected?.split("#") ?? []
      const id = await ui.dialog.select({
        title: `Summary model: ${name}`,
        placeholder: "Search models; a cheap one is enough",
        current: base,
        options: models.map((model) => ({
          title: model.name,
          value: `${model.providerID}/${model.id}`,
          description: model.providerID,
          footer: price(model),
        })),
      })
      if (id === undefined) return
      const { variants } = models.find((model) => `${model.providerID}/${model.id}` === id)
      if (variants.length === 0) return id
      const variant = await ui.dialog.select({
        title: "Effort",
        current: id === base ? effort : "",
        options: [{ title: "model's default", value: "" }, ...variants.map(({ id }) => ({ title: id, value: id }))],
      })
      if (variant === undefined) return
      return variant ? `${id}#${variant}` : id
    }

    const setModel = async (session, model) => {
      const metadata = { ...session.metadata, [modelKey]: model }
      await client.session.update({ sessionID: session.id, metadata })
      return { ...session, metadata }
    }

    const show = async (session) => {
      await context.data.session.sync(session.id)
      if (ui.tabs.enabled()) ui.tabs.focus(session.id)
      else ui.router.navigate({ type: "session", sessionID: session.id })
    }

    /** The /forever menu: opens chats and changes their summary models, until one is opened or it is closed. */
    const menu = async () => {
      const here = (await client.location.get({ location: location() })).project
      const onScreen = await current()
      const open = onScreen?.metadata[projectKey] ?? GLOBAL
      const name = (project) => project === GLOBAL ? "Global" : path.basename(project)
      let selected = { project: open, edit: false }
      while (true) {
        const chats = await list()
        const chat = (project, title, category) => ({
          title,
          value: { project, edit: false },
          category,
          description: !chats.has(project) ? "new, needs a model" : project === GLOBAL ? "one chat for every folder" : ui.format.path(project),
        })
        const others = [...chats.keys()].filter((project) => project !== GLOBAL && project !== here.canonical)
        // The chat on screen comes first. New chats ask for their model when opened.
        const models = [...new Set([open, GLOBAL, here.canonical, ...others])].filter((project) => chats.has(project))
        const picked = await ui.dialog.select({
          title: "Forever chats",
          placeholder: "Search",
          current: selected,
          options: [
            chat(GLOBAL, "Global", "Open"),
            chat(here.canonical, `This project: ${name(here.canonical)}`, "Open"),
            ...others.map((project) => chat(project, name(project), "Open")),
            ...models.map((project) => ({
              title: name(project),
              value: { project, edit: true },
              category: "Change summary model",
              description: chats.get(project).metadata[modelKey] ?? "not chosen",
            })),
          ],
        })
        if (!picked) return
        selected = picked
        const { project, edit } = picked
        let session = chats.get(project)
        if (edit || !session?.metadata[modelKey]) {
          const model = await choose(name(project), session?.metadata[modelKey])
          if (!model) continue
          session = session
            ? await setModel(session, model)
            : await create(project, project === here.canonical ? here.directory : location().directory, model)
        }
        if (!edit) return show(session)
        if (session.id === onScreen?.id) return // its strip shows the new model
      }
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
        context.keymap.layer(() => ({
          mode: "global",
          commands: [{
            id: "forever.open",
            title: "Forever chats",
            description: "Open a chat that never ends, or change its summary model",
            group: "Session",
            palette: true,
            slash: { name: "forever" },
            run: () => menu().catch((error) => {
              ui.toast.show({ message: `Forever chat: ${error?.message ?? String(error)}`, variant: "error" })
            }),
          }],
        }))
        return null
      },
    })
  },
}
