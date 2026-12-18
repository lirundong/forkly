# Forkly

Native chat forking, universal message rewind & edit, pinned Context Start with live Context Window tracking, and unified Pi-style Turn stats for [Paseo](https://paseo.sh). Fork any conversation up to any message without summary attachments, rewind & edit past messages, pin where model context begins, and view consistent OpenCode-style Context Window metrics (plus subscription/credit limits) and Pi-style Turn stats across Antigravity, Codex, Claude Code, OpenCode, Pi, and Devin CLI on Desktop, Web, iOS, and Android.

![Forkly Hero](assets/hero.png)

## Features

- **Overrides Paseo's native fork icon everywhere (Desktop, Web, iOS & Android):** One click/tap on the built-in fork symbol clones the conversation up to that exact reply and names the tab `<chat name> #n` (where `n` is the number of user messages prior to the fork point).
- **Universal Rewind & Edit Message (zero archived duplicates):** Enables Paseo's native `↩ Rewind conversation` menu beneath every user message on Antigravity, Codex, Claude Code, and Devin CLI across Desktop, Web, iOS, and Android, and provides automatic Forkly fallback for Pi and OpenCode whenever a chat is hibernated, missing a native message ID, crossing a harness switch, or native rewind fails. Rewinding truncates the provider session before that message, swaps the chat in place, and deletes the replaced pre-rewind chat cleanly so no archived copy is created.
- **Pin Context Start ("Keep context from here onwards"):** Adds a toggle button beside both the Rewind button (on user messages) and the Fork button (under assistant replies). Selecting a pin isolates model context for new messages strictly from that message onwards while leaving your full Paseo chat timeline intact. Only one pin can be active per session: clicking another switches the selection automatically, and clicking the selected pin again unselects it and restores full conversation context. Works across single-harness and multi-harness sessions, and backs up pre-reset native sessions so earlier turns stay forkable.
- **Preserves attachments across the whole conversation on Fork & Rewind:** Keeps uploaded images and attachments on every previous message in forked and rewound chats (both in Paseo's timeline and in Antigravity's `.user_uploaded` directories, including shadow plugin homes), and restores the rewound message's attachments right alongside its text in the composer across all providers (including native Pi & OpenCode rewinds).
- **Preserves your current harness, model, thinking level, and permissions:** Keeps whatever harness, model, thinking option, permissions mode, and provider toggles you currently have selected before rewinding or forking instead of reverting to earlier turn settings.
- **Bulletproof multi-harness session support:** Chats that switched harnesses multiple times deduplicate chunked/rejected timeline rows, recover prior session IDs from Paseo's stored `previousSessions`, and align cutoff turns by native ID/text before cloning or rewinding, staging your current harness & settings in the composer if you branch into an earlier segment.
- **Unified Context Window & subscription quota display (including brand-new chats):** Shows the Context Window circle immediately in brand-new draft and zero-turn chats as well as active sessions, standardizes Paseo's popover across all 6 harnesses into OpenCode's layout (`Context window`, `% used`, `<used> / <max> tokens`, `Tokens`, `Cache (last reply)`, and `Cost` when non-zero), appends the subscription/free-credits quota card below for Antigravity, Codex, Claude Code, and OpenCode (omitted on Pi and Devin CLI, which have no Paseo usage source), and updates the ring and token stats immediately whenever you switch models or set, move, or clear a Context Start anchor.
- **Unified Pi-style Turn stats across every supported harness:** Displays Pi's full Turn stats card (`Model (effort)`, `Speed`, `Elapsed`, `Model time`, `Tool time`, `TTFT` / `Average TTFT`, `Steps`, `Tokens`, `Cache`, and `Cost` when non-zero) for Antigravity, Codex, Claude Code, OpenCode, Pi, and Devin CLI — on live, historical, forked, and multi-harness chats.
- **Timeline action bar & timestamp polish:** Moves the Copy button beneath user prompts to the first button on the left (`timestamp · Copy · Rewind · Context Start`) and formats timestamps as `DD/MM/YYYY HH:MM` (e.g. `18/12/2026 00:08`) both under user messages and when hovering on `"Worked for ..."` under assistant replies.
- **Native escape hatch:** Hold **Option / Alt + click** (Desktop/Web) or **long-press** (iOS/Android) on the fork icon to open Paseo's original fork menu anytime.
- **Slash command & Command Center:** Run `/forkly [message-number] [optional prompt]` or trigger **Forkly: native chat copy** via `Cmd+K` / `Ctrl+K`.

![Universal Rewind & Edit](assets/rewind.png)

![Pin Context Start From Any Message](assets/context.png)

![Before and After](assets/before-after.png)

## Supported Providers

| Provider | Native Fork | Rewind & Edit | Context Start | Pi-Style Turn Stats | Session Storage |
| --- | --- | --- | --- | --- | --- |
| **Antigravity** | Yes | Yes (via Forkly, no archived copy) | Yes | Yes | `~/.gemini/antigravity-cli/conversations/*.db` |
| **Codex** | Yes | Yes (via Forkly, no archived copy) | Yes | Yes | `~/.codex/sessions`, `archived_sessions`, account-switcher homes |
| **Claude Code** | Yes | Yes (via Forkly, no archived copy) | Yes | Yes | `~/.claude/projects/*/*.jsonl` |
| **OpenCode** | Yes | Built-in native (v2) / Forkly fallback | Yes | Yes | Local OpenCode v2 HTTP API / `~/.local/share/opencode/opencode.db` |
| **Pi** | Yes | Built-in native / Forkly fallback | Yes | Yes | `~/.pi/agent/sessions/*/*.jsonl` |
| **Devin CLI** | Yes | Yes (via Forkly, no archived copy) | Yes (native system node) | Yes | `~/.local/share/devin/cli/sessions.db` (`$XDG_DATA_HOME`) |

Devin CLI note: Paseo's ACP integration does not support `appendSystemPrompt`, so Forkly writes the active Context Start window into the Devin session itself. When Forkly applies a pin as part of switching harness into Devin, the first Devin turn still sees Paseo's unfiltered handoff summary; Forkly scopes the session right after that turn, and the first turn's reply stays in the conversation.

## Requirements

- Paseo `>=0.20.3` (daemon & app)
- Node `>=22.5` on the daemon host (for `node:sqlite`)

## Installation

Install from the Paseo plugin marketplace:

```bash
paseo plugin add iolmoapp/forkly
```

Or directly from GitHub:

```bash
paseo plugin add git:iolmoapp/forkly
```

## License

MIT
