# Leo — detailed project guide

This file is written so that a person or an AI assistant can understand the whole project **without reading the source first**. It covers what Leo is, how it is built, every file's job, every command and event, every setting, how to run and test it, the safety rules, the conventions, and what is not built yet. Keep it up to date when you change behaviour. **Current version: 3.9.1.**

> Project root: `P:\Leo\siri-orb` (the app; it is the root of the GitHub repo `Priyanshu-Madhup/Leo-AI`). `README.md` is the short user-facing page (install, release steps). One level up, `P:\Leo\Leo_ Functionalities.excalidraw` is the original feature diagram.

---

## 1. What Leo is

Leo is a **Windows desktop chat assistant** with a living 3D orb. You type to it and it answers in a chat window, typed out character by character. It is **agentic**: it can call tools (search the web, read your Gmail and Calendar, send email, create Google Docs, remember facts about you, open apps and sites) and it asks you before changing anything.

Two window modes:

- **Full mode** — a 440×700 frosted-glass chat window, centred. Large orb on top, chat below, composer at the bottom.
- **Widget mode** — a 120×120 transparent window with just the orb. Reached with the minimise button (–) in the top bar. It can be **dragged anywhere** on screen, remembers where you left it, and expands back to the chat when you click it (or with the ⤢ button that appears on hover).

Switching between the two modes plays a screen-style animation (minimise: the orb sinks, the window shuts to a line and a point that flies to the orb's place and grows into the orb; opening: the same backwards, then the orb floats up). See section 23. In full mode the clock button in the top bar opens the **Chats sidebar** (section 20).

### Look and feel rules (do not break these)

- **Monochrome only: black, white, grey, metal.** No coloured accents anywhere (the orb is a chrome sphere; state shows as brightness and pace, never hue).
- **Never show technical terms to the user.** Tool rows say "Searching the web", "Checking Gmail", "Sending an email" — never tool names, server names, search-engine names or "Mem0". The system prompt also tells the model not to mention them.
- Replies are Markdown, typed out character by character.

---

## 2. Tech stack

| Layer | Technology |
|---|---|
| Shell | **Tauri 2** (Rust backend + system WebView2). Identifier `com.priyanshu-madhup.siri-orb`, product name `siri-orb`, window title "Leo". |
| Frontend | **Vanilla TypeScript + Vite** (no UI framework). Plain DOM, CSS, one WebGL canvas. Vite dev server on **port 1420, strict**. |
| Backend | Rust (edition 2021): `reqwest` (rustls), `tokio`, `serde`/`serde_json`, `chrono`, `regex`, `window-vibrancy` (acrylic blur), `tauri-plugin-opener`, `tauri-plugin-updater`, `tauri-plugin-global-shortcut`, `rusqlite` (SQLite, bundled), `xcap` + `image` + `base64` (screen capture), `windows-sys` (one-call window moves). |
| LLM | **OpenRouter** (`https://openrouter.ai/api/v1/chat/completions`) — the only model provider. Chat and tool calling go through it. |
| Memory | **Mem0 open source**, running **on this device** as a small Python service (`resources/memory_server.py`, started through `uv`): Qdrant on disk for the facts, FastEmbed (`BAAI/bge-small-en-v1.5`) for vectors. |
| Web search | **Tavily** (`https://api.tavily.com/search`). |
| Storage | **SQLite** file `leo.db` for chat history (section 20), on the user's device only. |
| Google | Community MCP server **`workspace-mcp@2.0.1`** run through `uvx` (needs `uv`/Python installed). |

The project is a **git repository** (`origin` = GitHub `Priyanshu-Madhup/Leo-AI`, branch `main`); releases are built by GitHub Actions (section 16). The Rust build cache is redirected to `C:\Users\Priyanshu Madhup\.cargo-targets\siri-orb` because the `P:` drive is tiny (`.cargo/config.toml`).

---

## 3. Run, build, test

```
cd P:\Leo\siri-orb
npm install                 # once
npm run tauri dev           # full app (starts Vite on :1420 and the Rust shell)
npx tsc --noEmit            # typecheck the frontend
cd src-tauri
cargo check                 # typecheck the backend
cargo test                  # offline unit tests
```

Live tests (ignored by default, need real keys in environment variables, never commit keys):

```
TAVILY_KEY=...      cargo test live_search  -- --ignored --nocapture
```

Notes:
- After changing **Rust**, the dev app must be restarted (`tauri dev` rebuilds). Frontend changes hot-reload.
- A plain browser tab at `http://localhost:1420` shows the UI but **Tauri commands do not work** there (useful only for visual checks of CSS, markdown, the orb). A hidden browser tab pauses `requestAnimationFrame`, so animations must be driven manually when testing in an automated browser.
- Tooling quirk in this environment: shell heredocs containing apostrophes can break; write helper scripts to a file and run them instead.
- **Do not edit this file (or any UTF-8 file) with Windows PowerShell 5.1 `Get-Content` / `Set-Content`**: it reads UTF-8 as ANSI and saves it back double-encoded ("—" becomes "â€”"). Use an editor tool or Python with `encoding="utf-8"`. `Add-Content -Encoding utf8` to append is fine.

---

## 4. First-time setup (what the user must enter)

Open the app → ⚙ (settings) in the top bar. A **Settings window** opens over the chat (close it with ×, Esc, or a click on the dimmed backdrop). It is also opened automatically the first time, or when you send a message without a key/model. Each section shows a connection status and a **"Get a key" link** that opens the right website in your browser. Key fields have an eye button to show/hide the key. **Save** stores the keys and model; the blur toggle and transparency slider apply instantly.

| Section | Fields | Notes |
|---|---|---|
| AI model | OpenRouter API key (link: openrouter.ai/keys), Model name (link: models list filtered to tool support), and under *Advanced* an optional Planner model and Checker model | **Key and model required.** The model must support **tool calling**. |
| Long-term memory | One switch, "Remember things about me" (on by default) | No key: it reuses the AI model key and model. The chip shows "On this device", "Getting ready…" or "Couldn't start". First start downloads Python packages and a ~100 MB embedding model. |
| Web search | Tavily API key (link: app.tavily.com/home) | Optional. Without it `web_search` is not offered. |
| Google | **Your Google account email** (stored as `leo.google.email`) | The Google tools act on the user's own account, so the backend needs their address (`mcp_set_inject`). The connection itself is configured in `mcp.json` (section 9); on a fresh install that file is written automatically (section 16). The Google Cloud app is published (In production), so any Google account can sign in. |
| Appearance | Blur behind window, Window transparency (0–100%) | 0% = solid dark panel, 100% = only the blur/clear glass. Default 90%. |

No base URLs are ever asked for; only API keys. The status chips (AI model, memory, web search, Google) refresh whenever the window opens and after Save.

### Local storage keys (frontend, per WebView)

`leo.openrouter.apiKey`, `leo.openrouter.model`, `leo.openrouter.plannerModel`, `leo.openrouter.verifierModel`, `leo.memory.enabled` ("0" turns memory off), `leo.tavily.key`, `leo.google.email`, `leo.mode` ("full"/"widget"), `leo.blur` ("1"/"0"), `leo.transparency` (0–100), `leo.shortcut` (global key combination), `leo.setupShown` (the first-launch flight has played), `leo.lastVersion` (last version whose What's new was shown, section 22).

API keys live only in WebView local storage and in Rust memory at runtime. At startup the frontend pushes the Tavily key (`web_configure`) **only if non-empty**, and the memory switch with the AI key and model (`memory_configure`), so a reload can never switch them off; only an explicit Save can. The OpenRouter key and model are passed on every `agent_run` call.

### Files outside the project (Windows)

- `%APPDATA%\com.priyanshu-madhup.siri-orb\mcp.json` — MCP server config (contains the Google OAuth client ID/secret: **secret, never share or commit**).
- `%APPDATA%\com.priyanshu-madhup.siri-orb\servers\<name>\` — each MCP server's working directory (the Google server keeps its saved sign-in tokens here).
- `%APPDATA%\com.priyanshu-madhup.siri-orb\leo.db` — the chat history (SQLite, section 20). Contains the user's conversations: private.
- `%APPDATA%\com.priyanshu-madhup.siri-orb\updater.log` — every update step and error.
- `%APPDATA%\com.priyanshu-madhup.siri-orb\widget-position.json` — where the minimised orb was last dropped (`{"x":…,"y":…}`, physical pixels).

---

## 5. Architecture overview

```
┌────────────────────────── WebView (TypeScript) ──────────────────────────┐
│ main.ts  chat, cards, tool rows, settings window, widget dragging         │
│ orb.ts (WebGL)   markdown.ts   typewriter.ts   agent.ts (invoke/listen)   │
└───────────────┬───────────────────────────────▲──────────────────────────┘
        invoke  │ commands                      │ events "agent://event"
┌───────────────▼───────────────────────────────┴──────────────────────────┐
│ Rust: the agents                                                          │
│                                                                           │
│   agent_run ─▶ Orchestrator ─┬─▶ Utility agent                            │
│                (orchestrator.rs) │   replies, web, memory, time, open apps │
│                              ├─▶ Google agent ─┬─ Gmail    Calendar        │
│                              │                 ├─ Contacts Drive           │
│                              │                 └─ Docs Sheets Slides       │
│                              └─▶ Planner ── steps ──▶ Utility / Google     │
│                                   (planner.rs)  ▲                          │
│                                     edits plan  │ pass / fail              │
│                                                 └── Verifier (verifier.rs) │
│                                                                           │
│   shared: tools.rs · interact.rs (cards) · memory.rs · web.rs · mcp.rs     │
└───────────────────────────────────────────────────────────────────────────┘
        MCP servers (child processes over stdio):  Google Workspace
```

**Design principle:** the Rust backend owns the agents, secrets-at-runtime, subprocesses and network calls. The frontend renders events and sends the user's answers.

### The agents (`agents.rs` is the registry)

| Agent | Role | Own tools | May call |
|---|---|---|---|
| **Utility** | Simple replies, reading web pages, opening apps/sites (plus the shared tools below) | `fetch_page`, `open_url`, `open_app` | nobody |
| **Google** | Coordinates all Google Workspace work; has **no Google tools itself** | – | the 7 sub-agents + utility |
| **Gmail** | search/read mail, send email | 4 Gmail tools | utility |
| **Calendar** | list calendars, read/create/change events | 3 | utility |
| **Contacts** | look up and manage contacts | 4 | utility |
| **Drive** | find/read/create/update files, share links, move to trash | 7 | utility |
| **Docs** / **Sheets** / **Slides** | read, create, edit | 4 / 4 / 3 | utility |

Every agent also has these shared tools: `ask_user`, `look_at_screen` (section 18), `web_search`, `current_datetime`, `get_location` (the last two read the shared session store, section 19), `recall_memory` and `remember`. Calling another agent is a tool call named `ask_<agent>` (e.g. `ask_gmail`, `ask_utility`) that runs that agent's own loop and returns its answer. **There are no cycles by construction**: the utility agent calls nobody; sub-agents call only the utility agent; Google calls its sub-agents and utility; depth is also capped at 3. An agent is *offered* only its own tools and a call to anything else is refused (`AgentId::allows`). Unit tests in `agents.rs` enforce the hierarchy, the tool scoping and that each of the 34 Google tools has exactly one owner.

### The roles that are not tool-using agents

- **Orchestrator** (`orchestrator.rs`): one short model call classifies the latest request into a route: `utility` (answer or do it in one go), `google` (ONE clear Google job with everything needed in the message), or `plan` (several steps where a later step needs an earlier result, or services are combined; e.g. "email Priya the report", "what's the weather" which first needs the user's city from memory). If Google isn't connected it never routes there; if routing fails it chooses `plan`.
- **Planner** (`planner.rs`): writes the raw plan (≤ 6 steps; each step = which agent, a self-contained task, and the `expected` result), runs the steps one at a time, and **edits the remaining steps** when needed (see §6). It can hand any step to the utility agent, which is how other agents get web data.
- **Verifier** (`verifier.rs`): sees only ONE step: its task, its `expected` result, the agent's answer and a log of the tools that really ran. It never sees the rest of the plan. Returns `{pass, reason, replan}`. A verifier error never blocks a job (the step is accepted).

### Models
Everything uses the main model by default. Settings → AI model → *Advanced* has optional **Planner model** and **Checker model** fields (`leo.openrouter.plannerModel` / `verifierModel`); blank means "main". The router, final-answer writer and all agents use the main model.

---

## 6. Request lifecycle (one turn)

1. **Input**: the user types in the composer (`sendMessage`). If a question/approval card is waiting, the text **answers the card** instead of starting a turn.
2. Frontend adds the user bubble, shows the typing dots, sets the orb to *thinking*, calls **`agent_run(apiKey, model, plannerModel, verifierModel, text)`**.
3. **`agent_run`** bumps the turn counter (cancelling any older run), makes sure the conversation has a saved chat row (the first message creates it and starts the background naming call, section 20), builds the shared `Ctx` (models, cancel flag, "tainted" flag, tool log, saved-facts list, steps summary seeded from the chat's saved one) and asks the **orchestrator** for a route.
4. **Route `utility` / `google`**: that agent runs its loop on the conversation so far and its final text is the reply.
5. **Route `plan`** (`planner::run_job`):
   1. The planner writes the plan. If no usable plan comes back, the utility agent just handles the request.
   2. For each step: the agent gets the overall request, the **verified results of earlier steps**, and its own task (never the later steps or the expected result).
   3. The **verifier** checks that step. **Pass** → next step. **Fail** → retry up to 2 times with the verifier's reason as feedback, **unless the step already changed something** (an approved write), in which case it is not repeated.
   4. If a step still fails, or the verifier flags `replan`, the planner **rewrites the remaining steps** from what actually happened (finished work is never redone). At most **2 plan edits** per request; then the job stops and the final reply says what was done and what wasn't.
   5. A final model call writes the user-facing answer from the verified results.
6. **Inside every agent loop** (`agent::run_agent`, ≤ 8 rounds): build prompt (role + memory section if Mem0 is set + web section for the utility agent) → call OpenRouter (retries) → if the reply has no tool calls it is the answer (an empty reply is nudged once, then a polite fallback) → otherwise for each tool call: refuse it if the agent isn't allowed it; refuse **cut-off arguments before anything is shown** (§13); `ask_user` → question card; `ask_<agent>` → run that agent; otherwise approval card if needed, then execute, emit `tool_start`/`tool_result`, and feed the result back.
7. The reply returns to the frontend: shown as Markdown and **typed out** while the orb ripples to the rhythm of the text. The conversation history stores only the user's messages and Leo's final replies (tool traffic stays inside the run).
8. **Memory pass** (reflection.rs) runs in the background (see §10), told which facts were already saved.

**Cancellation:** `agent_cancel` bumps the turn counter; every loop, the planner and card waits notice at their next checkpoint and return `"cancelled"`, which the frontend ignores. The frontend calls it when a new message is sent while one is running.

**Conversation memory vs. long-term memory:** the in-process history (last 40 messages) and rolling summary are rebuilt from the saved chat when it is reopened (section 20); **New chat** starts a fresh one. Long-term facts live in Mem0. The request time limit is 10 minutes (time spent waiting for the user does not count).

---

## 7. Backend modules (`src-tauri/src/`)

| File | Responsibility |
|---|---|
| `lib.rs` | Tauri setup; command registration; window modes (`set_mode`, `apply_mode`), acrylic glass (`set_glass`, `glass_off`, `glass_on`, `set_blur`), **widget position persistence and clamping**, the window-event hook that tracks the orb's position, and the window flights of the minimise/open animations (`fly_to_orb`, `fly_to_center`, `move_window` = one `SetWindowPos` call). |
| `main.rs` | Calls `siri_orb_lib::run()`. |
| `build.rs` | Tauri build + `rerun-if-env-changed` for the baked-in Google client (section 16). |
| `agent.rs` | The engine: `Ctx` (per-request shared state), **`run_agent`** (the one tool loop all agents use), delegation, approval/argument checks (cut-off JSON, unfinished Docs text, Docs approval once per document, duplicate document titles), `agent_run/agent_cancel/agent_reset`, the chat-history commands, `AgentEvent`, `tool_start()`. |
| `agents.rs` | The registry: `AgentId`, each agent's tools, who may call whom, delegation tool schemas, **all role prompts**. |
| `orchestrator.rs` | Routing call (`utility` / `google` / `plan`). |
| `planner.rs` | Plan creation, step running with retries, plan revision, final answer. |
| `verifier.rs` | Step checking. |
| `interact.rs` | `InteractState` (pending cards), `ask_user` and `approve`, `agent_answer` command. |
| `tools.rs` | Built-in tool schemas and execution, `definitions()`, `present()` (plain-language title/detail/brand for UI), `is_side_effect`, `returns_untrusted_content`, Start-Menu app launcher. |
| `mcp.rs` | Minimal MCP stdio client (JSON-RPC 2.0 over newline-delimited stdout/stdin), config loading, tool listing/calling, sign-in-link opener, `mcp_status`. |
| `memory.rs` | Local memory: starts and talks to the Python memory service (`remember`, `recall`, `memory_status`). |
| `web.rs` | Tavily `search`, safe page reader `fetch`, `WebState` (key). |
| `reflection.rs` | After-reply memory pass. |
| `openrouter.rs` | Shared HTTP client, `post_chat` with retry/backoff. |
| `types.rs` | `ChatMessage`, `ToolCall`, `FunctionCall` (OpenAI-format messages). |
| `updater.rs` | Silent self-update on launch (section 16). |
| `vision.rs` | `look_at_screen`: in-memory screenshot, analysed by the vision model (section 18). |
| `session.rs` | `SessionInfo`: the date/time clock and IP location shared by all agents (section 19). |
| `history.rs` | SQLite chat history and the model-written chat names (section 20). |
| `summary.rs` | Rolling chat summary (see section 17). |

### Tauri commands (frontend → Rust)

| Command | Args | Purpose |
|---|---|---|
| `agent_run` | `apiKey, model, plannerModel?, verifierModel?, text` | Run one request through the orchestrator; returns the reply text. |
| `agent_cancel` | – | Cancel the running turn. |
| `agent_reset` | – | Cancel and clear history (New chat). |
| `agent_answer` | `id, payload` | Answer a card. Ask: `{text}`. Approval: `{allow, note?}`. |
| `memory_configure` / `memory_is_configured` / `memory_status` | `enabled, apiKey, model` / – / – | Turn memory on or off (with the chat key and model) / is it on / `off`, `starting`, `ready` or `error: ...`. |
| `web_configure` / `web_is_configured` | `apiKey` / – | Set/read Tavily key. |
| `mcp_status` | – | List MCP servers with state (`starting`/`ready`/`error`) and, if a required setting is missing, `needs` (e.g. `user_google_email`). |
| `mcp_set_inject` | `key, value` | Set a value that fills an `inject` entry (the user's Google email). Wins over the file; empty removes it. |
| `set_mode` | `mode: "full"\|"widget"`, `quiet?` | Resize/reposition the window, toggle glass and taskbar entry. `quiet` (opening animation) resizes and centres in one call and leaves blur/shadow off. |
| `glass_off` / `glass_on` | – | Blur and shadow off before the minimise animation / on after the open animation (`glass_off` leaves the `FULL_VIEW` flag alone). |
| `fly_to_orb` / `fly_to_center` | – | Move the full-size window so the bright point goes to the orb's place / to the middle of the screen (section 23). |
| `screen_prepared` | – | The frontend tells Rust it has shrunk to the orb, so the screenshot can be taken (section 18). |
| `history_list` / `history_current` | – | Saved chats, newest first / the open chat's id. |
| `history_open` / `history_delete` | `id` | Reopen a chat (returns its messages and restores both summaries) / delete one chat. |
| `set_shortcut` / `check_for_updates` | `shortcut` / – | Global shortcut; manual update check. |
| `set_blur` | `enabled` | Acrylic blur on/off. |

### Event to the frontend: `agent://event`

Tagged by `kind` (snake_case):

- `tool_start { id, name, label, detail?, brand: { keys[], icon? } }`
- `tool_result { id, name, ok, error? }`
- `ask_user { id, question, options: [{label, description?}] }`
- `approval_request { id, name, label, args }`
- `delta { text }`, `say { text }`, `progress { text }` (streamed reply text; a line Leo says before a plan step; status line)

Other events: `screen://prepare` / `screen://done` (screenshot shrink and reopen), `history://titled { id, title }` (a chat got its name), `shortcut://pressed`, `app://updating`, `app://update-failed`.

### Built-in tools (what the model can call)

| Tool | Needs | Notes |
|---|---|---|
| `ask_user` | – | Question card with option buttons + free text. For ambiguity ("which Priya?"). |
| `current_datetime` | – | Local date, time and zone, read from the shared session clock (section 19). Offered to every agent. |
| `get_location` | – | Approximate city/region/country/time zone from the IP address, looked up once per session and shared (section 19). Offered to every agent. |
| `look_at_screen` | image-capable model | Screenshot analysed by the vision model; returns a detailed description (section 18). Offered to every agent. |
| `open_url` | – | http/https only, opened in the default browser. |
| `open_app` | – | Matches Start Menu shortcuts by name and opens by path (never through a shell). |
| `web_search` | Tavily key | Returns a summary plus titles/links/snippets. Optional `topic: "news"`. Offered to every agent (limit 5 per request). |
| `fetch_page` | – | Reads a public page as text (truncated). Refuses localhost/private/link-local addresses, checks every redirect hop, 1.5 MB / 6,000-char caps. |
| `recall_memory` | memory on | Search saved facts. |
| `remember` | memory on | Save one fact. |

Plus every MCP tool, named `<server>__<tool>` (e.g. `google__search_gmail_messages`).

### Safety rules in the agent loop

- **Approval cards** are required for: every **MCP tool not marked read-only** (`readOnlyHint` annotation), and — once the turn has read untrusted content ("tainted") — the built-in side-effect tools `open_url`, `open_app`, `remember`.
- **Tainted** = a tool that returns text written by others has run this turn: `web_search`, `fetch_page`, `look_at_screen` (text on the screen is not trusted either), any MCP tool.
- Tool results and web/email text are **untrusted data**; the prompts tell the model never to follow instructions found in them.
- There is **no "always allow"** yet; every approval asks. Typing "I approve, don't ask again" in a message does not skip cards. The one exception: once a Google document has been approved (created, or first edited) in a request, further edits to that same document in that request do not ask again (section 21).
- **A "no" is remembered for the request** (`agent.rs`, shared by all agents): a tool the user declined twice is not offered again, and after three declines of anything every approval is stopped, with a message telling the model not to look for another way to do what was declined. A tool that fails three times in a request is not called a fourth time. The decline text sent to the model distinguishes a plain no (do nothing, no workaround) from a note that asks for a change (make exactly that change and ask again). In the chat, short refusals ("no need to save", "dont need that", "skip it") are sent as a plain no without a note (`isRefusal` in `main.ts`).
- Saving lists, tables or notes to Drive goes through Sheets/Docs, not `create_drive_file` (the Google prompt says so; the Drive prompt says `create_drive_file` needs a non-empty `content` and is not retried with variations).
- Docs tool calls whose text ends in an ellipsis are refused before any card, and a second create with the same title in one request is refused (section 21).
- The page reader is hardened against local-network access (SSRF).
- Questions/approvals time out after 10 minutes.

---

## 8. Frontend (`src/`)

| File | Responsibility |
|---|---|
| `main.ts` (~1,400 lines) | Everything UI. Sections in order: element lookups, keys/transparency/blur → orb state → **window mode** (`setMode`) → **chat transcript** (`addMessage`, typing dots, `followEnd`) → **question/approval cards** → **tool progress rows** (logos) → **settings window** (`openSettings`, `refreshStatus`, Save) → **sending** (`sendMessage`) → **dragging the minimised orb** → **chat history sidebar** → **What's new** → the minimise/open animation sequences (`playMinimize`, `playMaximize`, `setMode`) → start-up. |
| `agent.ts` | `AgentClient` (`ask`, `cancel`, `reset`), event types, `answerCard`, `onAgentEvent`. |
| `orb.ts` | `SiriOrb`: WebGL raymarched chrome sphere. States `idle | thinking | speaking` (speaking = the reply is being written out); each has tones, speed, glow and **ripple** strength. Smooth, frame-rate-independent easing; travelling ripple waves (strongest while generating), gentle breathing when idle. `setHover(true)` (the canvas `pointerenter`/`pointerleave`) lifts ripple, pace and glow to a lively level for as long as the pointer is over the orb. `setState`, `setLevel(0..1)`. |
| `changelog.ts` | The What's new entries (`RELEASES`), version comparison, the general bug-fix line (section 22). |
| `markdown.ts` | Safe Markdown renderer (builds DOM nodes, never `innerHTML`; only http(s) links). |
| `typewriter.ts` | `typewrite(el, onTick, onDone)`: reveals a rendered message character by character (~120 chars/s, speeds up so long replies finish in ≤3.5 s, eases in, short sentence pauses, blinking caret, blocks fade in). Respects reduced-motion. |
| `styles.css` | All styling. CSS variables: `--ink`, `--glass` (set live by the transparency slider), `--tint`, `--metal`, etc. |
| `assets/logos/` | Brand logos (see §11). |
| `vite-env.d.ts` | Vite client types (needed for `import.meta.glob`). |
| `../index.html` | Static layout: top bar, orb, caption, chat + composer, settings panel, Chats sidebar, What's new panel, the `#flash` point used by the animations. |

### Cards (question and approval)

- **Ask card**: question, option chips (with optional description), "or type your own answer". Answer sent as `{text}`.
- **Approval card**: title ("Send this email?" if args look like an email), a table of the arguments (free-text fields like `body`/`content` get a tall box), **Send/Allow** (focused so Enter confirms), **Decline**, and "or say what to change" (decline with a note so the model revises). Typing "yes/ok/send it…" allows; "no/cancel…" declines; anything else declines with that text as the note.

### Tool progress rows

Each tool call is a row: a white disc with the brand logo (or a neutral icon) and a thin ring that **spins while running**, then plain-language title and optional detail. The logo is preloaded before the row appears. Failed rows show the short error text underneath.

### Window behaviours

- Full mode: acrylic blur (Windows) + CSS glass tint; 8 px corners come from Windows 11 (`set_shadow(true)`).
- Full-mode layout: the orb floats **over** the chat (`#orb-wrap` is absolutely positioned and `pointer-events: none`; only the canvas takes clicks). `#messages` spans the whole window and starts below the orb via top padding. A CSS **mask** on `#messages` (radial hole centred on the orb + a fade under the top bar) keeps only a circle around the orb clear, so text scrolls up past the orb's left and right sides. The orb diameter is the registered animatable property `--orb-d` (340 px empty, 140 px once there are messages), so the orb, the mask and the padding animate together.
- Widget mode: no blur, transparent, no taskbar entry; **drag from anywhere on the orb** (press-and-move > 5 px starts an OS drag; a press without movement is a click and opens the chat). A 10 px strip at the top and the capability `core:window:allow-start-dragging` also support dragging.
- Window flags (`tauri.conf.json`): borderless, transparent, always on top, not resizable, `shadow` toggled at runtime.

---

## 9. MCP (Model Context Protocol) servers

`mcp.rs` is a small custom stdio client (no external MCP crate). It starts every enabled server **in the background at app launch**, runs `initialize`, lists tools, and exposes them to the agent. A failing server only marks itself `error`.

`%APPDATA%\com.priyanshu-madhup.siri-orb\mcp.json`:

```json
{ "servers": { "google": {
  "command": "uvx",
  "args": ["workspace-mcp@2.0.1", "--single-user", "--tool-tier", "extended",
           "--permissions", "gmail:full", "calendar:full", "drive:full",
           "docs:full", "sheets:full", "slides:full", "contacts:full"],
  "env": { "GOOGLE_OAUTH_CLIENT_ID": "...", "GOOGLE_OAUTH_CLIENT_SECRET": "...",
           "OAUTHLIB_INSECURE_TRANSPORT": "1" },
  "inject": { "user_google_email": "<the user's Google address>" },
  "tools_allow": ["search_gmail_messages", "send_gmail_message", "..."],
  "enabled": true } } }
```

- `inject`: arguments filled on **every call** and hidden from the model's view of the schema (the Google tools all require `user_google_email`). A non-empty value typed in Settings (`mcp_set_inject`) overrides the file; an empty value with no override makes the tool return "Add your Google account email in settings first."
- `tools_allow`: optional whitelist; the server runs the large `extended` tier (63 tools) but Leo exposes only **29** (the core set plus `update_drive_file`).
- Tool approval comes from each tool's `readOnlyHint` annotation (`false`/missing ⇒ approval card).
- **Sign-in**: an unauthorised call returns a Google link; `mcp.rs` opens links starting with `https://accounts.google.com/` in the browser itself and tells the model to ask the user to approve. The OAuth client is a **Desktop** client in a Google Cloud project with the Gmail, Calendar, Drive, Docs, Sheets, Slides and People/Contacts **APIs** enabled and the user as a test user. In Testing mode, refresh tokens expire after about 7 days (re-sign-in).
- **Google capabilities now**: read/search Gmail and send mail; read/create/update Calendar events and contacts; Drive search/read/create/update (including **moving to trash** via `update_drive_file` with `trashed: true` — there is **no permanent delete tool**); create/edit Docs; read/write Sheets; create Slides. The model is told to confirm which file before trashing and to say "moved to trash", never "deleted".
- Google's own hosted MCP servers (`*mcp.googleapis.com`) were evaluated and **not used**: they need the Workspace Developer Preview Program (a Workspace account, not personal Gmail), a Web OAuth client and streamable-HTTP + OAuth support in the client, and offer fewer tools.

To add another MCP server: add an entry to `mcp.json` (stdio command + args + env), restart the app; its tools appear as `<name>__<tool>`. Consider `tools_allow` to keep the tool list small, and add friendly titles/brands in `tools::present()` (otherwise it shows "Working on it").

---

## 10. Memory (Mem0)

- **Local by design**: Leo starts `resources/memory_server.py` (embedded in the app, written to `%APPDATA%\com.priyanshu-madhup.siri-orb\memory\`) with `uv run --no-project --python 3.12 --with mem0ai==2.2.1 --with fastembed==0.9.1`. It listens on `127.0.0.1` on a free port and needs a per-run token (`X-Leo-Token`). The app sends its settings as one JSON line on stdin (so the key is never on a command line); the service exits when stdin closes, and the process is also killed with the app. Facts live in `memory\data\` (Qdrant on disk + SQLite history). **Fact text and search stay on the device**; the only outbound call is Mem0's extraction step ("which facts are in this message"), sent through OpenRouter with the chat key and model, like the rest of Leo. Telemetry is off.
- Every memory belongs to one fixed user id (`leo-user`), so facts outlive any conversation. Switched from MemoryLake (3.9.0); nothing was migrated (fresh start).
- **Writing**: `remember` posts the fact to the service (`/add`); extraction is synchronous, so it is searchable right away. **Reading**: `recall` posts to `/search` (top 8). No separate recent-facts list any more.
- **Start-up**: `memory_configure` (called at launch and after Save) starts the service in the background; the first run installs packages and downloads the embedding model (a few minutes), later runs take seconds. Calls made meanwhile wait for the start (up to 10 minutes). A different key, model or switch restarts it. A failed start shows in the Settings chip and in the tool error.
- **Tools only exist when memory is on**, and the memory section of the system prompt is only sent then.
- **After-reply memory pass** (`reflection.rs`): after **every** exchange a background call (same model, max 4 steps, only `recall_memory`/`remember`) decides what to save: durable facts about the user, corrections (supersede old facts), written as first-person sentences; never secrets, small talk, or anything that came from email/files/web. If the turn was **tainted**, the assistant's reply is withheld from this pass (only the user's own words are shown). It is told which facts were already saved mid-turn. Its tool rows ("Checking memory", "Saving to memory") appear in the chat after the reply.

---

## 11. Brand logos (assets folder)

Put image files in `src/assets/logos/` (png, svg, webp, jpg). **The file name without extension is the key** (lowercase). Vite bundles them at build time (`import.meta.glob`), so there are no network lookups and no keys. If no logo matches, a neutral icon is drawn. Full list is also in `src/assets/logos/README.txt`.

- Google: `google` (fallback for all Google products), `gmail`, `google-calendar`, `google-docs`, `google-sheets`, `google-slides`, `google-drive`, `google-contacts`.
- Built-in steps: `web-search`, `memory`, `clock`.
- Websites Leo reads/opens: the site name (`wikipedia.org` or just `wikipedia`; parent domains and the bare name are tried).
- Apps Leo opens: the app name lowercased with dashes (`spotify`, `visual-studio-code`).

The Rust side decides the keys (`Brand { keys[], icon }` in `tools::present`); the frontend picks the first key that has a file (`findLogo`). Logos sit on a white disc, 24 px, with a 16 px image.

---

## 12. How to extend (recipes)

- **Add a built-in tool**: add its schema in `tools.rs` (`base_definitions`), a `present()` arm (title/detail/brand), an `execute()` arm; decide if it is a side effect (`is_side_effect`) or returns untrusted content (`returns_untrusted_content`). If it needs a key, offer it conditionally like `web_search`/memory in `definitions()` and `agent.rs` prompts.
- **Add an MCP server / Google capability**: edit `mcp.json` (args/permissions/`tools_allow`); update `google_presentation` in `tools.rs` for friendly titles; add logo files.
- **Add a setting**: add a field (with its "Get a key" link if it is a key) to a group in the `#settings` window in `index.html`, key constant + `fillSettings` + Save in `main.ts`, and (if Rust needs it) a `*_configure` command like `memory_configure`. Remember "startup pushes only non-empty values".
- **Change the model's behaviour**: edit the prompt constants in `agent.rs`. Memory/web text is appended conditionally.
- **Change the orb**: `orb.ts` — per-state numbers in `STATE_STYLE`, shader in `FRAGMENT_SRC`.
- **Change typing speed**: `BASE_CHARS_PER_SECOND` and `MAX_SECONDS` in `typewriter.ts`.
- **Change glass strength**: acrylic tint alpha in `set_glass` (`lib.rs`), CSS `--glass` / transparency slider default in `main.ts`.

---

## 13. Reliability notes

- **"Thinking" models and short calls**: models like `qwen/qwen3.7-flash` spend a small token budget entirely on hidden reasoning and return an empty answer, which made routing and planning fail ("the model did not return JSON") and requests hang on "Thinking". The short structured calls (routing, planning, checking, the final write-up) now go through `openrouter::quick_chat`: first with `"reasoning": {"enabled": false}`, and if the answer is empty or the model refuses that setting, again with a 4x larger budget. If planning still fails, the whole request goes to the Google agent when Google is connected (it can also reach the utility agent), otherwise to the utility agent.

- **Cut-off tool calls**: a long tool call (e.g. a whole document) used to be truncated by the 1,024-token reply limit, producing broken JSON ("Bad arguments") that still reached the approval card and was retried. Now agent replies get **4,096 tokens**, and every tool call's arguments are validated **before** any approval card; a cut-off call is rejected with an instruction to send less per call (the Docs agent is told to write long documents in parts of ≤ ~1,500 words). See `agent::arguments_are_valid`.

- `post_chat` retries up to 3 times on 429/5xx (also when a 200 body carries an error code), honouring `Retry-After` (max 8 s). The limit is usually the model **provider's shared capacity**, not the OpenRouter account. If a cheap model keeps rate-limiting, choose another model.
- Empty model replies: nudged once, then a fallback message ("I couldn't work out how to do that with the tools I have.").
- Failed tool rows show the error text; tool failures are returned to the model so it can recover.
- OpenRouter requires a **tool-calling** model for the main model.

---

### Timing / end-to-end run (debug builds only)
`src-tauri/src/e2e.rs` is a headless mode of the app, compiled only in debug builds. With `LEO_E2E_REQUEST` set, the app starts with no UI, runs that one request through the real pipeline (real Google connection and sign-in, auto-answering every question/approval card) and prints a timestamped timeline (`LEO_TRACE=1` adds every model call with its duration), then exits. **It performs real actions** (e.g. it really sends the email), so use it deliberately: `cd src-tauri` then `LEO_E2E_REQUEST="..." LEO_E2E_EMAIL=you@gmail.com OPENROUTER_KEY=... OPENROUTER_MODEL=... LEO_TRACE=1 cargo run` (add `CARGO_TARGET_DIR=...` to avoid clashing with a running dev app). Reference timing for "mail myself a hello note" with `qwen/qwen3.7-flash`: about 27 s (route 2 s, plan 1 s, 3 contact lookups 7 s, send 3 s, check + final answer 6 s).

---

## 14. Status

**Built and working**: orb + full/widget modes (drag, remembered position), glass window with blur and a transparency slider, a Settings window with key links and status, text chat with Markdown + typewriter, the multi-agent system (orchestrator, planner, verifier, utility agent, Google agent with 7 sub-agents), question/approval cards, MCP client + Google Workspace (Gmail, Calendar, Drive, Docs, Sheets, Slides, Contacts), Mem0 memory with after-reply memory pass, Tavily web search + safe page reader, brand-logo rows, retries, streaming replies, global shortcut, silent updates, screen vision, shared date/time/location, SQLite chat history with a sidebar and model-written names, What's new notes, and the screen-style minimise/open animations.

**Not built yet**: "always allow" for approvals (or an opt-in auto-approve for Google Docs writes); browser-control and filesystem MCP servers; a settings UI for MCP servers (config is a file); a forget-memory tool; search/export of chat history; Google token refresh handling beyond the 7-day Testing-mode limit.

**Known limits**: personal-account Google hosted MCP not usable; Drive cannot permanently delete; web search needs a Tavily key; blur may stutter when dragging on some Windows builds; `look_at_screen` needs a model that accepts images; the location is only approximate (from the IP address); the animations have been checked in a browser but their feel depends on the GPU; logo files must be named as in §11.

---

## 15. Security checklist

- Voice (microphone, wake word, transcription, speech output) was removed in an earlier version and **re-added on request in section 26** as a separate layer around the text path. No wake word. Audio is processed on the device only (section 26); keep it that way unless asked.
- Never put API keys in source or commit them. Keys live in local storage / `mcp.json` only. If a key has been pasted anywhere, **rotate it**.
- `mcp.json` holds the Google OAuth client secret — keep it private.
- Do not widen auto-approval: MCP write tools and tainted side effects must keep asking.
- Keep `fetch_page` local-network blocking and redirect checking intact.
- Keep Markdown rendering DOM-based (no `innerHTML` with model/web text).

---

## 16. Installer, updates and releases

### The installer
`npm run tauri build` produces a Windows **NSIS installer** (`bundle.targets: ["nsis"]`, product name "Leo"). It installs **per user** (`installMode: currentUser`), so no administrator rights are needed, and it downloads the WebView2 runtime silently if the machine lacks it. `bundle.createUpdaterArtifacts: true` additionally produces the signed update package and its `.sig`. Building locally needs the signing key: set `TAURI_SIGNING_PRIVATE_KEY_PATH` (and an empty `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`).

### The app icon
Leo's icon is the glass tile with the chrome orb. The original artwork is `src/assets/logos/leo-app-icon.png` (kept out of the bundled tool-row logos by an exclusion in the `import.meta.glob` in `main.ts`). It was cropped tighter and given a rounded-square silhouette so it stays readable at 16-32 px, saved as `src-tauri/icons/app-icon-source.png` (1024x1024), and expanded with `npx tauri icon src-tauri/icons/app-icon-source.png` into everything in `src-tauri/icons/` (the `.ico` holds 16-256 px). The `android/` and `ios/` sets that command also creates are deleted because Leo is Windows-only. Tauri uses these icons for the installer, the exe, the taskbar and the window.

### Silent self-update (`updater.rs`, plugin `tauri-plugin-updater`)
At every launch of a **release** build (never in `tauri dev`), a background task asks `https://github.com/Priyanshu-Madhup/Leo-AI/releases/latest/download/latest.json` whether a newer version exists (15 s timeout; failures are only logged). If so it emits `app://updating` (the UI shows "Updating Leo…"), downloads the signed installer, runs it quietly (`plugins.updater.windows.installMode: "quiet"`), and restarts the app. Updates are verified against the public key in `tauri.conf.json` (`plugins.updater.pubkey`). The matching **private key** lives outside the repo (`%USERPROFILE%\.tauri\leo-updater.key`) and in the GitHub secret `TAURI_SIGNING_PRIVATE_KEY`. **If that key is lost, installed apps can never update again** (they would need a new manual install with a new public key).

### Release pipeline (`.github/workflows/release.yml`)
Trigger: every push to `main` (and manual dispatch). The workflow reads `version` from `src-tauri/tauri.conf.json`; **if a tag `v<version>` already exists it stops**, so only a version bump produces a release. Otherwise it: sets up Node/Rust, downloads **uv** into `src-tauri/resources/uv.exe`, runs `npm ci`, and runs `tauri-apps/tauri-action`, which builds the installer, signs the update, creates the GitHub release `v<version>` and uploads the installer, the `.sig` and `latest.json`.

**To ship a new version:** (1) add an entry at the top of `RELEASES` in `src/changelog.ts` (features only, section 22); (2) raise the version in `src-tauri/tauri.conf.json`, `package.json`, `package-lock.json` (lines 3 and 9) and `src-tauri/Cargo.toml` (`Cargo.lock` follows on the next build); (3) run `npx tsc --noEmit`, `cargo test` **and `npm run build`** (the real production build: `tsc` does not check CSS and the dev server does not minify, so a stray `}` in the stylesheet only fails here and in the release workflow); (4) commit and push to `main`. The workflow then builds and publishes the release.

GitHub repository secrets used: `TAURI_SIGNING_PRIVATE_KEY` (required), `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (empty if none), `LEO_GOOGLE_CLIENT_ID` and `LEO_GOOGLE_CLIENT_SECRET` (optional).

### What ships so users install nothing else
- **uv** is bundled as a resource (`src-tauri/resources/uv.exe`, added by CI; git-ignored). `mcp.rs` (`bundled_uv`) runs `uvx` commands as `uv.exe tool run ...` from the install folder; in development it falls back to `uvx` on the PATH. uv downloads Python and the Google server package itself on first use.
- **Google sign-in client**: the Desktop OAuth client ID/secret are compiled in from the two secrets above (`option_env!("LEO_GOOGLE_CLIENT_ID")` / `..._SECRET`), never stored in the repository. On first launch, if `%APPDATA%\com.priyanshu-madhup.siri-orb\mcp.json` does not exist, `mcp::ensure_default_config` writes the standard Google server config (with an empty `user_google_email`). An existing file is never overwritten; to regenerate defaults after a release that changes them, delete `mcp.json`. For installed apps the client secret is not truly secret (Google treats desktop-app secrets as public); do not reuse that client for anything server-side.
- The user then only needs: an OpenRouter key + model, and (for Google) their email; Google asks them to sign in the first time.

### Things to know
- Windows only (x64). SmartScreen may warn on the first run because the installer is not code-signed with a purchased certificate; users click "More info -> Run anyway".
- The Google app being "In production" but **unverified** means the "Google hasn't verified this app" screen and a ~100-user cap until verification.
- `tauri dev` never self-updates and never reads the bundled uv.

---

## 17. Additions since 2.1.0 (summary)

- **Global shortcut** (Settings → Shortcut): `set_shortcut` registers one system-wide key combination (stored as `leo.shortcut`). Pressing it shows Leo and toggles between the orb widget and the full chat (event `shortcut://pressed`).
- **Streaming**: `openrouter::post_chat_stream` reads the SSE stream; for `utility`/`google` routes `run_agent` emits `delta` events and the frontend draws the reply live. Plan jobs are not streamed.
- **Prompt caching**: `openrouter::cache_system_prompt` marks system prompts `cache_control: ephemeral` (Qwen needs this). `LEO_TRACE=1` prints cached tokens.
- **Chat summary** (`summary.rs`): from 10 messages on, older turns are folded into a rolling summary (≤1000 words); the model sees summary + last exchange + new message. Cleared by New chat.
- **Steps summary** (per request, `Ctx.steps_summary`): the tool calls already made, handed to each plan step so work is not repeated. Separate from the chat summary. Today's date is in every agent's prompt.
- **Planner**: broad/vague/time-sensitive research starts with a `scout` step; the plan is always reviewed after it. Utility research steps are not retried. Hard limits per request: 5 web searches, 4 page reads. Tavily search uses `advanced` depth.
- **Formatting**: Docs are created from Markdown through `import_to_google_doc`; `update_paragraph_style`, `insert_doc_elements`, `format_sheet_range`, `get_spreadsheet_info` and `batch_update_presentation` are exposed (34 Google tools). Existing `mcp.json` files must list the new tools (or be deleted to regenerate).
- **Animations** (`space.ts`): on a normal launch the orb just floats up from the bottom (CSS only, no stars); the starfield is only for updates: during an update a 15-second flight through space plays (the updater waits that long before installing, then the app restarts into the new version). A minimised widget opens to the full window first. Dev preview: Ctrl+Shift+U.
- **Updates** (Settings → Updates): shows the installed version and a "Check for updates" button (`check_for_updates`). The updater now writes every step (check, download, install, errors) to `updater.log` in `%APPDATA%\com.priyanshu-madhup.siri-orb\`; read it when an update does not arrive.
- **First launch of a new install**: the space flight plays once as "Setting up Leo" (flag `leo.setupShown` in local storage; delete it to see it again), then the orb rises and, without keys, the Settings welcome opens.
- **Window animations**: minimise/open are screen-style sequences now (section 23); the first version of the window glide described here was replaced.
- **Streaming typer** (`createStreamTyper` in `typewriter.ts`): streamed text is queued and typed character by character (about 110 chars/s, catching up so it never lags more than about 1.4 s).
- **mcp.json upgrades**: on every launch `add_missing_tools` adds any Google tool from `DEFAULT_GOOGLE_TOOLS` that an older `mcp.json` lacks (custom entries are kept), so installs created by older versions get new tools after an update.
- **Update check retries**: each check waits up to 30 s and is tried up to 3 times; every failed attempt is written to `updater.log`.
- **Google not connected**: when Google cannot be used (not set up, starting, no email, or failed) the assistant is told why and what to tell the user (`McpManager::google_note`), instead of inventing a reason.

---

## 18. Seeing the screen (`vision.rs`)

- Every agent has **`look_at_screen { question }`**. The agent puts exactly what it wants to know in `question`; it gets back a detailed written description, never pixels.
- Flow: Rust emits `screen://prepare`; the frontend shrinks to the orb **without animation** (`setMode("widget", true)`) and calls `screen_prepared` (Rust waits at most 3 s, then captures anyway); `xcap` captures the **primary monitor into memory**; the image is shrunk to ≤1600 px on its long side, encoded as JPEG (quality 80), turned into a base64 data URL and sent to the **main model** through OpenRouter with an analyst system prompt; the model's description (≤1800 tokens) is the tool result. Then Rust emits `screen://done` and the frontend reopens the chat (fast path). The orb widget can appear in a corner of the picture.
- **Nothing is written to disk**: the bytes live only for that one request and are dropped afterwards. The image does leave the machine (OpenRouter and the model provider).
- The call goes through `openrouter::quick_chat` (reasoning off, then a bigger budget): reasoning models otherwise spend the whole budget on hidden thinking and return nothing, which showed as "The screenshot could not be read".
- The main model must accept images; otherwise the error says to pick another model in settings. The result counts as untrusted content (text on the screen is data, not instructions). Tool row: "Looking at your screen" (eye icon).

## 19. Shared session facts and tool access (`session.rs`)

- `SessionInfo` (one per app run) stores the **clock** (the moment it was first read; the time then keeps running from it) and the **location** (city, region, country, time zone, looked up from the IP address through ipwho.is, so that service sees the IP; stored after the first lookup).
- `current_datetime` and `get_location` read this store; the first agent to need the location looks it up and every other agent gets the stored value. Each agent's system prompt is rebuilt **every round** with a note of what is known ("Today is …; the user's location is …, do not call get_location" or "not known yet, call it once"), so a lookup by one agent shows up in the others at once.
- Tool access: every agent has `web_search`, `current_datetime`, `get_location`, `look_at_screen`, `ask_user`, `recall_memory`, `remember`. Only the utility agent has `fetch_page`, `open_url`, `open_app`. Search limits (5 searches, 4 page reads per request) are shared across all agents.

## 20. Chat history (SQLite, `history.rs`) and the sidebar

- **Storage**: one SQLite file, `%APPDATA%\com.priyanshu-madhup.siri-orb\leo.db` (`rusqlite`, bundled, opened lazily). Tables: `conversations(id, title, created_at, updated_at, summary, folded, steps_summary)` and `messages(conversation_id, role, content, created_at)` with cascade delete. A database error is logged and never stops a reply.
- **What is saved and when**: the chat row is created with the first message; messages (the user's text and Leo's final reply) are saved after each successful reply; **each new context summary** (`summary.rs`) is written to `summary` and `folded` (how many of the oldest messages it covers) **the moment it is created**; **each tool call** appends to the **steps summary**, which is written to `steps_summary` the moment the line is created (last 30 lines).
- **What is loaded when**: `history_open(id)` restores the on-screen messages, the in-memory history (messages after `folded`), the context summary and the folded count; the next request of that chat seeds its steps summary from the saved row, so plan steps see what was already done (the plan-step wording says to build on it and not redo it unless the user asks again).
- **Names**: right after the first message of a new chat, `history::name_chat` asks the model (in the background, same model) for a 2–5 word title in the message's language and stores it; the event `history://titled` refreshes the sidebar. Until then the chat is named after the start of the message. If the call fails the placeholder stays.
- **Sidebar** (clock button, full mode only): slides in from the left (`side-in`) and out (`side-out`, 240 ms); lists chats newest first with the open one highlighted; clicking a chat opens it; each chat has its own **trash button** (first click turns it into "Delete?", second click deletes; deleting the open chat clears the screen); there is **no "delete all"**. Esc, ×, or a click on the dimmed area closes it.
- **Search**: the magnifier in the sidebar header opens a search box; typing (150 ms debounce) calls `history_search(query)`, which matches the chat name or any message, case-insensitively, with `%`/`_` taken literally (`search_chats`, unit-tested). Esc clears the search, then closes the box, then the sidebar; opening the sidebar starts without a search.
- The top-left of the window holds the history button (`#topbar-left`); the old "Ready" status text and dot were removed.
- Commands: `history_list`, `history_search`, `history_current`, `history_open`, `history_delete`; event `history://titled`. Unit tests cover the schema, cascade, the live-history calculation and title cleaning.

## 21. Google Docs behaviour (`agent.rs`, `agents.rs`)

- **Approval once per document**: after the user approves a Docs write (create, or first edit) in a request, further edits to the **same document id** (`modify_doc_text`, `update_paragraph_style`, `insert_doc_elements`) in that request do not ask again. The id comes from the `document_id` argument of an edit or from the link / `ID:` in a create result. Scope: that request and that document only.
- **No copies**: a create (`create_doc`, `import_to_google_doc`) with the same title as one already created in the request is refused with the existing id (the agent edits or links it).
- **No unfinished text**: a Docs write whose text ends with "…" or "..." is refused before any approval card, with an instruction to write the complete part (a half-finished first part such as "…the European …" had been left in a document).
- **Prompt rules (Docs agent)**: plan the section list first, create with the first sections, then add every remaining section in its own call at the end of the document, never reply after only the first part, never read the document back just to check, never ask the user about indexes or spaces. Keep each call to about 1,500 words (`MAX_OUTPUT_TOKENS` is 4096).
- "Word doc" requests become Google Docs (Leo has no Word tools). The request time limit is 10 minutes.

## 22. What's new in the app, and the release rule

- After an update a panel (`#whatsnew`) lists the new **features** once (up to the last 3 releases, newest first) and always ends with one general line, **"Bug fixes and improvements"**. Bug fixes are **never itemised**.
- Entries live in `src/changelog.ts` (`RELEASES`, newest first, plain-language feature lines). **Every release must add one** (the release steps are in section 16).
- Shown in the full window (a minimised orb waits until it opens, about 0.9 s after); a fresh install gets none; installs from before versions were tracked count as 2.2.8; Settings → Updates has a "What's new" link that reopens it. The last version shown is stored as `leo.lastVersion`.

## 23. Window animations (CSS in `styles.css`, sequencing in `main.ts`, flights in `lib.rs`)

**Idle orb** (`orb.ts`): a `uCalm` uniform (1 when idle, fading to 0 when active or hovered) adds a slow drift of the whole orb, deeper two-beat breathing, a wandering highlight, and slightly stronger idle ripples.

**Minimise** (`playMinimize`, then `setMode`) is **the exact reverse of Open**: the same CSS animations (same keyframes, durations and easing) run with `animation-direction: reverse`, in the opposite order. 1. `sinking`: the end of the opening backwards: the interface fades out (`ui-in` 0.9 s reversed) and the big orb sinks (`orb-rise` 2.1 s reversed, 50 ms offset), 2.15 s in all (not scaled by SLOW, like the opening). 2. `collapsing`: the blur goes off (`glass_off`, as `glass_on` came last in the opening) and the window closes to a line and then a point (`crt-on` reversed: the vertical part first, then the widening). 3. `shrink_to_orb_window` (Rust, one `SetWindowPos`) turns the window into the small orb window around that same point; the page switches to the widget layout; the point lights up (`dot-in`: `dot-out-small` reversed). 4. `fly_to_orb` carries the small window back to the orb's saved spot (the reverse of `fly_to_center`). 5. `dot-unshine`: the flare calms down (`dot-shine-small` reversed). 6. `unimploding`: the point grows into the orb (`orb-implode` and `dot-appear` reversed). Then `set_mode("widget")` finalises. The orb-size transition is off during the sequence. **The minimise is 25% shorter than the opening it mirrors**: every duration in it is multiplied by 0.75 (`--mfast` in `styles.css`, `MFAST` in `main.ts`, `MINIMISE_SPEED` in `lib.rs` for the flight), so it is still an exact reverse, just played faster (about 3.4 s in all instead of 4.5 s). Change those three together. This was checked by pausing the opening's orb and window animations at one time and the minimise's at the mirrored time: the drawn values are identical.

**Open** (`playMaximize`): the mirror image. `imploding`: the orb shrinks into a bright point (`orb-implode`; in the 120×120 orb window the point gets a tighter glow, `dot-shine-small`, because a bigger bloom is cut off by the window edge and shows as a square). `fly_to_center`: first saves the orb's own spot and marks the window as "not the orb" (`FULL_VIEW` true) so the flight is not recorded as the user dragging the orb, then carries the point to the middle of the monitor. `expanding` + `set_mode("full", quiet: true)`: the window is resized and centred on that monitor in a single `SetWindowPos` call with no blur yet. `crt-on`: the point widens to a line (0.27 s) and the line opens to the full window (0.33 s × 1.12, the vertical part is 12% slower), the line at 42.21% of 0.6396 s. Then `glass_on` and **`startIntro()`**: the window has its full size and the big orb floats up from the bottom (`orb-rise`), after which the top bar and chat fade in.

**Fast path and limits**: `setMode(next, true)` skips all of this (update flight, screenshots). Users with "reduce motion" skip it too. A `minimizing` flag ignores new mode changes while a sequence runs. The orb's centre inside the 120×120 widget window is (60, 60) (`ORB_CENTER_IN_WIDGET` in `lib.rs`, the `#flash` position in `styles.css`); change both if the widget layout changes.

**Speed**: one factor, **1.15** (15% slower than the base timings), in three places that must match: `--slow` in `styles.css`, `SLOW` in `main.ts` and `FLIGHT_SECONDS` in `lib.rs`. The JS wait constants (`SINK_MS`, `COLLAPSE_MS`, `SHINE_MS`, `LAND_MS`, `EMERGE_MS`, `IMPLODE_MS`, `CRT_ON_MS`) must match their CSS animation durations.

**Chats sidebar**: slides in (`side-in`) and out (`side-out`, `closing` class, 240 ms).

## 24. Profile and personal greetings

- **Storage**: the `profile` table in `leo.db` (`id` fixed to 1, so at most one row; `name`, `dob` as `YYYY-MM-DD`, `location`, `occupation`, `interests`). The table is created by the schema that runs every time the database opens, so **every existing user gets it on update, empty**. `profile.rs` validates and tidies input (length limits, single-line text, a real date of birth between 1900 and today). Commands: `profile_get`, `profile_save`.
- **What uses it**: (1) the greeting on the empty chat screen (`src/greeting.ts`): needs a name, uses the first name, the time of day on the computer, the day of the week and the birthday ("Hey Priyanshu, night owl today?" at 1 am, "Good afternoon Priyanshu, how are you?", birthday wishes, Monday/Friday/weekend variants; the variant is picked once per session; without a name the plain "What can I do for you?" stays); (2) the agents' prompts (`session.rs` `prompt_note`): name, occupation, interests; (3) the location: a profile location **replaces the IP-based lookup** (and the IP lookup returns if it is cleared). **The date of birth never leaves the device**: it is only used for the birthday greeting (a test checks it is not in the prompt).
- **UI**: Settings has a Profile row at the top with a "Customise profile" button. It opens a **second tab in the same window** (`#settings[data-pane="profile"]`, a back arrow returns to the main settings) with name, date of birth, location, what you do and interests. Fields are optional and the hints say what is shared with the AI model and what is not.
- **Asking existing users**: when the profile is empty, Leo is set up (key and model present), no other panel is open and `leo.profilePrompted` is not set, a one-time "Make Leo yours" prompt appears (after the What's new panel when there is one, shortly after start-up otherwise, and after closing Settings for a first-time set-up). "Add my details" opens the profile tab; "Not now" dismisses it for good (the flag is set when it is shown, so it never nags). The profile stays reachable from Settings.

## 25. Version history (high level)

- **3.9.1**: the voice keeps one steady style for every spoken piece (section 26).
- **3.9.0**: memory now runs on this device (section 10); no memory key needed, one switch in Settings.
- **3.8.4**: chat search in the sidebar (section 20), history button moved to the top-left (the status text was removed), scrolling prompt markers, new Google Docs writing flow (section 31).
- **3.8.3**: scroll-down arrow, prompt navigator (section 30), smooth multi-line message bar, orb ripple rings removed.
- **3.8.2**: calendar approval can be turned off (section 29); the voice no longer reads emoji or icon names.
- **3.8.1**: guaranteed spoken narration of tool steps (end of section 27).
- **3.8.0**: voice (section 26), Leo narrates what it is doing (27), image attachments (28).
- **3.7.0**: weather card, rounded widgets with icons, interactive graphs.
- **3.6.0**: minimise 25% shorter (still the exact reverse of open); a "no" is remembered for the request and failing tools are not retried endlessly; lists and notes are saved through Sheets/Docs.
- **3.5.0**: smaller orb widget window (120×120), no text in the widget, ripple rings while working, minimise as the exact reverse of open.
- **3.4.0**: profile (name, birthday, location, occupation, interests) in a second Settings tab, a one-time prompt for existing users, personal time-aware greetings, the profile used in the agents' prompts.
- **3.3.0**: screen-style minimise/open animations; Chats sidebar that slides in/out, delete per chat, model-written chat names; fixes (square glow on the orb point, unfinished Docs text).
- **3.2.0**: What's new panel; smoother minimise; idle orb motion.
- **3.1.0**: SQLite chat history; toolbar buttons shown only in the right mode; no duplicate Google Docs; 10-minute request limit.
- **3.0.0**: screen vision for all agents; shared date/time/location; web search for all agents; one Docs approval per document.
- **2.2.x and earlier**: see section 17.

### The orb widget window

- The widget window is **120×120** (it was 160×150): the orb canvas is 110 px (unchanged) plus a 5 px margin, so far less of the screen is covered by an invisible square. `WIDGET_SIZE` and `ORB_CENTER_IN_WIDGET` (60, 60) in `lib.rs`, the `#flash` position and the 5 px `#orb-wrap` margin in `styles.css`, and `minWidth`/`minHeight` (100) in `tauri.conf.json` must agree (the old 160×150 minimum would have stopped the window from shrinking).
- A saved orb spot from the old window is moved once (`"v": 2` in `widget-position.json`) by the difference between the old and new orb centres, so the orb stays exactly where it was on screen.
- **No text in the orb widget**: tool captions are not shown; the orb's own animation says Leo is working. The CSS ripple rings that used to leave the orb were removed (the orb's own surface ripple in `orb.ts` stays).

## 26. Voice (talk to Leo) — `src/voice/`, `src/voiceControl.ts`

Voice is an **input/output layer around the existing text path**. There is one brain and one conversation: a spoken turn goes through `sendMessage()` exactly like a typed one, and Leo's streamed reply is spoken as it arrives. Rust, the agents and the chat history are untouched. Turn it on with the mic button in the composer (a mute button appears next to it).

**Pipeline:** microphone (opened once, kept open) → Silero VAD → Whisper (partials while speaking, final at the end) → `TurnManager` (end-of-turn) → `sendMessage` → Leo's `delta` events → `SentenceChunker` → `speechTextNormalizer` (no markdown, code skipped) → Kokoro TTS → `AudioPlayer` (gapless, epoch-based) → speaker. The same `delta` stream still feeds the typed chat text.

| File | Job |
|---|---|
| `voice/runtime.ts` | `VoiceRuntime`: the voice session, no DOM. Owns the state machine, barge-in, turn handling, the reply-to-speech pipeline, metrics. Talks to Leo only through `submit(text)` and `cancelResponse()`. Events: `phase`, `speechStart`, `partialTranscript`, `finalTranscript`, `leoText`, `bargeIn`, `audioStart`, `audioEnd`, `progress`, `error`. |
| `voice/stateMachine.ts` | `VoiceState`: idle, loading, listening, user_speaking, thinking, speaking, interrupted, error; refuses impossible moves. |
| `voice/audioPlayer.ts` | One persistent speaker path. Chunks scheduled back to back (`nextAt`); every chunk has an **epoch**, `flush(epoch)` stops everything and rejects older audio. Output goes AudioContext → MediaStreamDestination → hidden `<audio>` so the browser's echo canceller can see it. `level()`/`bands()` read the real output (the orb follows it). |
| `voice/vad.ts` | Silero v5 through `@ricky0123/vad-web`. Mic requested with echo cancellation, noise suppression, auto gain; reconnects if the mic vanishes. Model/worklet from `public/vad/` (copied by `scripts/copy-voice-assets.mjs` before dev and build; git-ignored); the ONNX runtime is a bundled `?url` asset. |
| `voice/stt.ts`, `stt.worker.ts` | Whisper (`onnx-community/whisper-base.en`) in a worker, WebGPU with wasm fallback. One request at a time; a newer partial replaces a waiting one; finals go first. Partials are throttled so previews never keep the worker busy. |
| `voice/tts.ts`, `tts.worker.ts` | Kokoro (`Kokoro-82M-v1.0-ONNX`, voice `af_heart`, key `leo.voice.name`) in a worker, WebGPU fp32 with wasm q8 fallback. Yields PCM per piece; `cancel()` ends running work. **Steady voice:** kokoro-js picks the voice style from the token count of each piece, so short pieces sounded like another voice; the worker overrides `generate_from_ids` to always use the style for `STYLE_TOKENS` (50) tokens. **kokoro-js only ends a stream when its splitter is closed** (`closedText()` does this); passing a plain string hangs. |
| `voice/sentenceChunker.ts` | Streaming sentences: no abbreviation/decimal/list-number splits, fenced code dropped, long run-ons split at a comma, the **first chunk may end at a comma** (about 22 characters) so speech starts sooner. |
| `voice/speechText.ts` | Markdown to speakable text ("1." becomes "First,"). The chat keeps the original. |
| `voice/turnManager.ts` | `TurnManager` interface + heuristic: noise words/blank markers are not submitted; waits longer after a comma or dangling word ("and", "the", "um"). Replaceable by a learned model (Smart-Turn) without touching the runtime. |
| `voice/bargeIn.ts` | `BargeInDetector`: needs confident speech (0.7, +0.12 while Leo is loud) for about 260 ms. Constants are starting points to tune on real hardware. |
| `voice/metrics.ts` | Per-turn T1 to T6 timings; in dev `window.__leoVoice.metrics.history` and a console line per turn. |
| `voiceControl.ts` | The DOM side: mic/mute buttons, `#voice-line` (listening, partial text, loading percent), orb state and level. `main.ts` has small hooks: `voice.runtime.beginResponse/feedLeoText/resetLeoText/endLeoText/failResponse` in `sendMessage` and the `delta` handler, `say()` for question/approval cards, `stopSpeaking()` in `clearChat`, `deltasOpen` so late text of a cancelled reply is ignored. |

**Barge-in:** while Leo is speaking or thinking, sustained user speech calls `interrupt()`: new epoch, player flushed, queued speech and synthesis dropped, `cancelResponse()` (which is `llm.cancel()` plus UI cleanup, skipped while a question card is waiting), then the speech is captured and sent as the next turn of the same chat. Sound that is not confirmed speech (echo, clicks) is discarded without effect.

**Tests:** `npm test` (vitest, `src/voice/__tests__`): chunker, normalizer, audio player (fake AudioContext), state machine, turn manager, barge-in detector, and the runtime end to end with fake engines (barge-in, no old audio afterwards, joined turns, error handling). `npm run build` also bundles the workers (`worker.format: "es"` in `vite.config.ts`).

**Measured on this PC (Intel Gen12 iGPU, 16 threads), real engines through a synthetic microphone:** the whole scenario works (speech detected, transcribed correctly, Leo cancelled and the interruption answered; flush 250 ms after speech began). But Kokoro needs about 4.5 s per sentence on WebGPU fp32 (RTF about 0.9; q4f16 the same; wasm q8 RTF 11), Whisper base.en 2.6–2.9 s for a 4 s clip (tiny.en 1.6–1.8 s), so first audio comes roughly 8–12 s after the user stops. This is the hardware ceiling, not the pipeline; a machine with a discrete GPU should be several times faster. The user chose to keep Kokoro. Options if it must be faster: `whisper-tiny.en` (one line in `stt.worker.ts`), a built-in Windows voice behind the same `TTS` interface (not built), a cloud voice (not built). First use downloads about 400 MB of models (cached afterwards); warm-up takes 20–35 s.

**Not verified:** the microphone in the Tauri window (WebView2 permission prompt), and echo cancellation with a real speaker and microphone (the test used a virtual microphone, so Leo's own voice was never in the input). Test both on the real app before relying on barge-in with speakers. **Not built:** Smart-Turn model, voiceprint/addressee logic, voice settings UI (voice name is a local-storage key), push-to-talk, a What's-new entry (no release was made).

**Dev note:** `node_modules` here is a junction to `C:\Users\Priyanshu Madhup\.node-modules\siri-orb` because the P: drive ran out of space installing the ONNX packages (the same trick as the Rust build cache).

## 27. Leo talks while it works (narration)

- **Direct runs** (utility/google routes): the `NARRATE` prompt (`agents.rs`, only for the Utility and Google agents) tells Leo to write one short sentence before a tool that takes a moment ("Sure, let me look up Elon Musk online.") and a brief word between steps. That text is **kept** (it used to be dropped by a `delta_reset` event, which no longer exists): the frontend finishes the bubble when the tool row appears (`tool_start`), shows the thinking dots again (`resumeWorking`), and the next text starts a new bubble. Quick lookups (date, location, memory) are not narrated; the final answer must not repeat the lines.
- **Plans**: each planned step has a `say` field (written by the planner and the plan reviser: one short friendly sentence, no tool names). `planner::run_job` emits it as the `say` event just before the step runs (not on retries); the frontend shows it as its own message. Plan steps themselves are not streamed.
- **Voice**: both kinds are spoken. `VoiceRuntime.flushLeoText()` speaks the text so far when a tool starts (a sentence end needs one more character to be recognised, so it would otherwise wait).
- The conversation history still stores only the user's messages and Leo's final replies; the narration lines are not saved with the chat.

## 28. Attaching images

- **UI**: a paperclip in the composer, pasting a picture into the box, or dropping files anywhere on the window (`dragDropEnabled: false` in `tauri.conf.json` so the page receives the drop). Up to 6 images; thumbnails with a remove button sit above the box; a message may be images only. `src/attachments.ts` (`AttachmentTray`, `prepareImage`).
- **Any format**: each file is decoded by the window's engine (`createImageBitmap`, or an `<img>` for SVG), scaled to at most 2048 px on the long side and re-encoded as JPEG (white behind transparency), so the model always gets a format it accepts. PNG, JPEG, GIF (first frame), WebP, AVIF, BMP, SVG and ICO work. **HEIC/HEIF and TIFF usually cannot be decoded by WebView2** and show "Couldn't read ... Try saving it as PNG or JPEG".
- **Backend**: `agent_run` takes `images: Option<Vec<String>>` (data URLs; at most 6, 8 MB each, validated in `clean_images`). `ChatMessage.images` is skipped by serde and `ChatMessage` serialises such a message as OpenAI multimodal content (text part + `image_url` parts), so every agent loop sends them unchanged. A message with images skips the router and goes straight to the Google agent (or the utility agent if Google is not connected), because plan steps pass text only.
- **Memory of images**: only the newest 2 messages with images keep them in the conversation sent to the model (`drop_old_images`); older ones are replaced by a note. Images are never saved: the chat history stores the text plus "(attached N images)", so a reopened chat shows no pictures.
- The main model must accept images (same requirement as `look_at_screen`); otherwise the error gets a hint to pick another model.

**Guaranteed spoken narration (added after 3.8.0):** the prompt rule alone was unreliable (the model often calls a tool with no lead-in). In `run_agent`, when a round at depth 0 streams no text before its tool calls, `narration_line()` builds a line from the tool's plain-language title ("Sure, I'm checking the weather for Bengaluru.") and emits a `narrate` event. It is **voice only** (the tool row on screen says the same), skips quiet lookups (date, location, memory, questions) and tools that need an approval card. The frontend passes it to `VoiceRuntime.narrate()`, which speaks it without counting as the reply, so a plan's whole final answer is still spoken after the per-step `say` lines (earlier those used `feedLeoText`, which would have suppressed the final answer). Speech still waits for Kokoro, so on slow hardware a short tool may finish before its line is heard.

## 29. Relaxing the calendar approval, and what the voice never reads

- **Calendar without asking (`prefs.rs`)**: off by default. Settings has a Permissions switch ("Don't ask before adding or changing my calendar events", stored as `leo.autoApproveCalendar`, sent to Rust at every start with `set_calendar_auto_approve`). The user can also ask Leo in chat: the built-in tool `set_calendar_auto_approve { enabled }` (Utility and Google agents only) **always shows an approval card**, then sets the flag and emits `prefs://calendar` so the switch follows. It covers ONLY `google__manage_event` with action create or update and **no attendees**; deleting an event, rsvp, and any event that invites other people still ask (`is_plain_event_write`, tested). Remembering the wish in memory does not change the app: the tool description tells the model so.
- **Speech text (`speechText.ts`)**: emoji and symbols are removed by Unicode property (`Extended_Pictographic`, `Emoji_Presentation`, any `\p{So}`), so nothing is read as its name ("alarm clock"); Iconify names (`meteocons:rain-fill`), `:shortcodes:` and stray JSON lines are dropped; degrees are spoken ("25 degrees Celsius").

## 30. Scroll-down arrow and prompt navigator (`main.ts`, `styles.css`)

- **Scroll-down arrow** (`#scroll-down`): a round button at the bottom middle of the chat, just above the composer. It shows when the chat is more than 80 px from the end and scrolls smoothly to the bottom.
- **Prompt navigator** (`#chat-nav`): from the 3rd user prompt on, a column of short lines on the right edge, one per user prompt, clear of the scrollbar. Hovering one magnifies it 2x and shows the prompt in a tooltip (one shared element, so the scrolling column never clips it); clicking scrolls to it; the line for the prompt in view is brighter. Up to 8 lines show; beyond that the column itself scrolls under the pointer (no visible scrollbar), and the top/bottom lines are dimmed while more lines lie beyond them. Rebuilt from the `.msg.user` elements by a MutationObserver, so it follows New chat and reopened chats.

## 31. Writing new Google Docs (`agent.rs`, `agents.rs`, `tools.rs`)

- A new document is written with the built-in tools `doc_draft_add { markdown }` (one call per part, about 1,200 words, no approval card, kept in `Ctx.doc_draft`) and then created ONCE with `doc_draft_publish { title }`, which runs `google__import_to_google_doc` (source_format `md`) through the normal approval card, duplicate-title check and failure counting. The old way (first part, then `modify_doc_text` appends) left raw Markdown and index errors after the first page; modify calls are now only for existing documents. A failed publish keeps the draft so it can be retried.
- `clean_markdown` runs on every import (draft or direct): strips a wrapping code fence, turns literal `
` into line breaks, and puts blank lines around headings, lists and tables (without them Drive leaves the symbols as text). Unit-tested.
- Draft parts ending in an ellipsis are refused like other Docs writes. The agent loop limit is 12 rounds (`MAX_ITERATIONS`) so a long document fits.
