# Multiple workstreams in one directory

*Desktop workflow · December 16, 2026*

One directory can support several independent workstreams. The directory
groups them automatically. There is no project to create, name, or maintain.
The sidebar stays flat, so someone supervising several agents can see which
one needs attention and jump straight to it.

Each workstream has its own goal, conversation, terminals, notes, approvals,
and progress. Workstreams in the same directory share files and a small
set of reviewed findings. A new agent can use what another agent learned
without inheriting its conversation.

## Start another workstream here

Suppose **Execution quality** is running a long simulation. You want a
second agent to investigate latency while the simulation continues.

1. Open **Execution quality** and click **+** in the workstream header.
   You can also right-click its card or press **Shift+F10** on the card
   and choose **New workstream here…**.
2. The existing launcher opens with the same machine and directory selected.
   Confirm the full path, choose an agent, and optionally enter a task
   such as **Latency investigation**.
3. Start the agent. If you entered a task, gogoagent sends it immediately
   and uses it as the new goal. **Latency investigation** appears as a
   separate sidebar entry. The simulation keeps running, and its terminal
   and approvals stay with **Execution quality**.

The launcher shows the number of other live gogoagent agents in the directory.
Both agents can edit the same files. Separate conversations provide no file
isolation.

| Action | What carries over |
| --- | --- |
| **New terminal** | The terminal belongs to the current workstream. |
| **New workstream here…** | Same machine, directory, and shared findings. Fresh goal and conversation. |
| **Start with handoff…** | Same starting point, plus a reviewed handoff and a link back to the original workstream. |

**Start with handoff…** uses the [follow-up investigation flow](../README.md#what-it-does).
Review or clear the suggested handoff and enter a new task. The original
directory stays selected. The link appears in Overview and the Git branch
stays unchanged.

## Find related work without a project tree

Clicking the directory name beneath a workstream, or choosing
**Related workstreams** from the context menu, temporarily filters the
sidebar to that directory. Workstreams with a live agent or shell come first.
Pins lead each group. A waiting agent keeps its place and its dot turns amber.

```text
market-making · Local                       ×
  + New workstream here…

  ●  Latency investigation
  ●  Execution quality
  ─────────────────────────
  ●  Parameter optimization
```

Click an amber dot to open the waiting terminal. Use **×** to restore the
previous search and scroll position. Each workstream appears once.

## Share a finding once

**Execution quality** discovers a problem with a dataset. A useful shared
finding would be short enough for another agent to act on immediately.

> The April trades export records timestamps in milliseconds. Convert them
> to microseconds before joining it to quotes. Earlier exports already use
> microseconds.
>
> Source · Execution quality · April export validation

In **Overview**, select a sentence in **Findings** or in an answer from
**Ask this workstream**, then choose **Share a finding…**. You can also
write one directly in **Shared findings**. Review the text and optional
evidence before choosing **Share with this directory**. The section shows
the source workstream, evidence and verification date. Use **Edit** to
correct the finding or **Retire** to omit it from future launches. Sharing
from a draft keeps the source available after you close its terminal.

The launcher previews the approved findings. Starting with a task sends
them along with that task. Desktop **Resume** opens the saved conversation
directly. Choose **Paste context** from the active terminal’s menu to review
and edit context, including findings from its directory. Shells receive no findings.

For a blank launch, a reviewed continuation, or a queued investigation,
gogoagent waits for bracketed paste and pauses while an approval is pending.
The terminal status shows whether context is waiting, pasted, or skipped.
Typing cancels the pending paste. You choose when to send.

## Scope and limits

- **Here** means the exact working directory on the connected machine.
  Subdirectories have their own findings, even within the same Git repository.
  For a moved shortcut, open the destination machine first.
- Give simultaneous agents distinct tasks. If ownership is unclear,
  each transcript appears separately from the terminal histories.
  Antigravity provides titles and update times only. If two tasks overlap,
  their conversations may appear separately until you explicitly resume one.
- On older sidecars you can start a blank agent, resume a session, and
  copy context manually. Update the connected sidecar to send a task,
  share findings, or start with a handoff.
- The sidecar keeps up to 12 active findings per directory in local state.
  Each can contain 600 characters of text and 240 characters of evidence.
  Only the approved text, evidence and date enter the shared prompt. Private
  notes, pending decisions and transcripts stay in their own workstream.
- **Move to desktop** and **Send to remote** copy the findings shared by
  each transferred workstream into the destination directory. The original
  copy stays intact. Changes travel only when you send the workstream again.
- With both sidecars updated, sending again updates or removes unchanged
  copies. A finding edited or retired at the destination keeps that local
  decision. Older transfers without tracking information may need a
  one-time review for duplicates.
