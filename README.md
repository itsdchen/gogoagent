# gogoagent

gogoagent helps you run and organize Claude Code, Codex, and Antigravity CLI workflows, see
which agents need input, share useful memories between them, and pick up old
workstreams where you left off.

![gogoagent showing a Claude terminal waiting for input](./docs/screenshots/overview.png)

*Shown with generated repositories, transcripts, and terminal output. See the
[safe capture workflow](./docs/screenshots/README.md).*

## What it does

gogoagent groups related sessions and terminals into workstreams, so old work
doesn't disappear into a pile of terminal tabs. From a workstream, you can:

- Read a clean timeline of messages, tool calls, and touched files instead of
  scrolling through raw terminal output.
- See each workstream once in the desktop sidebar. A green dot means a live
  agent or shell, amber means it needs input, and gray means inactive. Hover
  over an amber dot to preview the question when available, or click the dot
  to open the waiting terminal.
- Click a workstream title to rename it. Open **…** in the header to view
  the transcript, copy context, focus the terminal, or archive the workstream.
- Open **…** beside **Workstreams** to improve names or turn automatic document
  updates on or off for all workstreams. The sidebar leaves out the `main`
  branch. The full branch name stays in the workstream header.
- Keep a durable goal, current state, blocker, next action, and last
  verification handoff on each workstream. The desktop brief distinguishes
  saved notes from recent transcript evidence and flags newer activity.
- Keep a working document for each workstream with an overview, current status,
  findings, decisions, open questions, next steps, and source sessions. Edit it
  directly, draft an update on demand, or let gogoagent automatically update
  working documents after sustained active work and output (auto-saves untouched
  docs and stages a review banner if you have edited the article manually).
- Open **Overview** with a readable reference article first, followed by a
  catch-up summary. The article has a table of contents and source links. An
  empty article stays compact until you draft or edit it. Agent handoff notes
  are collapsed below the article and show only fields you saved. Use the
  separate chat to ask about the workstream or review a proposed edit beside
  the current text. Reader, Activity, and Terminal have their own tabs.
- In **Terminal**, the **HUD** shows the goal and recent milestones. Expand a
  milestone to see recorded actions, file changes, and checks immediately.
  **Ask** starts a separate read-only Codex call using the selected milestone
  and workstream history. It leaves the running agent alone. Follow-up questions
  stay with that milestone while you have the workstream open.
- Read workspace files and agent docs in the read-only **Reader** tab (open via
  `Ctrl/Cmd+Shift+L`, recent docs list, **Open file by path**, or right-clicking
  a selected path in a terminal). Markdown renders with clickable links,
  code-block Copy buttons, and highlight/section actions to clip to Notes, send
  to a running agent, or spawn a linked workstream. HTML files open in an
  isolated preview sandbox (`Preview HTML` / `View source`, with scripts
  disabled by default in an opaque origin with network access blocked, and a
  toolbar toggle to allow inline scripts). Keep useful files in **Files to read**
  (synced through the sidecar). The reader can read files in the workstream
  directory, AGY document files for AGY workstreams, and copied handoff files.
- Jot notes and clip passages from Reader or Terminal in the persistent
  workstream **Scratchpad** drawer (`Ctrl/Cmd+Shift+N`), then send unchecked
  items (`- [ ]` → `- [x]`) together as grouped feedback to an agent. Scratchpad
  notes sync through the sidecar across attached machines.
- Work from a persistent remote desktop (e.g. a home workstation) over SSH with
  `./remote_start.sh` or the footer **Host** switcher, and migrate existing
  projects to it by right-clicking a local workstream and choosing **Move to desktop**.
- Press Ctrl/Cmd+Shift+P to search workstreams. The picker and sidebar put
  live workstreams ahead of inactive ones. Pins come first within each group.
  Other live workstreams appear newest first by the time their first terminal
  opened. Output and prompts leave that order in place until the last terminal
  exits. Other inactive workstreams follow in order of last activity. Use Alt+P
  in the picker to toggle a pin and Alt+↑/↓ or the sidebar arrows to move it
  within its group. Pin order syncs through the sidecar.
- Press Ctrl/Cmd+Shift+L to switch between **Overview**, **Terminal**, **Reader**,
  **Activity**, individual terminals, and files in the current workstream.
  The desktop remembers your scroll position per workstream and tab while
  the window is open. The last open tab for each workstream stays on this
  desktop. Both pickers work while a terminal has focus. Use the arrow keys
  and Enter to select an item. Press F1 for help.
- Catch up from a short **Since your last visit** list of current attention,
  saved updates, and recent source-linked activity. Subtle color markers identify
  each kind of item; Activity holds the longer history.
- Choose Dark, Light, or System appearance in desktop Settings. The terminal
  keeps its dark palette for readable agent output.
- Queue follow-up investigations from Overview. Starting one creates a linked
  child workstream and pastes its question into an agent terminal for review.
  Findings in the child article can be proposed back to the parent article.
- Carry a short, reviewable memory handoff between Claude Code and Codex
  instead of pasting the whole transcript.
- Return to **Terminal** to resume a saved Claude, Codex, or Antigravity CLI
  conversation. With no tabs open, the latest conversation for each agent
  appears with its title and last activity. Expand **Earlier conversations**
  to choose an older session. With a tab open, select **Resume** beside
  **+ Terminal** for the same list. A terminal log alone cannot restore a
  conversation. The workstream header and Activity also offer resume actions.
- Use **+ Terminal** to start a shell or open an agent. Open **…** next to **End** or
  **Close** to copy the log, review context for pasting, or read the most
  recent document when available.
- Continue a discovered Claude, Codex, or Antigravity CLI session from the paired phone UI after
  reviewing its workstream state and current repository; see shared new-since-
  last-view markers across phone and desktop.

> **Project status:** gogoagent runs from source; there is no installer yet.
> Most development happens on Linux. macOS should work but has had less
> testing.

## Quick start

You need:

- macOS or Linux with Git and Bash
- Node.js 20 or newer
- Corepack

The `claude`, `codex`, and `agy` CLIs are optional. Install the ones you want
gogoagent to launch. Codex is also used for optional naming and lesson
extraction.

Check your setup:

```bash
node --version
corepack --version
```

If Node is installed but Corepack is not, `./start.sh` offers to install it
with npm after asking for permission. To install it yourself instead:

```bash
npm install --global corepack@latest
```

Then clone and launch:

```bash
git clone https://github.com/itsdchen/gogoagent.git
cd gogoagent
./start.sh
```

`./start.sh` installs missing packages, repairs Electron or `node-pty` when
needed, builds the app, starts or reuses the local sidecar, and opens Electron.
The first run needs network access and may take a few minutes.

To check everything without opening the app:

```bash
./start.sh --check
```

If `node-pty` has to build from source, macOS may need Xcode Command Line Tools
(`xcode-select --install`); Linux may need Python and standard C/C++ build
tools.

Existing Claude Code history under `~/.claude`, Codex history under
`~/.codex/sessions`, and resumable Antigravity CLI conversation metadata under
`~/.gemini/antigravity-cli/cache` appear on first launch. An empty list is normal
if there is no history yet. To start new work, open **New workstream**, choose
a directory, select **Claude**, **Codex**, **AGY**, or **Shell**, and press Start.

Antigravity CLI resumes a selected conversation with `agy --conversation <id>`.
gogoagent indexes CLI conversation titles and workspaces, but does not yet read
Antigravity message history into its timeline. Conversations created
in the Antigravity app must first be imported into the CLI using its `/resume`
picker before gogoagent can offer direct resume. A conversation saved in the
CLI's workspace resume map can still be resumed when its title metadata has
not appeared yet; it is shown with a generic title until that metadata arrives.

Memory sharing between Claude Code and Codex is on by default; either direction
can be turned off in Settings.

![gogoagent new-workstream launcher](./docs/screenshots/launcher.png)

## Remote sidecar, local desktop

Use a persistent Linux or macOS machine (such as a home desktop) as your
gogoagent host while running the full Electron window from your laptop. Keep
the same gogoagent source version on both machines and allow SSH port
forwarding on the host.

### 1. Run on your host desktop

Start `./start.sh` once on your desktop. Closing the Electron window leaves the
sidecar and live terminals running in the background. (For a headless server
without Electron, you can also run `corepack pnpm --filter @gogoagent/sidecar start`
in `tmux` — or let `./remote_start.sh` start it automatically via SSH.)

Click **Host** in the bottom-left footer at any time to view the exact
copyable connect command for the current machine.

### 2. Connect from another machine

```bash
# First time (auto-starts remote sidecar if stopped, prompts & saves host if run with no args):
./remote_start.sh user@your-desktop

# After saving a host once (connects with zero flags, or shows a picker if multiple hosts are saved):
./remote_start.sh

# Or connect by saved label / inspect saved hosts:
./remote_start.sh desktop
./remote_start.sh --list
```

`./remote_start.sh` wraps `./start.sh --remote <host> --ensure-sidecar` and
reads saved hosts from `~/.gogoagent/hosts.json` (which you can also manage and
launch from the footer **Host** dialog). The SSH tunnel **auto-reconnects**
after sleep or Wi-Fi drops and refreshes rotated sidecar tokens live. Closing
the remote window ends only the local tunnel; the host sidecar and live
terminals stay running. SSH aliases in `~/.ssh/config` and Tailscale hostnames
or IPs work seamlessly.

Pinned workstreams, scratchpad notes, Files to read, status notes, working
documents, and live terminals all live on the sidecar host and sync
automatically across every attached window. Directory suggestions and
validation use the remote filesystem; the local folder picker is disabled.

### 3. Move a project and its workstreams to your desktop

Install rsync 3.1 or newer on both machines and save the desktop under **Host**.
For Git projects, install Git on both machines to scan and resume transfers.
SSH must work without a password prompt. Use a trusted destination, since the
transfer includes Git history, untracked files, saved notes, linked documents,
recent transcripts and terminal logs. Review files for sensitive content first.

1. Right-click a local workstream or press Shift+F10 on its card. Choose
   **Move to desktop**. The scan stays local. It groups active workstreams
   sharing the same project directory and flags running terminals. Finish
   those sessions and save edits before moving.
2. Choose a desktop and a **new** destination folder. Review the sizes.
   **Code & working files** keeps eligible Git-tracked files and skips likely
   untracked datasets, results and files of 100 MB or more. Open **Review files
   and exclusions** to change those choices. When Git history travels,
   unchecked tracked files appear deleted in the desktop working tree.
   **Include datasets & large files** selects all eligible files.
   If the Git index lists a sensitive path such as `.env`, both options
   pause for confirmation. Continuing leaves that repository’s entire
   `.git` directory on the laptop, including history and staged changes.
   Unstaging alone can leave copies in Git. The scan checks index paths
   and cannot identify every secret in history, stored objects or saved notes.
3. Click **Move to desktop**. Keep the app running while it copies and
   verifies files over SSH. You can hide the dialog and check progress in the
   footer. Retry with the same destination, file choices and unchanged selected
   files. The move reuses its hidden `.gogoagent-move-*` staging folder and
   skips confirmed workstreams. If the app closes before the laptop saves
   its shortcuts, retry the same move to reconnect. Changes to unchecked
   datasets and ordinary Git index refreshes do not prevent recovery.
4. **Open desktop copy** starts a remote window on the imported workstream.
   The local sidebar remembers this shortcut. Right-click to open the local
   copy or change the default back. The copies are independent. Later edits
   stay on the machine where you make them.

Both choices skip common credential files such as `.env`, known caches and
dependency folders such as `node_modules` and `.venv`, other filesystems,
and absolute or escaping symlinks. These filters cannot detect all secrets.
Configure credentials and dependencies on the desktop. The size estimate
covers project files. The workstream handoff below travels separately.
Start fresh agents on the desktop using that context. Live processes stay on
their original host.

### 4. Send context to a project already on the desktop

For an existing checkout, including linked Git worktrees or projects with
submodules, open **…** in the workstream header and choose **Send to remote**
(or run `./remote_copy.sh`):

```bash
# Interactive picker (chooses workstream, saved host, remote repo dir, and optional diff patch):
./remote_copy.sh

# Non-interactive example:
./remote_copy.sh --workstream <id> --host desktop --target-dir ~/code/my-repo --include-patch
```

This exports a portable handoff bundle and imports it into
`~/.gogoagent/handoffs/<id>/` on the remote host:

- `HANDOFF.md` — index of the workstream's goal, state, Overview working
  document, scratchpad notes, git metadata, and links to all copied files.
- `docs/` — linked AGY `.md` / `.html` docs and any external `Files to read`
  notes.
- `transcripts/` — readable Markdown copies of recent session transcripts and
  terminal logs (ANSI stripped).
- `uncommitted.patch` — optional uncommitted local `git diff` (never
  auto-applied silently; review and apply with `git apply`).

The copied workstream appears immediately in the remote sidebar with its
Overview doc, scratchpad, investigations, and Reader files ready. Starting a
fresh **AGY**, **Claude**, or **Codex** terminal on it pre-fills the resume
prompt with the `HANDOFF.md`, `docs/`, and `transcripts/` paths so the agent
can inspect the previous context directly and continue.

Phone access started from a remote-attached window runs on the remote sidecar
host. The phone must be able to reach that host over trusted Wi-Fi or a private
VPN (such as Tailscale); the desktop's SSH tunnel is only for the desktop
window.

## Phone UI (preview)

The mobile web UI is designed for quick supervision away from the desktop. It
uses large text and tap targets and lets you:

- See the **Needs you** inbox and open a workstream.
- Read recent terminal output.
- See the agent's current prompt beside the saved workstream goal and next step when it needs a decision.
- Preview the agent's question in the Needs you inbox, and review a shared receipt after sending a choice.
- Tap numbered or yes/no choices from that prompt; stale choices are rejected if the prompt changes.
- Type and explicitly send feedback to a running Claude, Codex, or Antigravity CLI terminal.
- Review and edit the workstream's state capsule, or resume a discovered Claude,
  Codex, or Antigravity CLI session after reviewing the repository.

It intentionally cannot start arbitrary agents or shells or stop terminals.

Start gogoagent normally, select **Connect phone** in the footer, and choose
**Start phone access**. Scan the displayed QR code with your phone camera;
Safari or Chrome opens and pairs automatically. There is no separate phone app
to install, though you can add the page to your home screen afterward. A
six-digit code is available as a fallback.

The computer running the sidecar must remain powered on, and phone access must
remain enabled. The desktop window may close; the paired phone stays connected
while the sidecar runs. On the same Wi-Fi network, use the local-network connection.
Away from the computer's network, connect both devices through a private VPN
such as Tailscale and choose the private-VPN connection in the dialog.

See [Phone access](./docs/PHONE_ACCESS.md) for the complete setup, everyday
workflow, security notes, and troubleshooting steps.

The desktop controls a gateway owned by the sidecar. Explicitly stopping phone
access or stopping the sidecar ends the gateway. For development or headless
use, the gateway can still be started manually:

```bash
GOGOAGENT_MOBILE_HOST=0.0.0.0 \
GOGOAGENT_MOBILE_ALLOW_REMOTE=1 \
corepack pnpm mobile
```

The manual gateway prints a phone URL and a six-digit pairing code. Pairings
last up to 12 hours and are forgotten whenever the gateway stops. QR pairing
links expire after ten minutes and rotate immediately after use.

The gateway is loopback-only unless remote access is explicitly enabled or you
start it from the desktop's **Connect phone** dialog. A plain `http://`
connection is not encrypted, so do not expose this port to the public
internet. Use trusted private Wi-Fi for local access and a private VPN for
access away from home. For manual setups, you can bind to a specific private
address with `GOGOAGENT_MOBILE_HOST=<address>` and the same
`GOGOAGENT_MOBILE_ALLOW_REMOTE=1` opt-in. Set
`GOGOAGENT_MOBILE_SECURE_COOKIE=1` when the gateway is behind HTTPS.

## What stays local

Coding transcripts and terminal logs can contain private code and sensitive
output. gogoagent keeps discovery, indexing, storage, terminal management, and
cross-agent memory handoffs on your machine.

The sidecar only accepts local connections. It uses a new auth token each time
it starts, and that token is never exposed to either UI. The optional mobile
gateway proxies only a small set of named actions and uses its own pairing
session; it never sends the sidecar token to the browser. gogoagent does not
intentionally read Claude credentials or authentication files.

Four optional features can send selected context through your installed Codex
CLI:

- **Improve names** sends selected repo and branch names, clipped user or
  terminal messages, and touched paths.
- **Extract lessons** sends candidate lesson text and nearby conversation
  context.
- **Update from activity** sends recent workstream messages, saved state, and
  the current working document to draft a reviewed article update.
- **Ask this workstream** sends the current article, saved state, recent chat,
  and selected session excerpts to answer a question or propose an article edit.

The CLI may contact its configured model provider. You do not need these
features to browse history or run terminals, and automatic naming is off by
default. Memory sharing is different: the handoff is built locally, and
nothing is sent until you review it in the new terminal.

<details>
<summary>Files gogoagent reads and writes</summary>

It reads Claude Code history from:

- `~/.claude/projects/**/*.jsonl`
- `~/.claude/history.jsonl`
- `~/.claude/sessions/*.json`
- `~/.claude/todos/*.json`

It also reads Codex session rollouts from `~/.codex/sessions/**/*.jsonl`
(or `$CODEX_HOME/sessions` when `CODEX_HOME` is set).
It reads Antigravity CLI conversation metadata from
`~/.gemini/antigravity-cli/cache/conversation_metadata.json` and its CLI resume
map. Set `GOGOAGENT_AGY_CACHE_DIR` to use a different cache directory.
When you explicitly open a file in the desktop reader, the sidecar reads that
text, Markdown, or HTML file from the workstream directory, an AGY workstream's
CLI document directory, or its copied handoff folder. It rejects files outside
those areas and files larger than 2 MB. The reader does not edit the file.

It stores its own data under:

- `~/.gogoagent/hosts.json` — saved remote host profiles for `./remote_start.sh`
  and the footer **Host** switcher
- `~/.gogoagent/handoffs/` — copied workstream handoff bundles (`HANDOFF.md`,
  `docs/`, `transcripts/`, and optional `uncommitted.patch`)
- `~/.gogoagent/terminal-logs/` — terminal metadata and output
- `~/.gogoagent/cache/` — regenerable transcript indexes
- `~/.gogoagent/state/` — names, archives, and refined lessons
- `~/.gogoagent/state/workstream-state.json` — user-reviewed workstream
  goals, status, blockers, next actions, and verification notes
- `~/.gogoagent/state/workstream-documents.json` — reviewed working documents
  and their source session links
- `~/.gogoagent/state/workspace-ui-state.json` — sidecar-synced pins,
  scratchpad notes, Files to read, and status notes
- `~/.gogoagent/state/workstream-handoffs.json` — metadata for workstreams
  imported via **Send to remote** or `./remote_copy.sh`
- `~/.gogoagent/state/linked-investigations.json` — queued follow-ups and
  parent-child workstream links
- `~/.cache/gogoagent/` — older data retained for migration

Terminal logs can contain commands and output from embedded terminals, so
treat `~/.gogoagent` as private. On first use, older saved state in
`~/.cache/gogoagent` is copied into `~/.gogoagent/state`; the original files
are left alone.

</details>

## How terminals stay alive

Live terminals run in a small background process called the sidecar, so closing
and reopening the window does not kill them. Ctrl+C stops Electron and any
sidecar started by that launch. A sidecar that was already running stays up.

`./start.sh` reconnects to the sidecar on port `43111`. It will not quietly
choose another port, because that would make running terminals appear to
vanish.

Restart only the window while keeping the sidecar:

```bash
./start.sh --frontend
```

Run a separate copy on another port:

```bash
GOGOAGENT_PORT=43112 ./start.sh
```

## Troubleshooting

Start with:

```bash
./start.sh --check
```

See [TROUBLESHOOTING.md](./TROUBLESHOOTING.md) for common setup and recovery
problems.

## Development

See [DEVELOPMENT.md](./DEVELOPMENT.md) for architecture, commands, sidecar
endpoints, verification, and safe screenshot regeneration. Contributors and
coding agents should also read [AGENTS.md](./AGENTS.md).

## Current limitations

- Codex rollout indexing covers saved session messages and tool calls; some
  Codex surfaces or future rollout formats may show less detail.
- Worktree detection and touched-file lists are best-effort and can be wrong.
- You cannot manually merge or link workstreams yet.
- The phone UI is a source-run preview and currently polls for updates rather
  than using push notifications.

> **Preview:** gogoagent has not been released under an open-source license
> yet. Please don't redistribute it or use it commercially without permission.
