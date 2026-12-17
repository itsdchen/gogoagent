# Refresh the README screenshots

Use the demo script from the repository root. It builds the app and runs the
real Electron UI with a temporary home, separate profile and isolated sidecar.
All workstreams, conversations, terminal output and model replies are fictional.
The script checks the session IDs and directories before starting a terminal
and checks the visible workstreams before each capture.

Preview the images in a fresh directory first.

```bash
preview="$(mktemp -d)"
corepack pnpm screenshots:demo "$preview"
```

Inspect all five images for personal paths, hostnames, real projects, messages
or credentials. Never use screenshots from a personal session. Check that
the sidebar shows the running, waiting and inactive states and that the HUD
shows the expanded step and full command. Copy only the reviewed files.

```bash
cp "$preview"/{overview,workstreams,hud,resume,launcher}.png docs/screenshots/
```
