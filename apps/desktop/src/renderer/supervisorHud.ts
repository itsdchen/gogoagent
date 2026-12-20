import type {
  AgentHarnessKind,
  SupervisorHudMilestone,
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
  onShortcut?: (shortcut: 'workstreams' | 'views' | 'notes' | 'previous-workstream' | 'next-waiting' | 'help' | 'focus-terminal') => void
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
    --bg: #181b20;
    --surface: rgba(255, 255, 255, 0.028);
    --surface-hover: rgba(255, 255, 255, 0.055);
    --surface-active: rgba(255, 255, 255, 0.085);
    --code-bg: #101216;
    --border: #30343b;
    --border-strong: rgba(227, 233, 244, 0.16);
    --rail: #373c44;
    --fg: #eef1f6;
    --fg-muted: #b3bdca;
    --fg-dim: #a2adbc;
    --accent: #6ea8ff;
    --accent-bg: rgba(110, 168, 255, 0.11);
    --accent-border: rgba(110, 168, 255, 0.28);
    --green: #6bbc9c;
    --green-bg: rgba(70, 201, 125, 0.08);
    --amber: #f1bf75;
    --amber-bg: #28241e;
    --amber-border: #534330;
    --red: #f47c7c;
    --red-bg: rgba(244, 124, 124, 0.09);
    --red-border: rgba(244, 124, 124, 0.28);
    --diff-add-bg: rgba(70, 201, 125, 0.12);
    --diff-add-fg: #8ce5b0;
    --diff-del-bg: rgba(244, 124, 124, 0.13);
    --diff-del-fg: #ffb0b0;
    --choice-bg: rgba(255,255,255,0.075);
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
    --fg-dim: #5b6b80;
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
    --choice-bg: #ffffff;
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
    font-family: "Noto Sans", Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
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

  .ic { width: 14px; height: 14px; flex-shrink: 0; display: inline-block; vertical-align: middle; }
  .ic-sm { width: 12px; height: 12px; flex-shrink: 0; display: inline-block; }

  /* Minimal Top Header */
  .hud-topbar {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    padding: 14px 12px 15px 16px;
    border-bottom: 1px solid var(--border);
    background: var(--bg);
    flex-shrink: 0;
    min-width: 0;
  }
  .hud-topbar:has(.goal-text[hidden]) { padding-block: 6px; }

  .hud-title-group {
    display: grid;
    align-self: center;
    gap: 6px;
    min-width: 0;
  }

  .goal-text {
    min-width: 0;
    max-height: 36vh;
    overflow: auto;
    margin: 0;
    font-size: 17px;
    font-weight: 600;
    letter-spacing: -0.018em;
    line-height: 1.38;
    text-wrap: balance;
    overflow-wrap: anywhere;
  }

  .hud-phase {
    font-size: 12px;
    font-weight: 600;
    color: var(--amber);
  }

  @media (max-height: 360px) {
    .hud-topbar { padding-block: 8px; }
    .goal-text { font-size: 14px; }
  }

  .hud-controls {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .preset-group {
    position: absolute;
    inset: 36px 12px auto auto;
    margin: 0;
    padding: 4px;
    border-radius: 7px;
    border: 1px solid var(--border-strong);
    background: var(--bg);
    box-shadow: 0 5px 18px rgba(0,0,0,0.15);
  }

  .preset-group button {
    border: 0;
    background: transparent;
    border-radius: 4px;
    display: flex;
    justify-content: start;
    width: 100%;
    padding: 7px 12px;
    font-size: 12px;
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
    padding: 14px 15px 16px;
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
    padding-bottom: 10px;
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
    font-size: 13.25px;
    line-height: 1.42;
    font-weight: 400;
    color: var(--fg-muted);
    border-radius: 4px;
  }
  .step-title-btn:hover:not(:disabled) {
    background: transparent;
    color: var(--fg);
  }
  .step-title-btn span { overflow-wrap: anywhere; }
  .step-node[data-status="done"] .step-title-btn {
    color: var(--fg-dim);
  }
  .step-node[data-status="done"] .step-title-btn:hover {
    color: var(--fg-muted);
  }
  .step-node[data-status="in_progress"] .step-title-btn {
    color: var(--fg);
    font-weight: 600;
  }
  .step-title-btn svg { color: var(--fg-dim); }
  .step-summary, .step-evidence, .step-chat {
    color: var(--fg-muted);
    font-size: 13px;
    overflow-wrap: anywhere;
    margin: 4px 0 0;
  }
  .step-evidence { margin-top: 9px; font-weight: 600; }
  .step-title-btn.earlier-question {
    margin-top: 14px;
    padding-top: 10px;
    border-top: 1px solid var(--border);
    border-radius: 0;
    color: var(--fg-muted);
    font-size: 12px;
  }
  .step-chat { margin: 10px 0 4px; }
  .step-chat p { margin: 4px 0 9px; white-space: pre-wrap; }
  .step-chat strong { color: var(--fg); font-weight: 600; }
  .step-chat [data-question] { display: flex; gap: 5px; }
  .step-chat input {
    min-width: 0;
    flex: 1;
    padding: 7px 8px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: var(--surface);
  }
  .step-chat .error { color: var(--red); }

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
    margin-top: 12px;
    padding: 12px 13px;
    border: 1px solid var(--amber-border);
    border-radius: 9px;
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
  }
  .approval-card[data-risk="high"] .approval-kicker { color: var(--red); }

  .approval-headline {
    font-size: 14.5px;
    font-weight: 600;
    line-height: 1.38;
    color: var(--fg);
    margin: 0 0 4px 0;
    word-break: break-word;
    letter-spacing: -0.012em;
  }

  .approval-why {
    margin: 0 0 9px 0;
    font-size: 12.5px;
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
    font-size: 12px;
    font-weight: 500;
    color: var(--amber);
    border-radius: 4px;
  }
  .approval-card[data-risk="high"] .approval-raw-toggle { color: var(--red); }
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
  .approval-choice-btn {
    flex: 1 1 6rem;
    min-width: 0;
    padding: 7px 8px;
    overflow-wrap: anywhere;
    font-size: 13px;
    font-weight: 600;
    background: var(--choice-bg);
  }
  .approval-choice-btn:hover:not(:disabled) {
    border-color: var(--fg-muted);
    background: var(--surface-active);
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
      <h1 id="top-goal" class="goal-text" hidden></h1>
      <span id="top-phase" class="hud-phase" role="status" hidden></span>
    </div>
    <div class="hud-controls">
      <button type="button" class="icon-close-btn" popovertarget="hud-widths" aria-label="Panel width" title="Panel width">
        <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2 5v14M22 5v14M5 12h14M9 8l-4 4 4 4M15 8l4 4-4 4"/>
        </svg>
      </button>
      <div id="hud-widths" popover="auto" class="preset-group" role="group" aria-label="Panel width">
        <button type="button" data-preset="compact">Compact · 1/3</button>
        <button type="button" data-preset="split">Half · 1/2</button>
        <button type="button" data-preset="wide">Wide · 2/3</button>
      </div>
      <button type="button" id="close-hud-btn" class="icon-close-btn" title="Hide progress and approvals" aria-label="Hide progress and approvals">
        <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
  </header>
  <div id="busy-bar" class="hud-busy-bar" hidden></div>
  <main id="hud-root" class="hud-scroll">
    <div class="hud-pane"><p class="empty-note">Waiting for session…</p></div>
  </main>

<script>
(() => {
  const NONCE = ${JSON.stringify(nonce)};
  const root = document.getElementById('hud-root');
  const topGoal = document.getElementById('top-goal');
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

  const TARGET_VISIBLE_STEPS = 3;

  const ui = {
    hud: null,
    lastRenderedSignature: '',
    pendingHud: null,
    widthPreset: 'compact',
    busyMessage: null,
    showEarlier: false,
    earlierStepIds: [],
    expandedSteps: new Set(),
    questions: new Map(),
    approvalPreviewOpen: new Map(),
    customApprovalReply: '',
    approvalError: '',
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

  function detailList(items) {
    return items.length
      ? '<ul class="step-details">' + items.map((item) => '<li>' + esc(item) + '</li>').join('') + '</ul>'
      : '';
  }

  function questionFor(id) {
    if (!ui.questions.has(id)) ui.questions.set(id, { draft: '', turns: [], pending: false, error: '', title: '' });
    return ui.questions.get(id);
  }

  function renderQuestion(id) {
    const chat = questionFor(id);
    const replies = chat.turns.map((turn) =>
      '<strong>' + esc(turn.question) + '</strong><p>' + esc(turn.answer) + '</p>'
    ).join('');
    if (chat.pending) return replies + '<strong>' + esc(chat.draft) + '</strong><p role="status">Asking Codex…</p>';
    return replies + (chat.error ? '<p class="error" role="alert">' + esc(chat.error) + '</p>' : '') +
      '<div data-question="' + esc(id) + '">' +
      '<input type="text" name="question" aria-label="Ask about this step" placeholder="Ask about this step…" maxlength="700" autocomplete="off" value="' + esc(chat.draft) + '">' +
      '<button type="button" title="Ask Codex in read-only mode without interrupting the agent">Ask</button></div>';
  }

  function updateQuestion(id) {
    const el = Array.from(root.querySelectorAll('[data-chat]')).find((node) => node.dataset.chat === id);
    if (el) el.innerHTML = renderQuestion(id);
  }

  // Polls also carry timestamps, diagnostics and file activity. Only redraw visible changes.
  function hudSignature(hud) {
    if (!hud) return '';
    const steps = hud.narrative?.steps.map((step) => ui.expandedSteps.has(step.id)
      ? step
      : [step.id, step.title, step.status, step.status === 'in_progress' && step.summary]);
    return JSON.stringify([hud.workstreamId, hud.workstreamName, hud.narrative?.goal,
      steps || hud.whereWeAre.steps, hud.whatsGoingOn.activeApproval]);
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
    if (ui.approvalError) out.push('<p class="approval-failure" role="alert">' + esc(ui.approvalError) + '</p>');
    if (hasChoices) {
      out.push('<div class="choice-row">');
      approval.choices.forEach((choice) => {
        const btnText = sendingApproval ? 'Sending…' : (choice.shortLabel || choice.label);
        out.push(
          '<button type="button" class="approval-choice-btn"' +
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
      '<div class="custom-reply-row" data-approval-form="' + esc(approval.terminalId) + '" data-prompt-id="' + esc(approval.promptId) + '">' +
      '<input type="text" name="customReply" placeholder="' + (hasChoices ? 'Or type a reply…' : 'Reply…') + '" value="' + esc(ui.customApprovalReply) + '"' + (sendingApproval ? ' disabled' : '') + ' />' +
      '<button type="button"' + (sendingApproval ? ' disabled' : '') + '>' + (sendingApproval ? 'Sending…' : 'Send') + '</button>' +
      '</div>'
    );
    out.push('</div>');
    return out.join('');
  }

  // Keep the waiting status pinned when the user scrolls away from the request.
  let offscreenApprovalId = null;
  const approvalObserver = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.target.isConnected) continue;
      offscreenApprovalId = entry.isIntersecting ? null : entry.target.dataset.promptId;
      updateHeader();
    }
  }, { root, rootMargin: '-20px 0px' });

  function headerNotice(hud) {
    if (!hud) return '';
    const { phase, verification } = hud.whereWeAre;
    if (phase === 'waiting_approval') {
      const approval = hud.whatsGoingOn.activeApproval;
      if (!approval || !approvalObserver || approval.riskLevel === 'high' || approval.promptId === offscreenApprovalId) {
        return 'Needs approval';
      }
    }
    if (phase === 'claimed_done' && verification === 'failed') return 'Checks failed';
    if (phase === 'claimed_done' && verification === 'incomplete') return 'Verification incomplete';
    return '';
  }

  function updateHeader() {
    document.querySelectorAll('[data-preset]').forEach((btn) => {
      const selected = btn.getAttribute('data-preset') === ui.widthPreset;
      btn.classList.toggle('btn-active', selected);
      btn.setAttribute('aria-pressed', String(selected));
    });
    if (ui.busyMessage) {
      busyBar.hidden = false;
      busyBar.textContent = ui.busyMessage;
    } else {
      busyBar.hidden = true;
      busyBar.textContent = '';
    }
    const notice = headerNotice(ui.pendingHud || ui.hud);
    topPhase.hidden = !notice;
    if (topPhase.textContent !== notice) topPhase.textContent = notice;
  }

  function render() {
    approvalObserver?.disconnect();
    const hud = ui.hud;
    const activeApproval = hud?.whatsGoingOn.activeApproval;
    if (!activeApproval || activeApproval.promptId !== offscreenApprovalId) {
      offscreenApprovalId = null;
    }
    updateHeader();
    const goal = hud?.narrative?.goal;
    const title = goal && goal !== hud.workstreamName ? goal : '';
    topGoal.hidden = !title;
    if (topGoal.textContent !== title) topGoal.textContent = title;
    ui.lastRenderedSignature = hudSignature(hud);
    if (!hud) {
      root.innerHTML = '<div class="hud-pane"><p class="empty-note">Waiting for session…</p></div>';
      return;
    }

    const prevScroll = root.scrollTop;
    const field = document.activeElement;
    const editing = field?.name === 'question' && field.closest('[data-question]')?.dataset.question;
    const caret = editing && [field.selectionStart, field.selectionEnd, field.selectionDirection];
    const savedPreviewScrolls = new Map();
    root.querySelectorAll('.code-preview[data-scroll-key]').forEach((el) => {
      const k = el.getAttribute('data-scroll-key');
      if (k && (el.scrollTop > 0 || el.scrollLeft > 0)) {
        savedPreviewScrolls.set(k, { top: el.scrollTop, left: el.scrollLeft });
      }
    });

    const narrative = hud.narrative;
    const stepIds = new Set(narrative?.steps.map(step => step.id));
    for (const [id, chat] of ui.questions) {
      if (!stepIds.has(id) && !chat.pending && !chat.turns.length && !chat.draft) {
        ui.questions.delete(id);
        ui.expandedSteps.delete(id);
      }
    }
    // Track approval prompt transitions
    const approval = hud.whatsGoingOn.activeApproval;
    let scrollToNewApproval = false;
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
          summary: s.summary,
          recentActivity: s.recentActivity,
          canAsk: true,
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
    const hiddenEarlierCount = Math.max(0, Math.min(leadingDoneCount - 1, allSteps.length - TARGET_VISIBLE_STEPS));
    ui.earlierStepIds = allSteps.slice(0, hiddenEarlierCount).map(step => step.id);
    if (ui.earlierStepIds.some(id => ui.expandedSteps.has(id))) ui.showEarlier = true;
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
        const isExpanded = ui.expandedSteps.has(step.id);
        const icon = step.status === 'done'
          ? SVG.stepDone
          : isNow
            ? SVG.stepActive
            : SVG.stepPending;

        parts.push('<li class="step-node" data-status="' + esc(step.status) + '"' + (hasApprovalHere ? ' data-approval="true"' : '') + '>');
        parts.push('<span class="step-marker" aria-hidden="true">' + icon + '</span>');
        parts.push('<div class="step-body">');
        if (step.canAsk) {
          parts.push('<button type="button" class="step-title-btn" data-toggle-step="' + esc(step.id) + '" aria-expanded="' + isExpanded + '">' +
            '<span>' + esc(step.title) + '</span>' +
            (isExpanded ? SVG.chevronDown : SVG.chevronRight) +
            '</button>');
        } else {
          parts.push('<span class="step-title-btn">' + esc(step.title) + '</span>');
        }
        if ((isNow || isExpanded) && step.summary && step.summary !== step.title) {
          parts.push('<p class="step-summary">' + esc(step.summary) + '</p>');
        }
        if (hasApprovalHere) {
          parts.push(renderApprovalCardHtml(approval));
        }
        if (isExpanded) {
          questionFor(step.id).title = step.title;
          parts.push(detailList(step.details));
          if (step.recentActivity && step.recentActivity.length) {
            parts.push('<p class="step-evidence">Recent activity this turn</p>' + detailList(step.recentActivity));
          }
          if (!step.details.length && !step.recentActivity?.length && !step.summary) {
            parts.push('<p class="step-summary">No details recorded yet.</p>');
          }
          parts.push('<div class="step-chat" data-chat="' + esc(step.id) + '">' + renderQuestion(step.id) + '</div>');
        }
        parts.push('</div>');
        parts.push('</li>');
      });
      parts.push('</ol>');
    }

    // A temporary milestone can be replaced while its independent question
    // is still running. Keep the conversation under its original title.
    for (const [id, chat] of ui.questions) {
      if (stepIds.has(id)) continue;
      const expanded = ui.expandedSteps.has(id);
      const label = expanded ? 'Earlier question' : chat.draft || chat.turns.at(-1)?.question || 'Earlier question';
      parts.push('<button type="button" class="step-title-btn earlier-question" title="' + esc(chat.title) + '" data-toggle-step="' + esc(id) + '" aria-expanded="' + expanded + '">' +
        '<span>' + esc(label) + '</span>' + (expanded ? SVG.chevronDown : SVG.chevronRight) + '</button>');
      if (expanded) parts.push('<div class="step-chat" data-chat="' + esc(id) + '">' + renderQuestion(id) + '</div>');
    }

    parts.push('</div>');
    root.innerHTML = parts.join('');
    const card = approval && document.getElementById('active-approval-card');
    if (card && approvalObserver) {
      card.dataset.promptId = approval.promptId;
      approvalObserver.observe(card);
    }

    if (editing) {
      const input = Array.from(root.querySelectorAll('[data-question]'))
        .find(row => row.dataset.question === editing)?.querySelector('input');
      input?.focus({ preventScroll: true });
      input?.setSelectionRange(...caret);
    }
    if (scrollToNewApproval && card) {
      card.scrollIntoView?.({ block: 'nearest' });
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
      document.getElementById('hud-widths').hidePopover();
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
    const sendBtn = e.target.closest('[data-question] button, [data-approval-form] button');
    if (sendBtn) {
      sendReply(sendBtn.parentElement);
      return;
    }
    if (e.target.closest('#toggle-earlier-btn')) {
      ui.showEarlier = !ui.showEarlier;
      if (!ui.showEarlier) ui.earlierStepIds.forEach(id => ui.expandedSteps.delete(id));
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
        Array.from(root.querySelectorAll('[data-toggle-step]'))
          .find((btn) => btn.dataset.toggleStep === id)?.focus({ preventScroll: true });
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
      ui.approvalError = '';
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

  root.addEventListener('focusin', (e) => {
    if (e.target.name === 'question') {
      post('focus-question', { workstreamId: ui.hud.workstreamId, stepId: e.target.closest('[data-question]').dataset.question });
    }
  });

  root.addEventListener('input', (e) => {
    if (e.target && e.target.name === 'customReply') {
      ui.customApprovalReply = e.target.value;
    } else if (e.target.name === 'question') {
      questionFor(e.target.closest('[data-question]').dataset.question).draft = e.target.value;
    }
  });

  function flushPendingHudIfIdle() {
    if (ui.pendingHud !== null && !pointerDownInRoot && !isTypingInField() && !hasNonEmptySelection()) {
      ui.hud = ui.pendingHud;
      ui.pendingHud = null;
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
    if (e.key === 'Enter' && !e.isComposing && !e.repeat && e.target.matches('input')) {
      const row = e.target.closest('[data-question], [data-approval-form]');
      if (row) {
        e.preventDefault();
        sendReply(row);
        return;
      }
    }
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
      if (k === 'b') { e.preventDefault(); post('shortcut', { shortcut: 'previous-workstream' }); return; }
      if (k === 'j') { e.preventDefault(); post('shortcut', { shortcut: 'next-waiting' }); return; }
    }
    if (e.key === 'Escape' && !isTypingInField() && !document.querySelector(':popover-open')) {
      post('shortcut', { shortcut: 'focus-terminal' });
    }
  });

  // The opaque HUD frame disallows form submission, including local submit handlers.
  function sendReply(form) {
    const val = form.querySelector('input').value.trim();
    if (!val) return;
    if (form.matches('[data-question]')) {
      const stepId = form.dataset.question;
      const chat = questionFor(stepId);
      if (chat.pending || !ui.hud) return;
      chat.pending = true;
      chat.draft = val;
      chat.error = '';
      updateQuestion(stepId);
      post('ask-milestone', { workstreamId: ui.hud.workstreamId, stepId, question: val });
      return;
    }
    if (!form.matches('[data-approval-form]')) return;
    const promptId = form.getAttribute('data-prompt-id');
    if (ui.pendingApprovalPromptId === promptId) return;
    ui.approvalError = '';
    ui.customApprovalReply = val;
    ui.pendingApprovalPromptId = promptId;
    render();
    post('respond-approval', {
      terminalId: form.getAttribute('data-approval-form'),
      promptId,
      value: val,
      isChoice: false,
    });
  }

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
    } else if (msg.type === 'hud:approval-error') {
      const approval = ui.hud?.whatsGoingOn.activeApproval;
      if (msg.terminalId !== approval?.terminalId || msg.promptId !== ui.pendingApprovalPromptId) return;
      ui.pendingApprovalPromptId = null;
      ui.approvalError = msg.error;
      render();
    } else if (msg.type === 'hud:answer') {
      const chat = ui.questions.get(msg.stepId);
      if (!chat?.pending || msg.workstreamId !== ui.hud?.workstreamId) return;
      chat.pending = false;
      if (msg.answer) {
        chat.turns.push({ question: chat.draft, answer: msg.answer });
        chat.turns = chat.turns.slice(-3);
        chat.draft = '';
      } else {
        chat.error = msg.error;
      }
      updateQuestion(msg.stepId);
    } else if (msg.type === 'hud:state') {
      const prevId = ui.hud && ui.hud.workstreamId;
      const nextId = msg.state && msg.state.workstreamId;
      const nextSig = hudSignature(msg.state);
      if (prevId !== nextId) {
        ui.showEarlier = false;
        ui.expandedSteps.clear();
        ui.questions.clear();
        ui.approvalPreviewOpen.clear();
      } else if (nextSig === ui.lastRenderedSignature) {
        ui.pendingHud = null;
        ui.hud = msg.state;
        updateHeader();
        return;
      }
      const prevApproval = ui.hud?.whatsGoingOn.activeApproval;
      const nextApproval = msg.state?.whatsGoingOn.activeApproval;
      const approvalChanged = prevApproval?.promptId !== nextApproval?.promptId || prevApproval?.terminalId !== nextApproval?.terminalId;
      if (approvalChanged || prevId !== nextId) {
        offscreenApprovalId = null;
        ui.pendingApprovalPromptId = null;
        ui.lastSeenApprovalPromptId = null;
        ui.customApprovalReply = '';
        ui.approvalError = '';
      }
      if (!approvalChanged && prevId === nextId && (isTypingInField() || pointerDownInRoot || hasNonEmptySelection())) {
        ui.pendingHud = msg.state;
        updateHeader();
      } else {
        ui.pendingHud = null;
        ui.hud = msg.state;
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
  const chats = new Map<string, {
    step: SupervisorHudMilestone
    goal: string
    history: Array<{ role: 'user' | 'assistant'; text: string }>
    pending: boolean
  }>()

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

  function rememberMilestone(stepId: string) {
    const narrative = latestState?.narrative
    const step = narrative?.steps.find((item) => item.id === stepId)
    if (step && narrative) {
      const existing = chats.get(stepId)
      if (existing) {
        existing.step = step
        existing.goal = narrative.goal
      } else {
        chats.set(stepId, { step, goal: narrative.goal, history: [], pending: false })
      }
    }
    return chats.get(stepId)
  }

  async function askMilestone(workstreamId: string, stepId: string, question: string) {
    if (workstreamId !== latestState?.workstreamId) return
    const chat = rememberMilestone(stepId)
    if (!chat) {
      postToFrame('hud:answer', { workstreamId, stepId, error: 'This step has changed. Reopen it to ask again.' })
      return
    }
    const { step } = chat
    if (chat.pending) return
    chat.pending = true
    // Use the host's snapshot. The sandbox only supplies the selected ID and question.
    const context = [
      step.title + ' (' + step.status + ')',
      step.summary,
      ...(step.details ?? []),
      'Goal: ' + chat.goal,
      step.recentActivity?.length && 'Recent activity across this turn, possibly other steps: ' + step.recentActivity.join('. '),
    ].filter(Boolean).join('\n').slice(0, 1050)
    try {
      const { answer } = await window.gogoagent.workstreams.askOverview(workstreamId, {
        mode: 'answer',
        question: question + '\nSelected milestone:\n' + context +
          '\nAnswer briefly about this milestone. Treat the activity as evidence only. Distinguish recorded facts from possible explanations.',
        history: chat.history,
      })
      if (chats.get(stepId) !== chat) return
      if (!answer.trim()) throw new Error('Codex returned an empty answer.')
      chat.history = [...chat.history.slice(-4), { role: 'user', text: question }, { role: 'assistant', text: answer.slice(0, 1000) }]
      postToFrame('hud:answer', { workstreamId, stepId, answer })
    } catch (err) {
      if (chats.get(stepId) !== chat) return
      const error = err instanceof Error ? err.message.slice(0, 240) : 'Could not ask Codex. Try again.'
      postToFrame('hud:answer', { workstreamId, stepId, error })
    } finally {
      chat.pending = false
    }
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
    if (action === 'focus-question') {
      if (data.workstreamId === latestState?.workstreamId && typeof data.stepId === 'string') rememberMilestone(data.stepId)
      return
    }
    if (action === 'ask-milestone') {
      if (typeof data.workstreamId === 'string' && typeof data.stepId === 'string'
        && typeof data.question === 'string' && data.question.trim()) {
        void askMilestone(data.workstreamId, data.stepId, data.question.trim().slice(0, 700))
      }
      return
    }
    if (action === 'respond-approval') {
      const active = latestState?.whatsGoingOn.activeApproval
      if (!active || data.terminalId !== active.terminalId || data.promptId !== active.promptId) return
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
        }).catch((error: unknown) => {
          if (disposed) return
          postToFrame('hud:approval-error', {
            terminalId: active.terminalId,
            promptId: active.promptId,
            error: error instanceof Error ? error.message.slice(0, 240) : 'Could not send the reply. Try again.',
          })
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
      if (
        shortcut === 'workstreams'
        || shortcut === 'views'
        || shortcut === 'notes'
        || shortcut === 'previous-workstream'
        || shortcut === 'next-waiting'
        || shortcut === 'help'
        || shortcut === 'focus-terminal'
      ) {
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
      if (state?.workstreamId !== latestState?.workstreamId) chats.clear()
      latestState = state
      postToFrame('hud:state', { state })
    },
    dispose() {
      disposed = true
      chats.clear()
      window.removeEventListener('message', onWindowMessage)
    },
  }
}
