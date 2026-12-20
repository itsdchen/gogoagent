# Work from another machine

Use your desktop as the host and your laptop as the window. The host runs
the agents and keeps the files, terminals, notes and workstream history.
Closing the laptop window disconnects the SSH tunnel. The agents keep running
as long as the desktop stays awake and its sidecar runs.

| Where is the project? | What to do |
| --- | --- |
| On the desktop | [Connect over SSH](#connect-over-ssh) |
| Only on the laptop | [Move the project](#move-the-project) |
| Already checked out on both machines | [Send workstream context](#send-workstream-context) |

## Connect over SSH

Use the same gogoagent version on both machines. Enable SSH port forwarding
on the desktop. The SSH user needs access to the project and the agent CLIs.

1. Run `./start.sh` on the desktop. Click **Host** in the footer to copy
   the connection command.
2. From the gogoagent directory on your laptop, run the command you copied
   or use the example below with your SSH destination.

```bash
./remote_start.sh user@your-desktop --save
```

Next time, choose the desktop under **Host** or run `./remote_start.sh`.
Use `./remote_start.sh --list` to list saved hosts. SSH aliases work too.
The launcher can start a stopped sidecar over SSH. If it cannot locate
gogoagent, pass `--remote-dir` with the path on the host.

All attached windows share the host's terminals, pins, notes, reading lists
and working documents. For [phone access](./PHONE_ACCESS.md), the phone needs
a direct connection to the host over trusted Wi-Fi or a private VPN.

## Move the project

**This makes an independent copy.** Later edits stay on the machine where
you make them. To keep one working copy, connect to the desktop from your
laptop after the move.

Install rsync 3.1+ on both machines and Git on both for Git projects. Save
the desktop under **Host** and check that SSH works without a password prompt.
Only transfer to a trusted machine. Git history, untracked files, transcripts,
terminal output and notes can contain secrets that the scanner cannot detect.

1. Right-click the local workstream and choose **Move to desktop**. The
   local scan groups workstreams in the same directory. Save edits and
   finish running terminals before transferring.
2. Choose a **new destination folder**. Check the size and open **Review
   files and exclusions**. **Code & working files** includes eligible tracked
   files and skips likely untracked datasets, results and large files
   (100 MB or more). **Include datasets & large files** selects all eligible
   files. If you omit tracked files and transfer Git history, Git shows
   those files as deleted on the desktop.
3. Click **Move to desktop** to copy and verify the files. You can hide
   the dialog and follow progress in the footer. If interrupted, retry
   with the same destination, selections and unchanged source files.
   This also recovers shortcuts if the window closed before they were saved.
4. Select **Open desktop copy**. Restore dependencies and credentials there,
   then start a fresh agent with the transferred context. The local sidebar
   remembers the desktop shortcut. Right-click it to reopen the local copy.

Both file options skip common credential files such as `.env`, dependency
directories, caches, other filesystems and absolute or escaping symlinks.
If Git tracks a sensitive path, continuing after the warning leaves that
repository's entire `.git` directory on the laptop, including history and
staged changes. Unstaging a secret can leave copies in Git.

## Send workstream context

Use this for an existing checkout, including linked worktrees or repositories
with submodules. From the workstream header choose **… → Send to remote**,
or run `./remote_copy.sh` and follow the prompts.

The handoff in `~/.gogoagent/handoffs/<id>/` includes `HANDOFF.md`,
saved notes, linked documents, recent transcripts and terminal logs. Review
any optional `uncommitted.patch` before applying it with `git apply`.
Open the imported workstream on the desktop and start a fresh agent.
Live processes stay on the original host.
