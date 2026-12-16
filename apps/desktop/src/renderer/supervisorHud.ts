import type {
  AgentHarnessKind,
  WorkstreamSupervisorHudState,
} from '@gogoagent/shared'

export type HudWidthPreset = 'compact' | 'split' | 'wide'

export interface SupervisorHudHostCallbacks {
  onSelectPreset: (preset: HudWidthPreset) => void
  onCloseHud: () => void
  onOpenFileInReader: (relOrAbsPath: string) => void
  onSendPromptToBuilder: (prompt: string, preferredBuilder?: AgentHarnessKind) => Promise<void>
  onRespondApproval: (input: {
    terminalId: string
    promptId: string
    value: string
    isChoice: boolean
  }) => Promise<void>
  onRunDeepCheck: (kind?: AgentHarnessKind) => Promise<void>
  onStartInteractiveVerify: (kind: AgentHarnessKind) => Promise<void>
  onOpenDossier: (kind?: AgentHarnessKind) => Promise<void>
  onToggleAutoCheckRisky: (enabled: boolean) => void
  onShortcut?: (shortcut: 'workstreams' | 'views' | 'notes' | 'help' | 'focus-terminal') => void
}

export interface SupervisorHudController {
  setTheme: (theme: 'dark' | 'light') => void
  setWidthPreset: (preset: HudWidthPreset | null) => void
  setAutoCheckRisky: (enabled: boolean) => void
  setBusyMessage: (message: string | null) => void
  updateState: (state: WorkstreamSupervisorHudState | null) => void
  dispose: () => void
}

function randomHexNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function buildHudSrcdoc(nonce: string, initialTheme: 'dark' | 'light'): string {
  return `<!doctype html>
<html lang="en" data-theme="${initialTheme}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<title>Supervisor</title>
<style>
  :root,
  html[data-theme="dark"] {
    color-scheme: dark;
    --bg: #10131a;
    --surface: rgba(255, 255, 255, 0.028);
    --surface-hover: rgba(255, 255, 255, 0.055);
    --surface-active: rgba(255, 255, 255, 0.085);
    --code-bg: #0b0e14;
    --border: rgba(227, 233, 244, 0.085);
    --border-strong: rgba(227, 233, 244, 0.16);
    --rail: rgba(227, 233, 244, 0.12);
    --fg: #edf1f7;
    --fg-muted: #98a3b6;
    --fg-dim: #6f7c91;
    --accent: #6ea8ff;
    --accent-bg: rgba(110, 168, 255, 0.11);
    --accent-border: rgba(110, 168, 255, 0.28);
    --green: #46c97d;
    --green-bg: rgba(70, 201, 125, 0.08);
    --amber: #eab85c;
    --amber-bg: rgba(234, 184, 92, 0.085);
    --amber-border: rgba(234, 184, 92, 0.26);
    --red: #f47c7c;
    --red-bg: rgba(244, 124, 124, 0.09);
    --red-border: rgba(244, 124, 124, 0.28);
    --diff-add-bg: rgba(70, 201, 125, 0.12);
    --diff-add-fg: #8ce5b0;
    --diff-del-bg: rgba(244, 124, 124, 0.13);
    --diff-del-fg: #ffb0b0;
    --btn-primary-bg: #eef2f8;
    --btn-primary-fg: #0a0b0f;
    --btn-primary-hover: #ffffff;
    --scroll-thumb: rgba(152, 166, 195, 0.24);
    --scroll-thumb-hover: rgba(152, 166, 195, 0.42);
  }

  html[data-theme="light"] {
    color-scheme: light;
    --bg: #ffffff;
    --surface: #f7f9fc;
    --surface-hover: #eef3fa;
    --surface-active: #e5eefb;
    --code-bg: #f6f8fb;
    --border: #e4eaf2;
    --border-strong: #cdd7e5;
    --rail: #dde5f0;
    --fg: #1d2939;
    --fg-muted: #55657b;
    --fg-dim: #7a899e;
    --accent: #2c5ba0;
    --accent-bg: #eef4fd;
    --accent-border: #bfd3f0;
    --green: #1e7e46;
    --green-bg: #f2faf5;
    --amber: #966208;
    --amber-bg: #fffaf0;
    --amber-border: #ebd7ae;
    --red: #b42d3e;
    --red-bg: #fff4f5;
    --red-border: #edc5ca;
    --diff-add-bg: #e7f8ed;
    --diff-add-fg: #146335;
    --diff-del-bg: #fdeced;
    --diff-del-fg: #a1202f;
    --btn-primary-bg: #284c85;
    --btn-primary-fg: #ffffff;
    --btn-primary-hover: #1f3c6c;
    --scroll-thumb: rgba(100, 116, 139, 0.22);
    --scroll-thumb-hover: rgba(100, 116, 139, 0.4);
  }

  * { box-sizing: border-box; }

  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    max-width: 100%;
    height: 100%;
    background: var(--bg);
    color: var(--fg);
    font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-size: 13px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
    font-feature-settings: "cv02", "cv03", "cv04", "cv11";
  }

  body {
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  *::-webkit-scrollbar { width: 8px; height: 8px; }
  *::-webkit-scrollbar-track { background: transparent; }
  *::-webkit-scrollbar-thumb {
    background: var(--scroll-thumb);
    border-radius: 4px;
    border: 2px solid transparent;
    background-clip: content-box;
  }
  *::-webkit-scrollbar-thumb:hover {
    background: var(--scroll-thumb-hover);
    border: 2px solid transparent;
    background-clip: content-box;
  }

  button, input {
    font-family: inherit;
    font-size: 12px;
    color: var(--fg);
  }

  button:focus-visible,
  input:focus-visible,
  summary:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    cursor: pointer;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    padding: 5px 10px;
    font-weight: 500;
    line-height: 1.25;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
  }
  button:hover:not(:disabled) { background: var(--surface-hover); }
  button:active:not(:disabled) { transform: translateY(0.5px); }
  button:disabled { opacity: 0.48; cursor: default; transform: none; }

  .btn-primary {
    background: var(--btn-primary-bg);
    border-color: var(--btn-primary-bg);
    color: var(--btn-primary-fg);
    font-weight: 600;
  }
  .btn-primary:hover:not(:disabled) {
    background: var(--btn-primary-hover);
    border-color: var(--btn-primary-hover);
  }

  .ic { width: 14px; height: 14px; flex-shrink: 0; display: inline-block; vertical-align: middle; }
  .ic-sm { width: 12px; height: 12px; flex-shrink: 0; display: inline-block; }

  /* Minimal Top Header */
  .hud-topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 9px 14px 4px 14px;
    background: var(--bg);
    flex-shrink: 0;
    min-width: 0;
  }

  .hud-title-group {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }

  @keyframes hudPulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }

  .phase-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
    background: var(--fg-dim);
    box-shadow: 0 0 0 3px rgba(111, 124, 145, 0.14);
  }
  .phase-dot[data-phase="waiting_approval"] { background: var(--amber); box-shadow: 0 0 0 3px var(--amber-bg); }
  .phase-dot[data-phase="verifying"],
  .phase-dot[data-phase="editing"],
  .phase-dot[data-phase="exploring"] { background: var(--accent); box-shadow: 0 0 0 3px var(--accent-bg); }
  .phase-dot[data-phase="claimed_done"] { background: var(--green); box-shadow: 0 0 0 3px var(--green-bg); }
  .phase-dot[data-syncing="true"] { animation: hudPulse 1.6s ease-in-out infinite; }

  .hud-phase {
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.01em;
    color: var(--fg-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .hud-controls {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .preset-group {
    display: inline-flex;
    align-items: center;
    gap: 1px;
    opacity: 0.38;
    transition: opacity 140ms ease;
  }
  .hud-topbar:hover .preset-group,
  .preset-group:focus-within {
    opacity: 1;
  }

  .preset-group button {
    border: 0;
    background: transparent;
    border-radius: 4px;
    padding: 2px 5px;
    font-size: 10.5px;
    font-weight: 500;
    color: var(--fg-dim);
    font-variant-numeric: tabular-nums;
  }
  .preset-group button:hover:not(:disabled) {
    background: var(--surface-hover);
    color: var(--fg);
  }
  .preset-group button.btn-active {
    background: var(--surface-active);
    color: var(--fg);
    font-weight: 600;
  }

  .icon-close-btn {
    width: 24px;
    height: 24px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--fg-dim);
    border-radius: 5px;
  }
  .icon-close-btn:hover {
    background: var(--surface-hover);
    color: var(--fg);
  }

  .hud-busy-bar {
    padding: 6px 14px;
    background: var(--accent-bg);
    border-bottom: 1px solid var(--accent-border);
    color: var(--fg);
    font-size: 11.5px;
    flex-shrink: 0;
  }

  /* Pinned Goal Header */
  #hud-pinned {
    flex-shrink: 0;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
  }

  .goal-header {
    padding: 4px 14px 13px 14px;
    border-bottom: 1px solid var(--border);
    min-width: 0;
    max-width: 100%;
  }

  .goal-label {
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--fg-dim);
    margin: 0 0 3px 0;
  }

  .goal-text {
    font-size: 13.5px;
    font-weight: 600;
    letter-spacing: -0.015em;
    line-height: 1.4;
    color: var(--fg);
    margin: 0;
    word-break: break-word;
  }

  /* Scrollable Steps Canvas */
  .hud-scroll {
    flex: 1;
    overflow-y: auto;
    overflow-x: hidden;
    min-width: 0;
    max-width: 100%;
    padding: 0;
  }

  .hud-pane {
    padding: 14px 14px 20px 14px;
    min-width: 0;
    max-width: 100%;
  }

  /* Collapsible Earlier Milestones Toggle */
  .earlier-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    background: transparent;
    border: 0;
    padding: 3px 4px;
    margin: 0 0 8px -2px;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--fg-dim);
    border-radius: 4px;
  }
  .earlier-toggle:hover:not(:disabled) {
    background: var(--surface-hover);
    color: var(--fg-muted);
  }

  /* Connected Step Trajectory (Before -> Now) */
  .step-timeline {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    min-width: 0;
    max-width: 100%;
  }

  .step-node {
    position: relative;
    display: flex;
    gap: 10px;
    padding-bottom: 11px;
    min-width: 0;
    max-width: 100%;
  }
  .step-node:last-child {
    padding-bottom: 0;
  }
  .step-node:not(:last-child)::before {
    content: "";
    position: absolute;
    left: 6.5px;
    top: 17px;
    bottom: 2px;
    width: 1px;
    background: var(--rail);
  }

  .step-marker {
    width: 14px;
    height: 18px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    color: var(--fg-dim);
    z-index: 1;
  }
  .step-node[data-status="done"] .step-marker {
    color: var(--green);
    opacity: 0.78;
  }
  .step-node[data-status="in_progress"] .step-marker {
    color: var(--accent);
  }
  .step-node[data-approval="true"] .step-marker {
    color: var(--amber);
  }

  .step-body {
    flex: 1;
    min-width: 0;
    max-width: 100%;
  }

  .step-title-btn {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px;
    width: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    text-align: left;
    font-size: 12.5px;
    line-height: 1.42;
    font-weight: 400;
    color: var(--fg-muted);
    border-radius: 4px;
  }
  .step-title-btn:hover:not(:disabled) {
    background: transparent;
    color: var(--fg);
  }
  .step-title-static {
    display: block;
    font-size: 12.5px;
    line-height: 1.42;
    color: var(--fg-muted);
    word-break: break-word;
  }
  .step-node[data-status="done"] .step-title-btn,
  .step-node[data-status="done"] .step-title-static {
    color: var(--fg-dim);
  }
  .step-node[data-status="done"] .step-title-btn:hover {
    color: var(--fg-muted);
  }
  .step-node[data-status="in_progress"] .step-title-btn,
  .step-node[data-status="in_progress"] .step-title-static {
    color: var(--fg);
    font-weight: 500;
  }

  .step-detail-count {
    font-size: 10.5px;
    color: var(--fg-dim);
    flex-shrink: 0;
    margin-left: auto;
    opacity: 0.75;
  }

  .step-details {
    list-style: none;
    margin: 5px 0 2px 0;
    padding: 0 0 0 10px;
    border-left: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .step-details li {
    font-size: 11.5px;
    line-height: 1.4;
    color: var(--fg-dim);
    word-break: break-word;
  }

  /* Approval Card Attached Directly Under "Now" */
  .approval-card {
    margin-top: 9px;
    padding: 11px 12px;
    border: 1px solid var(--amber-border);
    border-radius: 6px;
    background: var(--amber-bg);
    min-width: 0;
    max-width: 100%;
  }
  .approval-card[data-risk="high"] {
    border-color: var(--red-border);
    background: var(--red-bg);
  }

  .approval-kicker {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 11px;
    font-weight: 600;
    color: var(--amber);
    margin-bottom: 5px;
  }
  .approval-kicker-main {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .approval-translating {
    font-size: 10.5px;
    font-weight: 500;
    color: var(--fg-dim);
    animation: hudPulse 1.5s ease-in-out infinite;
  }
  .approval-card[data-risk="high"] .approval-kicker { color: var(--red); }

  .approval-headline {
    font-size: 13px;
    font-weight: 600;
    line-height: 1.38;
    color: var(--fg);
    margin: 0 0 4px 0;
    word-break: break-word;
    letter-spacing: -0.012em;
  }

  .approval-why {
    margin: 0 0 6px 0;
    font-size: 11.5px;
    line-height: 1.42;
    color: var(--fg-muted);
    word-break: break-word;
  }

  .approval-question {
    margin: 0 0 6px 0;
    font-size: 11.5px;
    color: var(--fg-muted);
    word-break: break-word;
  }

  .approval-failure {
    margin: 0 0 6px 0;
    font-size: 11.5px;
    line-height: 1.4;
    color: var(--red);
    word-break: break-word;
  }

  .approval-impact {
    list-style: none;
    margin: 0 0 7px 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .approval-impact li {
    position: relative;
    padding-left: 11px;
    font-size: 11.5px;
    line-height: 1.38;
    color: var(--fg-muted);
    word-break: break-word;
  }
  .approval-impact li::before {
    content: "";
    position: absolute;
    left: 2px;
    top: 6px;
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: var(--amber);
  }
  .approval-card[data-risk="high"] .approval-impact li::before {
    background: var(--red);
  }

  .approval-raw-toggle {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: transparent;
    border: 0;
    padding: 2px 4px;
    margin: 2px 0 0 -4px;
    font-size: 11px;
    font-weight: 500;
    color: var(--fg-dim);
    border-radius: 4px;
  }
  .approval-raw-toggle:hover:not(:disabled) {
    background: var(--surface-hover);
    color: var(--fg-muted);
  }

  .code-preview {
    margin: 7px 0 0 0;
    padding: 8px 9px;
    background: var(--code-bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
    font-size: 11px;
    line-height: 1.48;
    max-width: 100%;
    min-width: 0;
    overflow-x: auto;
    max-height: 220px;
    overflow-y: auto;
    white-space: pre;
  }

  .diff-line { display: block; padding: 0 4px; border-radius: 2px; white-space: pre; }
  .diff-add { background: var(--diff-add-bg); color: var(--diff-add-fg); }
  .diff-del { background: var(--diff-del-bg); color: var(--diff-del-fg); }
  .diff-hunk { color: var(--fg-dim); }

  .choice-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 9px;
  }

  .custom-reply-row {
    display: flex;
    gap: 6px;
    margin-top: 8px;
  }
  .custom-reply-row input {
    flex: 1;
    min-width: 0;
    background: var(--bg);
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    padding: 5px 8px;
    font-size: 12px;
  }

  .approval-raw-details {
    margin: 4px 0 7px 0;
    font-size: 11.5px;
    color: var(--fg-muted);
  }
  .approval-raw-details summary {
    cursor: pointer;
    color: var(--accent);
    margin-bottom: 4px;
  }

  .empty-note {
    color: var(--fg-dim);
    font-size: 12px;
    margin: 0;
  }
</style>
</head>
<body>
  <header class="hud-topbar">
    <div class="hud-title-group">
      <span id="top-dot" class="phase-dot"></span>
      <span id="top-phase" class="hud-phase">Idle</span>
    </div>
    <div class="hud-controls">
      <div class="preset-group" role="group" aria-label="Panel width">
        <button type="button" data-preset="compact" title="Compact side panel">1/3</button>
        <button type="button" data-preset="split" title="50/50 split beside Terminal">1/2</button>
        <button type="button" data-preset="wide" title="Wide panel">2/3</button>
      </div>
      <button type="button" id="close-hud-btn" class="icon-close-btn" title="Hide Supervisor panel" aria-label="Hide Supervisor panel">
        <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
  </header>
  <div id="busy-bar" class="hud-busy-bar" hidden></div>
  <div id="hud-pinned"></div>
  <main id="hud-root" class="hud-scroll">
    <div class="hud-pane"><p class="empty-note">Waiting for session…</p></div>
  </main>

<script>
(() => {
  const NONCE = ${JSON.stringify(nonce)};
  const pinnedEl = document.getElementById('hud-pinned');
  const root = document.getElementById('hud-root');
  const topDot = document.getElementById('top-dot');
  const topPhase = document.getElementById('top-phase');
  const busyBar = document.getElementById('busy-bar');

  const SVG = {
    alertTriangle: '<svg class="ic-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4M12 17h.01"/></svg>',
    stepDone: '<svg class="ic-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg>',
    stepActive: '<svg class="ic-sm" viewBox="0 0 16 16" fill="currentColor"><circle cx="8" cy="8" r="3.6"/></svg>',
    stepPending: '<svg class="ic-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="4.2" opacity="0.45"/></svg>',
    chevronRight: '<svg class="ic-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 4 4 4-4 4"/></svg>',
    chevronDown: '<svg class="ic-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 4 4 4-4"/></svg>',
  };

  const MAX_VISIBLE_DONE = 3;

  const ui = {
    hud: null,
    lastRenderedSignature: '',
    pendingHud: null,
    widthPreset: 'compact',
    busyMessage: null,
    showEarlier: false,
    expandedSteps: new Set(),
    approvalPreviewOpen: new Map(),
    customApprovalReply: '',
    pendingApprovalPromptId: null,
    lastSeenApprovalPromptId: null,
  };

  function post(action, payload = {}) {
    window.parent.postMessage({ nonce: NONCE, action, ...payload }, '*');
  }

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function shortPhaseLabel(phase) {
    if (phase === 'waiting_approval') return 'Needs approval';
    if (phase === 'verifying') return 'Checking';
    if (phase === 'editing') return 'Editing';
    if (phase === 'exploring') return 'Reading';
    if (phase === 'claimed_done') return 'Ready';
    return 'Idle';
  }

  function formatDiffHtml(raw) {
    if (!raw) return '';
    return raw.split('\\n').map((line) => {
      let cls = 'diff-line';
      if (line.startsWith('+') && !line.startsWith('+++')) cls += ' diff-add';
      else if (line.startsWith('-') && !line.startsWith('---')) cls += ' diff-del';
      else if (line.startsWith('@@') || line.startsWith('---')) cls += ' diff-hunk';
      return '<span class="' + cls + '">' + esc(line) + '</span>';
    }).join('');
  }

  function isTypingInField() {
    const active = document.activeElement;
    return Boolean(active && active.tagName === 'INPUT' && active.type === 'text');
  }

  function hasNonEmptySelection() {
    const sel = window.getSelection ? window.getSelection() : null;
    return Boolean(sel && !sel.isCollapsed && String(sel).trim().length > 0);
  }

  const GENERIC_APPROVAL_QUESTION_RE = /^(?:do you want to (?:proceed|continue|run|allow[^?]*)|would you like to (?:proceed|continue|run|allow[^?]*)|allow (?:(?:claude|codex|agy|antigravity|this)\\s+)?(?:to\\s+)?(?:run|execute|edit|write|command|action|tool)[^?]*|run this command|proceed|continue|approve)[\\s?.!]*$/i;

  function renderApprovalCardHtml(approval) {
    const sendingApproval = ui.pendingApprovalPromptId === approval.promptId;
    const riskTitle = approval.riskLevel === 'high' ? 'High risk' : approval.riskLevel === 'medium' ? 'Review' : 'Approval';
    const hasChoices = Boolean(approval.choices && approval.choices.length > 0);
    const out = [];
    out.push('<div class="approval-card" data-risk="' + esc(approval.riskLevel) + '" id="active-approval-card">');
    out.push(
      '<div class="approval-kicker">' +
      '<span class="approval-kicker-main">' + SVG.alertTriangle + '<span>' + esc(riskTitle) + '</span></span>' +
      (approval.translating ? '<span class="approval-translating">Clarifying…</span>' : '') +
      '</div>'
    );
    out.push('<p class="approval-headline">' + esc(approval.headline) + '</p>');
    if (approval.why && approval.why.trim() && approval.why.trim() !== approval.headline.trim()) {
      out.push('<p class="approval-why">' + esc(approval.why) + '</p>');
    }
    const cleanQuestion = approval.question ? approval.question.trim() : '';
    if (
      cleanQuestion
      && cleanQuestion !== approval.headline.trim()
      && cleanQuestion !== (approval.why ? approval.why.trim() : '')
      && !GENERIC_APPROVAL_QUESTION_RE.test(cleanQuestion)
    ) {
      out.push('<p class="approval-question">' + esc(cleanQuestion) + '</p>');
    }
    if (approval.precedingFailure) {
      out.push('<p class="approval-failure">After failure: ' + esc(approval.precedingFailure) + '</p>');
    }
    const rawImpact = Array.isArray(approval.impact) && approval.impact.length > 0
      ? approval.impact
      : (Array.isArray(approval.riskReasons) ? approval.riskReasons : []);
    const impactItems = approval.precedingFailure
      ? rawImpact.filter((item) => !/^requested right after a failing command$/i.test(String(item || '').trim()))
      : rawImpact;
    if (impactItems.length > 0) {
      out.push('<ul class="approval-impact">' + impactItems.map((r) => '<li>' + esc(r) + '</li>').join('') + '</ul>');
    }
    const rawPreviewText = approval.diffOrCommandPreview || approval.excerpt || '';
    if (rawPreviewText) {
      const isPreviewOpen = ui.approvalPreviewOpen.has(approval.promptId)
        ? ui.approvalPreviewOpen.get(approval.promptId)
        : approval.riskLevel === 'high';
      const kind = approval.previewKind || (approval.diffOrCommandPreview ? 'command' : 'prompt');
      const noun = kind === 'diff' ? 'diff' : kind === 'command' ? 'command' : 'raw prompt';
      const toggleLabel = (isPreviewOpen ? 'Hide ' : 'Show ') + noun;
      out.push(
        '<button type="button" class="approval-raw-toggle" data-toggle-approval-preview="' + esc(approval.promptId) + '" aria-expanded="' + (isPreviewOpen ? 'true' : 'false') + '">' +
        (isPreviewOpen ? SVG.chevronDown : SVG.chevronRight) +
        '<span>' + esc(toggleLabel) + '</span></button>'
      );
      if (isPreviewOpen) {
        const looksLikeDiff = kind === 'diff' || rawPreviewText.includes('\\n+') || rawPreviewText.includes('\\n-');
        out.push(
          '<div class="code-preview" data-scroll-key="approval:' + esc(approval.promptId) + '">' +
          (looksLikeDiff ? formatDiffHtml(rawPreviewText) : esc(rawPreviewText)) +
          '</div>'
        );
      }
    }
    if (hasChoices) {
      out.push('<div class="choice-row">');
      approval.choices.forEach((choice, idx) => {
        const primary = idx === 0 && approval.riskLevel !== 'high' ? ' btn-primary' : '';
        const btnText = sendingApproval ? 'Sending…' : (choice.shortLabel || choice.label);
        out.push(
          '<button type="button" class="approval-choice-btn' + primary + '"' +
          (sendingApproval ? ' disabled' : '') +
          ' title="' + esc(choice.label) + '"' +
          ' data-term="' + esc(approval.terminalId) + '"' +
          ' data-prompt-id="' + esc(approval.promptId) + '"' +
          ' data-val="' + esc(choice.value) + '">' +
          esc(btnText) + '</button>'
        );
      });
      out.push('</div>');
    }
    out.push(
      '<form class="custom-reply-row" data-approval-form="' + esc(approval.terminalId) + '" data-prompt-id="' + esc(approval.promptId) + '">' +
      '<input type="text" name="customReply" placeholder="' + (hasChoices ? 'Or type a reply…' : 'Reply…') + '" value="' + esc(ui.customApprovalReply) + '"' + (sendingApproval ? ' disabled' : '') + ' />' +
      '<button type="submit"' + (sendingApproval ? ' disabled' : '') + '>' + (sendingApproval ? 'Sending…' : 'Send') + '</button>' +
      '</form>'
    );
    out.push('</div>');
    return out.join('');
  }

  function updateHeader() {
    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.classList.toggle('btn-active', btn.getAttribute('data-preset') === ui.widthPreset);
    });
    if (ui.busyMessage) {
      busyBar.hidden = false;
      busyBar.textContent = ui.busyMessage;
    } else {
      busyBar.hidden = true;
      busyBar.textContent = '';
    }
    const hud = ui.hud;
    if (!hud) {
      topDot.removeAttribute('data-phase');
      topDot.removeAttribute('data-syncing');
      topPhase.textContent = 'Idle';
      return;
    }
    topDot.setAttribute('data-phase', hud.whereWeAre.phase);
    topDot.setAttribute('data-syncing', hud.narrative && hud.narrative.updating ? 'true' : 'false');
    topPhase.textContent = shortPhaseLabel(hud.whereWeAre.phase);
  }

  function render() {
    updateHeader();
    const hud = ui.hud;
    if (!hud) {
      pinnedEl.innerHTML = '';
      root.innerHTML = '<div class="hud-pane"><p class="empty-note">Waiting for session…</p></div>';
      return;
    }

    const prevScroll = root.scrollTop;
    const savedPreviewScrolls = new Map();
    root.querySelectorAll('.code-preview[data-scroll-key]').forEach((el) => {
      const k = el.getAttribute('data-scroll-key');
      if (k && (el.scrollTop > 0 || el.scrollLeft > 0)) {
        savedPreviewScrolls.set(k, { top: el.scrollTop, left: el.scrollLeft });
      }
    });

    const narrative = hud.narrative;
    const goalText = (narrative && narrative.goal) || hud.workstreamName || 'Current workstream';
    pinnedEl.innerHTML = '<section class="goal-header">' +
      '<p class="goal-label">Goal</p>' +
      '<p class="goal-text">' + esc(goalText) + '</p>' +
      '</section>';

    // Track approval prompt transitions
    const approval = hud.whatsGoingOn.activeApproval;
    let scrollToNewApproval = false;
    if (!approval || approval.promptId !== ui.pendingApprovalPromptId) {
      if (ui.pendingApprovalPromptId) {
        ui.pendingApprovalPromptId = null;
        ui.customApprovalReply = '';
      }
    }
    if (approval && approval.promptId !== ui.lastSeenApprovalPromptId) {
      ui.lastSeenApprovalPromptId = approval.promptId;
      for (const key of [...ui.approvalPreviewOpen.keys()]) {
        if (key !== approval.promptId) ui.approvalPreviewOpen.delete(key);
      }
      scrollToNewApproval = true;
    } else if (!approval) {
      ui.lastSeenApprovalPromptId = null;
      ui.approvalPreviewOpen.clear();
    }

    // Build step list (falling back to agent steps if narrative is absent)
    let allSteps = narrative && Array.isArray(narrative.steps)
      ? narrative.steps.map((s) => ({
          id: s.id,
          title: s.title,
          status: s.status,
          details: Array.isArray(s.details) ? s.details : [],
        }))
      : hud.whereWeAre.steps.map((s, idx) => ({
          id: 'agent-' + idx,
          title: s.title,
          status: s.status === 'pending' ? 'upcoming' : s.status,
          details: [],
        }));

    // Ensure approval always attaches to an active "Now" step (before any upcoming steps)
    if (approval && !allSteps.some((s) => s.status === 'in_progress')) {
      const anchorStep = {
        id: 'approval-anchor',
        title: approval.headline || 'Waiting for approval',
        status: 'in_progress',
        details: [],
      };
      const upcomingIdx = allSteps.findIndex((s) => s.status === 'upcoming');
      allSteps = upcomingIdx < 0
        ? [...allSteps, anchorStep]
        : [...allSteps.slice(0, upcomingIdx), anchorStep, ...allSteps.slice(upcomingIdx)];
    }

    // Partition leading done steps so older completed history folds cleanly into "▸ N earlier"
    let leadingDoneCount = 0;
    while (leadingDoneCount < allSteps.length && allSteps[leadingDoneCount].status === 'done') {
      leadingDoneCount += 1;
    }
    const hiddenEarlierCount = leadingDoneCount > MAX_VISIBLE_DONE
      ? leadingDoneCount - MAX_VISIBLE_DONE
      : 0;
    const visibleSteps = hiddenEarlierCount > 0 && !ui.showEarlier
      ? allSteps.slice(hiddenEarlierCount)
      : allSteps;

    const parts = ['<div class="hud-pane">'];

    if (hiddenEarlierCount > 0) {
      parts.push('<button type="button" class="earlier-toggle" id="toggle-earlier-btn" aria-expanded="' + ui.showEarlier + '">' +
        (ui.showEarlier ? SVG.chevronDown : SVG.chevronRight) +
        '<span>' + (ui.showEarlier ? 'Hide ' + hiddenEarlierCount + ' earlier' : hiddenEarlierCount + ' earlier') + '</span></button>');
    }

    if (visibleSteps.length === 0) {
      parts.push('<p class="empty-note">Waiting for next step…</p>');
    } else {
      parts.push('<ol class="step-timeline">');
      visibleSteps.forEach((step) => {
        const isNow = step.status === 'in_progress';
        const hasApprovalHere = Boolean(approval && isNow);
        const hasDetails = step.details && step.details.length > 0;
        const isExpanded = hasDetails && ui.expandedSteps.has(step.id);
        const icon = step.status === 'done'
          ? SVG.stepDone
          : isNow
            ? SVG.stepActive
            : SVG.stepPending;

        parts.push('<li class="step-node" data-status="' + esc(step.status) + '"' + (hasApprovalHere ? ' data-approval="true"' : '') + '>');
        parts.push('<span class="step-marker" aria-hidden="true">' + icon + '</span>');
        parts.push('<div class="step-body">');
        if (hasDetails) {
          parts.push('<button type="button" class="step-title-btn" data-toggle-step="' + esc(step.id) + '" aria-expanded="' + isExpanded + '">' +
            '<span>' + esc(step.title) + '</span>' +
            '<span class="step-detail-count">' + (isExpanded ? '−' : '+' + step.details.length) + '</span>' +
            '</button>');
          if (isExpanded) {
            parts.push('<ul class="step-details">' + step.details.map((d) => '<li>' + esc(d) + '</li>').join('') + '</ul>');
          }
        } else {
          parts.push('<span class="step-title-static">' + esc(step.title) + '</span>');
        }
        if (hasApprovalHere) {
          parts.push(renderApprovalCardHtml(approval));
        }
        parts.push('</div>');
        parts.push('</li>');
      });
      parts.push('</ol>');
    }

    parts.push('</div>');
    root.innerHTML = parts.join('');

    if (scrollToNewApproval) {
      const card = document.getElementById('active-approval-card');
      if (card && typeof card.scrollIntoView === 'function') {
        card.scrollIntoView({ block: 'nearest' });
      }
    } else {
      root.scrollTop = prevScroll;
    }

    if (savedPreviewScrolls.size > 0) {
      root.querySelectorAll('.code-preview[data-scroll-key]').forEach((el) => {
        const saved = savedPreviewScrolls.get(el.getAttribute('data-scroll-key'));
        if (saved) {
          el.scrollTop = saved.top;
          el.scrollLeft = saved.left;
        }
      });
    }
  }

  document.querySelector('.hud-topbar').addEventListener('click', (e) => {
    const target = e.target.closest('button');
    if (!target) return;
    const preset = target.getAttribute('data-preset');
    if (preset) {
      ui.widthPreset = preset;
      updateHeader();
      post('select-preset', { preset });
      return;
    }
    if (target.id === 'close-hud-btn') {
      post('close-hud');
    }
  });

  root.addEventListener('click', (e) => {
    if (e.target.closest('#toggle-earlier-btn')) {
      ui.showEarlier = !ui.showEarlier;
      render();
      return;
    }

    const stepBtn = e.target.closest('[data-toggle-step]');
    if (stepBtn) {
      const id = stepBtn.getAttribute('data-toggle-step');
      if (id) {
        if (ui.expandedSteps.has(id)) ui.expandedSteps.delete(id);
        else ui.expandedSteps.add(id);
        render();
      }
      return;
    }

    const previewBtn = e.target.closest('[data-toggle-approval-preview]');
    if (previewBtn) {
      const promptId = previewBtn.getAttribute('data-toggle-approval-preview');
      if (promptId) {
        const curOpen = ui.approvalPreviewOpen.has(promptId)
          ? ui.approvalPreviewOpen.get(promptId)
          : Boolean(ui.hud && ui.hud.whatsGoingOn && ui.hud.whatsGoingOn.activeApproval && ui.hud.whatsGoingOn.activeApproval.riskLevel === 'high');
        ui.approvalPreviewOpen.set(promptId, !curOpen);
        render();
      }
      return;
    }

    const choiceBtn = e.target.closest('.approval-choice-btn');
    if (choiceBtn) {
      const promptId = choiceBtn.getAttribute('data-prompt-id');
      if (ui.pendingApprovalPromptId === promptId) return;
      ui.pendingApprovalPromptId = promptId;
      render();
      post('respond-approval', {
        terminalId: choiceBtn.getAttribute('data-term'),
        promptId,
        value: choiceBtn.getAttribute('data-val'),
        isChoice: true,
      });
    }
  });

  root.addEventListener('input', (e) => {
    if (e.target && e.target.name === 'customReply') {
      ui.customApprovalReply = e.target.value;
    }
  });

  function flushPendingHudIfIdle() {
    if (ui.pendingHud !== null && !pointerDownInRoot && !isTypingInField() && !hasNonEmptySelection()) {
      ui.hud = ui.pendingHud;
      ui.pendingHud = null;
      ui.lastRenderedSignature = ui.hud ? JSON.stringify(ui.hud) : '';
      render();
    }
  }

  let pointerDownInRoot = false;
  root.addEventListener('pointerdown', () => {
    pointerDownInRoot = true;
  });
  window.addEventListener('pointerup', () => {
    if (!pointerDownInRoot) return;
    pointerDownInRoot = false;
    setTimeout(flushPendingHudIfIdle, 0);
  });

  root.addEventListener('focusout', () => {
    setTimeout(flushPendingHudIfIdle, 60);
  });

  document.addEventListener('selectionchange', () => {
    if (!hasNonEmptySelection()) setTimeout(flushPendingHudIfIdle, 60);
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'F1') {
      e.preventDefault();
      post('shortcut', { shortcut: 'help' });
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'p') { e.preventDefault(); post('shortcut', { shortcut: 'workstreams' }); return; }
      if (k === 'l') { e.preventDefault(); post('shortcut', { shortcut: 'views' }); return; }
      if (k === 'n') { e.preventDefault(); post('shortcut', { shortcut: 'notes' }); return; }
    }
    if (e.key === 'Escape' && !isTypingInField()) {
      post('shortcut', { shortcut: 'focus-terminal' });
    }
  });

  root.addEventListener('submit', (e) => {
    const form = e.target.closest('[data-approval-form]');
    if (!form) return;
    e.preventDefault();
    const val = ui.customApprovalReply.trim();
    if (!val) return;
    const promptId = form.getAttribute('data-prompt-id');
    if (ui.pendingApprovalPromptId === promptId) return;
    ui.pendingApprovalPromptId = promptId;
    render();
    post('respond-approval', {
      terminalId: form.getAttribute('data-approval-form'),
      promptId,
      value: val,
      isChoice: false,
    });
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.nonce !== NONCE) return;
    if (msg.type === 'hud:theme') {
      document.documentElement.setAttribute('data-theme', msg.theme === 'light' ? 'light' : 'dark');
    } else if (msg.type === 'hud:preset') {
      ui.widthPreset = msg.preset;
      updateHeader();
    } else if (msg.type === 'hud:busy') {
      ui.busyMessage = msg.message || null;
      updateHeader();
    } else if (msg.type === 'hud:state') {
      const prevId = ui.hud && ui.hud.workstreamId;
      const nextId = msg.state && msg.state.workstreamId;
      const nextSig = msg.state ? JSON.stringify(msg.state) : '';
      if (prevId !== nextId) {
        ui.showEarlier = false;
        ui.expandedSteps.clear();
        ui.approvalPreviewOpen.clear();
        ui.customApprovalReply = '';
        ui.pendingApprovalPromptId = null;
        ui.lastSeenApprovalPromptId = null;
      } else if (nextSig === ui.lastRenderedSignature && ui.pendingHud === null) {
        ui.hud = msg.state;
        updateHeader();
        return;
      }
      if ((isTypingInField() || pointerDownInRoot || hasNonEmptySelection()) && prevId === nextId) {
        ui.pendingHud = msg.state;
        updateHeader();
      } else {
        ui.pendingHud = null;
        ui.hud = msg.state;
        ui.lastRenderedSignature = nextSig;
        render();
      }
    }
  });

  post('hud-ready');
})();
</script>
</body>
</html>`
}

function isValidHarnessKind(val: unknown): val is AgentHarnessKind {
  return val === 'claude' || val === 'codex' || val === 'agy'
}

export function createSupervisorHudController(
  iframe: HTMLIFrameElement,
  initialTheme: 'dark' | 'light',
  callbacks: SupervisorHudHostCallbacks,
): SupervisorHudController {
  const nonce = randomHexNonce()
  let frameReady = false
  let latestTheme: 'dark' | 'light' = initialTheme
  let latestPreset: HudWidthPreset | null = 'compact'
  let latestAutoRisky = false
  let latestBusy: string | null = null
  let latestState: WorkstreamSupervisorHudState | null = null

  function postToFrame(type: string, payload: Record<string, unknown>) {
    if (!frameReady || !iframe.contentWindow) return
    iframe.contentWindow.postMessage({ nonce, type, ...payload }, '*')
  }

  function flushAllToFrame() {
    postToFrame('hud:theme', { theme: latestTheme })
    postToFrame('hud:preset', { preset: latestPreset })
    postToFrame('hud:auto-risky', { enabled: latestAutoRisky })
    postToFrame('hud:busy', { message: latestBusy })
    postToFrame('hud:state', { state: latestState })
  }

  const onWindowMessage = (event: MessageEvent) => {
    if (event.source !== iframe.contentWindow) return
    if (event.origin !== 'null') return
    const data = event.data as Record<string, unknown> | null
    if (!data || typeof data !== 'object' || data.nonce !== nonce) return

    const action = typeof data.action === 'string' ? data.action : ''
    if (action === 'hud-ready') {
      frameReady = true
      flushAllToFrame()
      return
    }
    if (action === 'select-preset') {
      const p = data.preset
      if (p === 'compact' || p === 'split' || p === 'wide') {
        callbacks.onSelectPreset(p)
      }
      return
    }
    if (action === 'close-hud') {
      callbacks.onCloseHud()
      return
    }
    if (action === 'open-file') {
      if (typeof data.path === 'string' && data.path.trim()) {
        callbacks.onOpenFileInReader(data.path.trim().slice(0, 1024))
      }
      return
    }
    if (action === 'send-to-builder') {
      if (typeof data.prompt === 'string' && data.prompt.trim()) {
        const preferred = isValidHarnessKind(data.preferredBuilder) ? data.preferredBuilder : undefined
        void callbacks.onSendPromptToBuilder(data.prompt.trim().slice(0, 4000), preferred)
      }
      return
    }
    if (action === 'respond-approval') {
      if (
        typeof data.terminalId === 'string'
        && typeof data.promptId === 'string'
        && typeof data.value === 'string'
        && data.value.trim()
      ) {
        void callbacks.onRespondApproval({
          terminalId: data.terminalId,
          promptId: data.promptId,
          value: data.value.trim().slice(0, 2000),
          isChoice: data.isChoice === true,
        })
      }
      return
    }
    if (action === 'run-deep-check') {
      const kind = isValidHarnessKind(data.kind) ? data.kind : undefined
      void callbacks.onRunDeepCheck(kind)
      return
    }
    if (action === 'start-interactive-verify') {
      if (isValidHarnessKind(data.kind)) {
        void callbacks.onStartInteractiveVerify(data.kind)
      }
      return
    }
    if (action === 'open-dossier') {
      const kind = isValidHarnessKind(data.kind) ? data.kind : undefined
      void callbacks.onOpenDossier(kind)
      return
    }
    if (action === 'toggle-auto-risky') {
      callbacks.onToggleAutoCheckRisky(Boolean(data.enabled))
      return
    }
    if (action === 'shortcut') {
      const shortcut = data.shortcut
      if (shortcut === 'workstreams' || shortcut === 'views' || shortcut === 'notes' || shortcut === 'help' || shortcut === 'focus-terminal') {
        callbacks.onShortcut?.(shortcut)
      }
    }
  }

  window.addEventListener('message', onWindowMessage)
  let disposed = false
  const hudHtml = buildHudSrcdoc(nonce, initialTheme)
  const registerFrame = window.gogoagent?.frames?.registerSandboxedHtml
  if (typeof registerFrame === 'function') {
    void registerFrame({ html: hudHtml, kind: 'hud' })
      .then((frameUrl) => {
        if (!disposed) iframe.src = frameUrl
      })
      .catch(() => {
        if (!disposed) iframe.srcdoc = hudHtml
      })
  } else {
    iframe.srcdoc = hudHtml
  }

  return {
    setTheme(theme) {
      latestTheme = theme
      postToFrame('hud:theme', { theme })
    },
    setWidthPreset(preset) {
      latestPreset = preset
      postToFrame('hud:preset', { preset })
    },
    setAutoCheckRisky(enabled) {
      latestAutoRisky = enabled
      postToFrame('hud:auto-risky', { enabled })
    },
    setBusyMessage(message) {
      latestBusy = message
      postToFrame('hud:busy', { message })
    },
    updateState(state) {
      latestState = state
      postToFrame('hud:state', { state })
    },
    dispose() {
      disposed = true
      window.removeEventListener('message', onWindowMessage)
    },
  }
}
