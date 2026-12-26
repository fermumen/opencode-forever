# opencode-forever

An [OpenCode](https://opencode.ai) chat that never ends. It remembers everything you said,
without filling the context.

> **The memory is [UniiChat](https://github.com/VictorTaelin/uniichat)'s, by
> [Victor Taelin](https://github.com/VictorTaelin).** The permanent chat, the tree of
> summaries and the zoom tool all come from there; this plugin brings them to OpenCode. If you
> want the original, a complete app built around them, use UniiChat.

![Picking a forever chat, compacting it, and recalling its first message](assets/demo.gif)

*The plugin is real; the model in this recording is scripted and the history made up.*

Every message becomes one line, and neighboring lines merge in pairs into a binary tree.
When the context fills up, OpenCode's compaction summary is replaced by a view of that
tree: recent messages one line each, older ones under broader lines. The agent has two
tools to get back what a line leaves out:

- `memory_zoom` opens any line, down to the original message.
- `memory_search` finds a keyword or regular expression in the original messages, like
  `rg`. It is a fallback for when zooming fails or no line gives a place to zoom, and is
  limited to 3 calls per user message. Optional: `search: false` turns it off.

**Status:** experimental. Developed against OpenCode 2.4.5, on its experimental plugin
APIs, and tested with a scripted model only: how good the summaries are with real models
is not measured yet. The commands and the card are for the terminal UI; the desktop app is
untested.

## Install

```sh
opencode plugin add github:fermumen/opencode-forever
```

Reopen the TUI and run `/forever`. The global chat works in the folder where it was
created, and opens from any other.

## The /forever menu

`/forever` opens a menu, with no arguments to learn:

- **Open**: the global chat, this project's chat and those of other projects.
- **Change summary model**: the model that writes each chat's memory. Change it at any
  time, also in the middle of a chat; it applies from the next summary on.

A new chat first asks for its summary model. There is no default, because summaries are
many small calls (a long message costs about two): pick a cheap model.

A strip above the prompt marks a forever chat, with its project and summary model, and its
title starts with ∞.

![The memory card](assets/card.png)

After a compaction the TUI shows the memory as a card: how many messages it covers, a bar
from oldest to newest that is taller where memory is more detailed, and its first
line and your latest one. The agent gets every line, not the card.

A project's chat has its own memory. A git repository is one project, subfolders and
worktrees included; elsewhere, each folder is one.

## Options

- `compactAt` (150000): compact once an idle chat's context passes this many tokens. It
  keeps calls cheap on models with huge windows. 0 leaves it to OpenCode.
- `view` (96000): bytes of memory shown after a compaction, about 25k tokens.
- `wait` (120000): most milliseconds a compaction waits for missing summaries.
- `search` (3): most `memory_search` calls per user message. `false` removes the tool, so
  the agent can only zoom, as in UniiChat.
- `dir` (`~/.local/share/opencode-forever`): where memories live.

## How it works

- `experimental.model.resolve` and `experimental.idle` hooks log new messages to `<dir>/<sessionID>/main.jsonl`
  and build summaries in the background into `tree.jsonl`. Back these files up: they are
  the memory.
- The `compaction` hook answers with the view, so OpenCode makes no summary request. It
  still keeps the newest messages verbatim beside it.
- If the summarizer is down, missing lines show the message's first bytes and are written
  later. If the view would be far too large, OpenCode's normal summary is used that time.
- Session metadata `forever: <its own id>` marks the chat. All other sessions, including
  forks and subagents of it, are untouched and never see the tools.

## Limits

- Message text sent to the summarizer goes to the summary model's provider, tool output included.
  The log holds tool output in plain text too.
- Images and reasoning are not kept, only that a file was attached.
- A project's chat is found by the project's path. After moving the folder, `/forever`
  offers a new one; the old one stays in the session list.
- Reverted messages stay in memory.
- Past sessions can't be imported.
- Search reads the whole log, with no index, and a pathological regular expression can
  stall the OpenCode server.
- `experimental.model.resolve`, `experimental.idle` and `experimental.generate` are experimental OpenCode APIs.

## Tests

`bun test` covers the tree, its files and failures, and the server hooks against a fake
OpenCode, not the UI.

## Credits and license

[UniiChat](https://github.com/VictorTaelin/uniichat) by Victor Taelin, Copyright 2026
Higher Order Company, is where the design comes from, and `memory.js` derives from its
`Memory.ts`. [NOTICE](NOTICE) lists what was taken and what changed. This project is not
affiliated with or endorsed by its authors.

Apache-2.0, like UniiChat. See [LICENSE](LICENSE).
