# gogoagent

**Keep track of multiple coding agents without losing context.**

Let agents work in parallel. See who needs your attention, understand what
happened while you were away, and pick up any task where you left off.

Works with **Claude Code**, **Codex**, and **Antigravity CLI**.

![Two green dots mark running agents. An amber dot marks Claude waiting for approval to run integration tests.](./docs/screenshots/overview.png)

*Claude needs approval to run tests while Codex and Antigravity keep working.
[All screenshots use fictional workstreams and simulated agents.](./docs/screenshots/README.md)*

## Quick start

On Linux or macOS, install Git, Bash, Node.js 20+, and the agent CLIs you
want to use. The launcher offers to install Corepack if it's missing.

```bash
git clone https://github.com/itsdchen/gogoagent.git
cd gogoagent
./start.sh
```

The first run downloads dependencies and discovers saved sessions. To start
fresh, click **New workstream**, choose a directory and an agent, then click
**Start**. If you enter a task, the launcher sends it immediately.

![Starting a Codex workstream with the task “Flag missing columns before import.”](./docs/screenshots/launcher.png)

## What it does

Each workstream groups the conversations, terminals, and notes for one task.

- **Find a waiting agent.** Click an amber dot to jump to a prompt. Green
  means running and gray means inactive. Workstreams with a live terminal
  appear above inactive ones. Pins lead each group.
- **Catch up.** The **HUD** beside the terminal shows the goal, progress,
  and pending approvals. Expand a step to inspect changes or **Ask** Codex
  a question without interrupting the agent. **Overview** keeps decisions
  and next steps, **Activity** shows the timeline, and **Reader** opens files.
- **Split the work.** Click **+** in the header to [start another workstream
  in the same directory](./docs/WORKSTREAM_UX.md). Both agents can edit the
  same files. To pass along context, right-click the original workstream
  and choose **Start with handoff**.

## Resume a conversation

Open **Terminal**. With no tabs open, each agent's latest saved conversation
appears beside **+ Terminal**. Hover for its title and time. Choose **Earlier**
for older sessions. With a tab open, use **Resume**.

![Terminal toolbar with Resume Antigravity, Resume Codex, Resume Claude, and + Terminal on one row](./docs/screenshots/resume.png)

A terminal log alone can't restore a conversation. For Antigravity app
sessions, import them through the CLI's `/resume` picker first.

**Closing the window keeps terminals running.** Reopen it with
`./start.sh --frontend`. Stopping the background service (the sidecar)
ends its terminals. Ctrl+C in the launcher stops any sidecar it started.

## Other devices and privacy

- [Connect over SSH](./docs/REMOTE.md) to work on one host from two machines.
  [Moving a project](./docs/REMOTE.md#move-the-project) creates an independent copy.
- [Connect a phone](./docs/PHONE_ACCESS.md) over trusted Wi-Fi or a private VPN.
- [History and terminal logs](./DEVELOPMENT.md#local-storage-and-model-calls)
  stay on the host by default. Treat `~/.gogoagent` as private. Agents and
  features such as HUD summaries and **Ask** can send context to the
  configured model provider.

Run `./start.sh --check` for setup problems. See
[Troubleshooting](./TROUBLESHOOTING.md) and [Development](./DEVELOPMENT.md).

*Preview. No open-source license yet. Please ask before redistributing or using commercially.*
