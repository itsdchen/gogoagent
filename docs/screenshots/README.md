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

Inspect all three images for personal paths, hostnames, real projects, messages
or credentials. Never use screenshots from a personal session. Once reviewed,
copy only the terminal view, launcher and resume toolbar.

```bash
cp "$preview"/{overview,launcher,resume}.png docs/screenshots/
```
