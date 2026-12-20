# <img src="./services/mobile/public/icon.svg" width="34" height="34" align="absmiddle" alt=""> gogoagent

A local-first desktop app for managing multiple coding agents and workstreams.

[Quick start](#quick-start) · [Features](#what-it-does) · [Remote access](./docs/REMOTE.md) · [Development](./DEVELOPMENT.md)

![Six workstreams, a live Claude terminal, and a request to approve integration tests.](./docs/screenshots/overview.png)

*All [screenshots](./docs/screenshots/README.md) use fictional workstreams and simulated agents.*

## What it does

Run Claude Code, Codex, and Antigravity CLI side by side. Each workstream keeps
one task’s goal, conversations, terminals, and notes together across sessions.

### Manage workstreams

Workstreams with live terminals appear first. Pins lead each group.
Green means running, amber means waiting for input, and gray means inactive.
Click an amber dot to jump to the prompt.

Click **IDE** beside **+ Terminal** to open a local workstream's folder
in VS Code, Cursor, or Antigravity. You can also right-click the workstream in the sidebar.
Missing IDEs and agent commands appear grayed out. For remote workstreams,
gogoagent checks agent commands on the remote machine.

Open images in **Reader** from the recent files list, or Ctrl-click a file
path in Terminal (Cmd-click on macOS). Click the image to toggle actual size.

<details>
<summary>Start another workstream in the same directory</summary>

Click **+** in the workstream header to start a separate task. Both agents
can edit the same files. To pass along context, right-click the original
workstream and choose **Start with handoff**.

<img src="./docs/screenshots/launcher.png" width="350" alt="New workstream with the directory, Codex, and an optional task selected.">

</details>

### Understand agent progress

Use the split-panel icon at the right of the terminal toolbar to see the goal,
completed steps, and why the agent needs approval.
During long runs, you can review each command or diff without rereading the
terminal log. Expand a step to ask Codex a question while the approval stays pending.

<p align="center">
  <a href="./docs/screenshots/workstreams.png"><img src="./docs/screenshots/workstreams.png" width="372" alt="Sidebar with one waiting workstream, two running, and three inactive."></a>
  <a href="./docs/screenshots/hud.png"><img src="./docs/screenshots/hud.png" width="378" alt="The panel shows three passing tests, an Ask field, and the Docker command awaiting approval."></a>
</p>

### Resume your work

Check the Overview tab for decisions and next steps. In Terminal, the buttons
beside **+ Terminal** resume each agent’s latest saved conversation. Choose
**Earlier** for older sessions. If a tab is open, use the **Resume** menu.
Resume opens the saved conversation directly. To add context, open the
active tab’s menu and choose **Paste context**.

![Resume Antigravity, Codex, or Claude beside the button for a new terminal.](./docs/screenshots/resume.png)

<details>
<summary>What stays running when you close the window</summary>

Closing the window leaves terminals running. Reopen it with `./start.sh --frontend`.
To stop one terminal, click the arrow on the active tab, choose **End terminal**, and confirm.
Stopping the background service (the sidecar) ends its terminals. Ctrl+C in the
launcher stops any sidecar it started.

A terminal log alone can’t restore a conversation. To resume an Antigravity
app session, first import it through the CLI’s `/resume` picker.

</details>

## Quick start

On Linux or macOS, install Git, Bash, Node.js 20+, and the agent CLIs you
want to use. The launcher offers to install Corepack if needed.

```bash
git clone https://github.com/itsdchen/gogoagent.git
cd gogoagent
./start.sh
```

The first run installs dependencies and discovers saved sessions. Select
**New workstream**, choose a directory and an agent, then click **Start**.
If you enter a task, gogoagent sends it immediately.

For setup problems, run `./start.sh --check` or see [Troubleshooting](./TROUBLESHOOTING.md).

## Guides and privacy

[Project moves](./docs/REMOTE.md#move-the-project) · [Phone access](./docs/PHONE_ACCESS.md) · [Workstreams](./docs/WORKSTREAM_UX.md)

[History and terminal logs](./DEVELOPMENT.md#local-storage-and-model-calls)
stay on the host by default. Treat `~/.gogoagent` as private. Agents,
progress summaries, and questions to Codex can send context to the configured
model provider.

*Preview. No open-source license yet. Please ask before redistributing or using commercially.*
