import type {
  AgentHarnessKind,
  AutoDocumentSettings,
  ArtifactRecord,
  CrossCheckDossierPreview,
  DebugState,
  ExtractionCandidate,
  HostSessionInfo,
  LinkedInvestigation,
  MessageSearchResult,
  Project,
  ProjectDetail,
  RefineJobStatus,
  RefinedLesson,
  RemoteHostProfile,
  RepositoryState,
  SessionDetail,
  SessionHistoryGap,
  SessionMessageRecord,
  SessionRecord,
  WorkstreamDocument,
  WorkstreamChatResponse,
  WorkstreamDocumentSections,
  WorkLocationRecord,
  WorkstreamFileSearchResult,
  WorkstreamImageFile,
  WorkstreamOverviewExcerpts,
  WorkstreamReadableFile,
  WorkstreamReaderFile,
  WorkstreamSupervisorHudState,
  WorkstreamTextFile,
  WorkspaceUiState,
  WorkspaceUiStatePatch,
} from '@gogoagent/shared'
import { renderMarkdownReader } from './markdownReader.js'
import { setupProjectMoves } from './projectMove.js'
import { readDirectoryContext, setupDirectoryFindings } from './directoryFindings.js'
import {
  createSupervisorHudController,
  type HudWidthPreset,
  type SupervisorHudController,
} from './supervisorHud.js'
import {
  BoundedSessionCache,
  DEFAULT_SESSION_CACHE_MAX_BYTES,
  SessionDigestSummaryCache,
  clampText,
  digestText,
  extractSessionDigestSummary,
  extractWorkstreamChangeDigest,
  isTimelineNoiseMessage,
  selectLatestDigestExcerpt,
  stripAnsi,
  type SessionDigestSummary,
  type WorkstreamChangeDigest,
} from './sessionCache.js'
import {
  ArchiveUndoTracker,
  HealthPollTracker,
  WorkstreamDraftStore,
  WorkstreamViewWriter,
  WorkstreamVisitTracker,
  buildQuickSwitchOrder,
  findNextWaitingTarget,
  scoreWorkstreamFileMatch,
  type DocumentDraftReviewMeta,
  type DocumentDraftSnapshot,
  type DocumentDraftState,
  type TextFieldSelection,
} from './desktopSync.js'

type TerminalKind = 'shell' | 'claude' | 'codex' | 'agy'
type AgentTerminalKind = Exclude<TerminalKind, 'shell'>
type TerminalSessionRecord = Awaited<ReturnType<typeof window.gogoagent.terminals.list>>[number]
type MobileGatewayStatus = Awaited<ReturnType<typeof window.gogoagent.mobile.getStatus>>
type SessionOrder = 'oldest-first' | 'newest-first'

interface DirectoryCompletionState {
  completions: string[]
  index: number
  kind: 'matches' | 'recent'
}

type IconName =
  | 'archive'
  | 'archive-restore'
  | 'arrow-down'
  | 'arrow-up'
  | 'book-open'
  | 'bot'
  | 'bug'
  | 'chevron-down'
  | 'chevron-right'
  | 'check'
  | 'clipboard-paste'
  | 'code-2'
  | 'copy'
  | 'external-link'
  | 'folder'
  | 'folder-input'
  | 'lightbulb'
  | 'maximize-2'
  | 'more'
  | 'pin'
  | 'pencil'
  | 'plus'
  | 'refresh-cw'
  | 'scroll-text'
  | 'send'
  | 'settings'
  | 'smartphone'
  | 'square'
  | 'terminal'
  | 'x'

const ICON_PATHS: Record<IconName, string> = {
  more: '<g fill="currentColor" stroke="none"><circle cx="4" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="20" cy="12" r="2"/></g>',
  archive: '<rect width="20" height="5" x="2" y="3" rx="1"></rect><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"></path><path d="M10 12h4"></path>',
  'archive-restore': '<rect width="20" height="5" x="2" y="3" rx="1"></rect><path d="M4 8v11a2 2 0 0 0 2 2h2"></path><path d="M20 8v11a2 2 0 0 1-2 2h-2"></path><path d="m9 15 3-3 3 3"></path><path d="M12 12v9"></path>',
  'arrow-down': '<path d="M12 5v14"></path><path d="m19 12-7 7-7-7"></path>',
  'arrow-up': '<path d="m5 12 7-7 7 7"></path><path d="M12 19V5"></path>',
  'book-open': '<path d="M12 7v14"></path><path d="M3 18a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2h5a3 3 0 0 1 3 3v15a3 3 0 0 0-3-3H3z"></path><path d="M21 18a1 1 0 0 0 1-1V5a2 2 0 0 0-2-2h-5a3 3 0 0 0-3 3v15a3 3 0 0 1 3-3h6z"></path>',
  bot: '<path d="M12 8V4H8"></path><rect width="16" height="12" x="4" y="8" rx="2"></rect><path d="M2 14h2"></path><path d="M20 14h2"></path><path d="M15 13v2"></path><path d="M9 13v2"></path>',
  bug: '<path d="m8 2 1.88 1.88"></path><path d="M14.12 3.88 16 2"></path><path d="M9 7.13v-1a3 3 0 1 1 6 0v1"></path><path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6"></path><path d="M12 20v-9"></path><path d="M6 13H2"></path><path d="M22 13h-4"></path><path d="m19 7-1.5 1.5"></path><path d="M5 7l1.5 1.5"></path>',
  'chevron-down': '<path d="m6 9 6 6 6-6"></path>',
  'chevron-right': '<path d="m9 18 6-6-6-6"></path>',
  check: '<path d="M20 6 9 17l-5-5"></path>',
  'clipboard-paste': '<path d="M15 2H9a1 1 0 0 0-1 1v2h8V3a1 1 0 0 0-1-1z"></path><path d="M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6"></path><path d="M16 4h2a2 2 0 0 1 2 2v7"></path><path d="M21 18h-8"></path><path d="m17 14 4 4-4 4"></path>',
  'code-2': '<path d="m18 16 4-4-4-4"></path><path d="m6 8-4 4 4 4"></path><path d="m14.5 4-5 16"></path>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path>',
  'external-link': '<path d="M15 3h6v6M10 14 21 3M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5"></path>',
  folder: '<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>',
  'folder-input': '<path d="M2 6.5V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.7.9l.8 1.2a2 2 0 0 0 1.7.9H20a2 2 0 0 1 2 2v2"></path><path d="M2 13v5a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5"></path><path d="M12 10v8"></path><path d="m9 15 3 3 3-3"></path>',
  lightbulb: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5A5 5 0 1 0 7.5 11.5C8.3 12.3 8.8 13 9 14"></path><path d="M9 18h6"></path><path d="M10 22h4"></path><path d="M10 18a2 2 0 0 1-1-1.7V14h6v2.3a2 2 0 0 1-1 1.7"></path>',
  'maximize-2': '<path d="M15 3h6v6"></path><path d="m21 3-7 7"></path><path d="M9 21H3v-6"></path><path d="m3 21 7-7"></path>',
  pin: '<path d="M12 17v5"></path><path d="M5 17h14"></path><path d="M15 17V9l4-4V3H5v2l4 4v8"></path>',
  pencil: '<path d="M21.2 6.8 17.2 2.8a2.4 2.4 0 0 0-3.4 0L3 13.6V21h7.4L21.2 10.2a2.4 2.4 0 0 0 0-3.4z"></path><path d="m14 4 6 6"></path>',
  plus: '<path d="M5 12h14"></path><path d="M12 5v14"></path>',
  'refresh-cw': '<path d="M3 12a9 9 0 0 1 15.7-6L21 8"></path><path d="M21 3v5h-5"></path><path d="M21 12a9 9 0 0 1-15.7 6L3 16"></path><path d="M8 16H3v5"></path>',
  'scroll-text': '<path d="M15 12h-5"></path><path d="M15 8h-5"></path><path d="M19 17V5a2 2 0 0 0-2-2H4"></path><path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v1a1 1 0 0 0 1 1h3"></path>',
  send: '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"></path><path d="m21.854 2.147-10.94 10.939"></path>',
  settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.09a2 2 0 0 1-1-1.74v-.51a2 2 0 0 1 1-1.72l.15-.1a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"></path><circle cx="12" cy="12" r="3"></circle>',
  smartphone: '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"></rect><path d="M12 18h.01"></path>',
  square: '<rect width="14" height="14" x="5" y="5" rx="2"></rect>',
  terminal: '<path d="m4 17 6-6-6-6"></path><path d="M12 19h8"></path>',
  x: '<path d="M18 6 6 18"></path><path d="m6 6 12 12"></path>',
}

function iconSvg(name: IconName): string {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICON_PATHS[name]}</svg>`
}

function iconMarkup(name: IconName, className = 'button-icon'): string {
  return `<span class="${className}" aria-hidden="true">${iconSvg(name)}</span>`
}

function terminalKindIcon(kind: TerminalKind): IconName {
  if (kind === 'claude') return 'bot'
  if (kind === 'codex') return 'code-2'
  if (kind === 'agy') return 'lightbulb'
  return 'terminal'
}

function hydrateIconPlaceholders(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>('[data-icon]').forEach((element) => {
    const name = element.dataset.icon
    if (!name || !(name in ICON_PATHS)) return
    element.innerHTML = iconSvg(name as IconName)
  })
}

// ---------- DOM refs ----------
const appNotice = document.querySelector('#app-notice') as HTMLElement
const appShell = document.querySelector('.app-shell') as HTMLElement
const sidebarReturnButton = document.querySelector('#sidebar-return-button') as HTMLButtonElement
const refreshButton = document.querySelector('#refresh-button') as HTMLButtonElement
const labelWorkstreamsButton = document.querySelector('#label-workstreams-button') as HTMLButtonElement
const labelWorkstreamsRetryButton = document.querySelector('#label-workstreams-retry-button') as HTMLButtonElement
const labelWorkstreamsStatus = document.querySelector('#label-workstreams-status') as HTMLElement
const projectsList = document.querySelector('#projects-list') as HTMLDivElement
const projectsSearch = document.querySelector('#projects-search') as HTMLInputElement
const showArchivedButton = document.querySelector('#show-archived-button') as HTMLButtonElement
const globalLaunchToggle = document.querySelector('#global-launch-toggle') as HTMLButtonElement
const globalLaunchPanel = document.querySelector('#global-launch-panel') as HTMLElement
const globalCwdInput = document.querySelector('#global-cwd-input') as HTMLInputElement
const globalTask = document.querySelector('#global-task') as HTMLTextAreaElement
const detailActions = document.querySelector('#detail-actions') as HTMLElement
const detailMore = document.querySelector('#detail-more') as HTMLButtonElement
const detailNewHere = document.querySelector('#detail-new-here') as HTMLButtonElement
const launchHandoff = document.querySelector('#launch-handoff textarea') as HTMLTextAreaElement
const launchFindings = document.querySelector('#launch-findings') as HTMLDetailsElement
const launchWarning = document.querySelector('#launch-warning') as HTMLElement
const launchLocation = document.querySelector('#launch-location') as HTMLElement
const directoryFilter = document.querySelector('#directory-filter') as HTMLElement
const sidebar = document.querySelector('#sidebar') as HTMLElement
let branchParent: Project | undefined
let previewRequest = 0
let previewTimer = 0
let related: { directory: string; query: string; searchPages: number; scroll: number; sidebarScroll: number } | undefined
const globalCwdSuggestions = document.querySelector('#global-cwd-suggestions') as HTMLDivElement
const globalBrowseButton = document.querySelector('#global-browse-button') as HTMLButtonElement
const globalUseCurrentButton = document.querySelector('#global-use-current-button') as HTMLButtonElement
const newWorkstreamButton = document.querySelector('#new-workstream-button') as HTMLButtonElement
const globalLaunchKindInputs = [...document.querySelectorAll<HTMLInputElement>('input[name="global-launch-kind"]')]
const globalLaunchStatus = document.querySelector('#global-launch-status') as HTMLElement
const contentRoot = document.querySelector('.content') as HTMLElement
const detailEmpty = document.querySelector('#project-detail-empty') as HTMLDivElement
const detailEmptyText = detailEmpty.querySelector('p') as HTMLParagraphElement
const detailRoot = document.querySelector('#project-detail') as HTMLElement
const workstreamViewTabs = document.querySelector('#workstream-view-tabs') as HTMLElement
const viewButtons = [...workstreamViewTabs.querySelectorAll<HTMLButtonElement>('.workstream-view-tab')]
const workstreamActions = document.querySelector('.workstream-action-row') as HTMLElement
const terminalLaunchControls = document.querySelector('#terminal-launch-controls') as HTMLElement
const terminalEditorGroup = document.querySelector('#terminal-editor-group') as HTMLElement
const terminalEditor = document.querySelector('#terminal-editor') as HTMLButtonElement
const terminalEditorSwitch = document.querySelector('#terminal-editor-switch') as HTMLButtonElement
const terminalEditorMenu = document.querySelector('#terminal-editor-menu') as HTMLElement
const workstreamsToggle = document.querySelector('#workstreams-toggle') as HTMLButtonElement
const workstreamsToggleCount = document.querySelector('#workstreams-toggle-count') as HTMLElement
const overviewChatToggle = document.querySelector('#overview-chat-toggle') as HTMLButtonElement
const overviewChatCard = document.querySelector('#overview-chat-card') as HTMLElement
const overviewChatClose = document.querySelector('#overview-chat-close') as HTMLButtonElement
const overviewChatBackdrop = document.querySelector('#overview-chat-backdrop') as HTMLButtonElement
const detailTitle = document.querySelector('#detail-title') as HTMLElement
const detailSubtitle = document.querySelector('#detail-subtitle') as HTMLElement
const detailMeta = document.querySelector('#detail-meta') as HTMLElement
const workstreamStateSummary = document.querySelector('#workstream-state-summary') as HTMLDivElement
const workstreamHandoff = document.querySelector('#workstream-handoff') as HTMLDetailsElement
const documentArticle = document.querySelector('#document-article') as HTMLDivElement
const documentSaved = document.querySelector('#document-saved') as HTMLElement
const documentForm = document.querySelector('#document-form') as HTMLFormElement
const documentStatus = document.querySelector('#document-status') as HTMLParagraphElement
const documentPendingBanner = document.querySelector('#document-pending-banner') as HTMLDivElement
const documentAutoDescription = document.querySelector('#document-auto-description') as HTMLElement
const documentDraftButton = document.querySelector('#document-draft-button') as HTMLButtonElement
const documentEditButton = document.querySelector('#document-edit-button') as HTMLButtonElement
const documentSaveButton = document.querySelector('#document-save-button') as HTMLButtonElement
const documentCancelButton = document.querySelector('#document-cancel-button') as HTMLButtonElement
const overviewChatHistory = document.querySelector('#overview-chat-history') as HTMLDivElement
const overviewChatMode = document.querySelector('#overview-chat-mode') as HTMLSelectElement
const overviewChatSection = document.querySelector('#overview-chat-section') as HTMLSelectElement
const overviewChatSectionLabel = document.querySelector('#overview-chat-section-label') as HTMLLabelElement
const overviewChatQuestion = document.querySelector('#overview-chat-question') as HTMLTextAreaElement
const overviewChatSend = document.querySelector('#overview-chat-send') as HTMLButtonElement
const overviewChatStatus = document.querySelector('#overview-chat-status') as HTMLParagraphElement
const investigationParent = document.querySelector('#investigation-parent') as HTMLDivElement
const investigationPanel = document.querySelector('#investigation-panel') as HTMLDetailsElement
const investigationCount = document.querySelector('#investigation-count') as HTMLSpanElement
const investigationList = document.querySelector('#investigation-list') as HTMLDivElement
const terminalHudToggle = document.querySelector('#terminal-hud-toggle') as HTMLButtonElement
const terminalWorkspaceRow = document.querySelector('#terminal-workspace-row') as HTMLDivElement
const terminalHudResizer = document.querySelector('#terminal-hud-resizer') as HTMLDivElement
const terminalHudPane = document.querySelector('#terminal-hud-pane') as HTMLElement
const terminalHudDragShield = document.querySelector('#terminal-hud-drag-shield') as HTMLDivElement
const terminalHudFrame = document.querySelector('#terminal-hud-frame') as HTMLIFrameElement
const investigationTitle = document.querySelector('#investigation-new-title') as HTMLInputElement
const investigationQuestion = document.querySelector('#investigation-new-question') as HTMLTextAreaElement
const investigationAdd = document.querySelector('#investigation-add') as HTMLButtonElement
const investigationStatus = document.querySelector('#investigation-status') as HTMLParagraphElement
const investigationStartDialog = document.querySelector('#investigation-start-dialog') as HTMLDialogElement
const investigationStartTitle = document.querySelector('#investigation-start-title') as HTMLElement
const investigationStartSummary = document.querySelector('#investigation-start-summary') as HTMLElement
const investigationStartQuestion = document.querySelector('#investigation-start-question') as HTMLElement
const investigationStartAgent = document.querySelector('#investigation-start-agent') as HTMLElement
const investigationStartDirectory = document.querySelector('#investigation-start-directory') as HTMLElement
const investigationStartWarning = document.querySelector('#investigation-start-warning') as HTMLElement
const investigationStartCancel = document.querySelector('#investigation-start-cancel') as HTMLButtonElement
const investigationStartConfirm = document.querySelector('#investigation-start-confirm') as HTMLButtonElement
const workstreamStateFreshness = document.querySelector('#workstream-state-freshness') as HTMLParagraphElement
const workstreamStateForm = document.querySelector('#workstream-state-form') as HTMLFormElement
const workstreamStateStatus = document.querySelector('#workstream-state-status') as HTMLElement
const stateEditButton = document.querySelector('#state-edit-button') as HTMLButtonElement
const stateSaveButton = document.querySelector('#state-save-button') as HTMLButtonElement
const stateCancelButton = document.querySelector('#state-cancel-button') as HTMLButtonElement
const stateGoalInput = document.querySelector('#state-goal-input') as HTMLTextAreaElement
const stateCurrentInput = document.querySelector('#state-current-input') as HTMLTextAreaElement
const stateBlockerInput = document.querySelector('#state-blocker-input') as HTMLTextAreaElement
const stateNextInput = document.querySelector('#state-next-input') as HTMLTextAreaElement
const stateVerificationInput = document.querySelector('#state-verification-input') as HTMLTextAreaElement
const terminalCard = document.querySelector('#terminal-card') as HTMLElement
const terminalTabs = document.querySelector('#terminal-tabs') as HTMLDivElement
const terminalEmpty = document.querySelector('#terminal-empty') as HTMLDivElement
const terminalConversations = document.querySelector('#terminal-conversations') as HTMLDivElement
const terminalResume = document.querySelector('#terminal-resume') as HTMLButtonElement
const terminalResumeMenu = document.querySelector('#terminal-resume-menu') as HTMLDivElement
const terminalHost = document.querySelector('#terminal-host') as HTMLDivElement
const terminalContextMenu = document.querySelector('#terminal-context-menu') as HTMLDivElement
const terminalContextOpen = document.querySelector('#terminal-context-open') as HTMLButtonElement
const terminalContextNote = document.querySelector('#terminal-context-note') as HTMLButtonElement
const terminalContextCopy = document.querySelector('#terminal-context-copy') as HTMLButtonElement
const fileReaderTitle = document.querySelector('#file-reader-title') as HTMLHeadingElement
const fileReaderView = document.querySelector('#file-reader-view') as HTMLElement
const fileReaderForm = document.querySelector('#file-reader-form') as HTMLFormElement
const fileReaderPathToggle = document.querySelector('#file-reader-path-toggle') as HTMLButtonElement
const fileReaderPath = document.querySelector('#file-reader-path') as HTMLInputElement
const fileReaderStatus = document.querySelector('#file-reader-status') as HTMLParagraphElement
const fileReaderMeta = document.querySelector('#file-reader-meta') as HTMLSpanElement
const fileReaderContent = document.querySelector('#file-reader-content') as HTMLDivElement
const fileReaderImageSize = document.querySelector('#file-reader-image-size') as HTMLButtonElement
const fileReaderHtmlMode = document.querySelector('#file-reader-html-mode') as HTMLButtonElement
const fileReaderHtmlScripts = document.querySelector('#file-reader-html-scripts') as HTMLButtonElement
const fileReaderRefresh = document.querySelector('#file-reader-refresh') as HTMLButtonElement
const fileReaderKeep = document.querySelector('#file-reader-keep') as HTMLButtonElement
const readerNotesToggle = document.querySelector('#reader-notes-toggle') as HTMLButtonElement
const readerNotesPanel = document.querySelector('#reader-notes-panel') as HTMLElement
const readerNotesClose = document.querySelector('#reader-notes-close') as HTMLButtonElement
const readerNotesInput = document.querySelector('#reader-notes-input') as HTMLTextAreaElement
const readerNotesStatus = document.querySelector('#reader-notes-status') as HTMLSpanElement
const readerNotesCopy = document.querySelector('#reader-notes-copy') as HTMLButtonElement
const readerNotesAgent = document.querySelector('#reader-notes-agent') as HTMLButtonElement
const readerNotesClear = document.querySelector('#reader-notes-clear') as HTMLButtonElement
const readerRecentFiles = document.querySelector('#reader-recent-files') as HTMLDetailsElement
const readerRecentCount = document.querySelector('#reader-recent-count') as HTMLSpanElement
const readerRecentList = document.querySelector('#reader-recent-list') as HTMLDivElement
const readerRecentRefresh = document.querySelector('#reader-recent-refresh') as HTMLButtonElement
const readerSavedFiles = document.querySelector('#reader-saved-files') as HTMLDetailsElement
const readerSavedCount = document.querySelector('#reader-saved-count') as HTMLSpanElement
const readerSavedList = document.querySelector('#reader-saved-list') as HTMLDivElement
const readerSelectionBar = document.querySelector('#reader-selection-bar') as HTMLDivElement
const readerSelectionNote = document.querySelector('#reader-selection-note') as HTMLButtonElement
const readerSelectionSend = document.querySelector('#reader-selection-send') as HTMLButtonElement
const readerSelectionBranch = document.querySelector('#reader-selection-branch') as HTMLButtonElement
const readerSelectionAsk = document.querySelector('#reader-selection-ask') as HTMLButtonElement
const readerActionDialog = document.querySelector('#reader-action-dialog') as HTMLDialogElement
const readerActionEyebrow = document.querySelector('#reader-action-eyebrow') as HTMLElement
const readerActionTitle = document.querySelector('#reader-action-title') as HTMLHeadingElement
const readerActionCancel = document.querySelector('#reader-action-cancel') as HTMLButtonElement
const readerActionSource = document.querySelector('#reader-action-source') as HTMLParagraphElement
const readerActionExcerpt = document.querySelector('#reader-action-excerpt') as HTMLElement
const readerActionForm = document.querySelector('#reader-action-form') as HTMLFormElement
const readerActionModeRow = document.querySelector('#reader-action-mode-row') as HTMLDivElement
const readerActionModeInputs = [...document.querySelectorAll<HTMLInputElement>('input[name="reader-action-mode"]')]
const readerActionSendLabel = document.querySelector('#reader-action-send-label') as HTMLSpanElement
const readerActionTitleRow = document.querySelector('#reader-action-title-row') as HTMLLabelElement
const readerActionStreamTitle = document.querySelector('#reader-action-stream-title') as HTMLInputElement
const readerActionAgentRow = document.querySelector('#reader-action-agent-row') as HTMLLabelElement
const readerActionAgent = document.querySelector('#reader-action-agent') as HTMLSelectElement
const readerActionPrompt = document.querySelector('#reader-action-prompt') as HTMLTextAreaElement
const readerActionWarning = document.querySelector('#reader-action-warning') as HTMLParagraphElement
const readerActionStatus = document.querySelector('#reader-action-status') as HTMLParagraphElement
const readerActionSaveNote = document.querySelector('#reader-action-save-note') as HTMLButtonElement
const readerActionAskReadonly = document.querySelector('#reader-action-ask-readonly') as HTMLButtonElement
const readerActionQueue = document.querySelector('#reader-action-queue') as HTMLButtonElement
const readerActionSubmit = document.querySelector('#reader-action-submit') as HTMLButtonElement
const readerEmptyHtml = fileReaderContent.innerHTML
const readingListCard = document.querySelector('#reading-list-card') as HTMLElement
const readingListToggle = document.querySelector('#reading-list-toggle') as HTMLButtonElement
const readingListCount = document.querySelector('#reading-list-count') as HTMLSpanElement
const readFileByPath = document.querySelector('#read-file-by-path') as HTMLButtonElement
const readingList = document.querySelector('#reading-list') as HTMLDivElement
const terminalStatus = document.querySelector('#terminal-status') as HTMLElement
const terminalTools = document.querySelector('#terminal-tools') as HTMLElement
const terminalToolsToggle = document.querySelector('#terminal-tools-toggle') as HTMLButtonElement
const newShellButton = document.querySelector('#new-shell-button') as HTMLButtonElement
const newClaudeButton = document.querySelector('#new-claude-button') as HTMLButtonElement
const newCodexButton = document.querySelector('#new-codex-button') as HTMLButtonElement
const newAgyButton = document.querySelector('#new-agy-button') as HTMLButtonElement
const terminalQuickReadButton = document.querySelector('#terminal-quick-read-button') as HTMLButtonElement
const terminalPasteContextButton = document.querySelector('#terminal-paste-context-button') as HTMLButtonElement
const terminalCopyLogButton = document.querySelector('#terminal-copy-log-button') as HTMLButtonElement
const terminalCloseButton = document.querySelector('#terminal-close-button') as HTMLButtonElement
const workstreamDigest = document.querySelector('#workstream-digest') as HTMLDivElement
const workstreamChangesTitle = document.querySelector('#workstream-changes-title') as HTMLElement
const workstreamChangesMeta = document.querySelector('#workstream-changes-meta') as HTMLElement
const workstreamChangesList = document.querySelector('#workstream-changes-list') as HTMLDivElement
const workstreamChangesNote = document.querySelector('#workstream-changes-note') as HTMLElement
const workstreamChangesActivity = document.querySelector('#workstream-changes-activity') as HTMLButtonElement
const detailTimeline = document.querySelector('#detail-timeline') as HTMLDivElement
const timelineToggleAllButton = document.querySelector('#timeline-toggle-all-button') as HTMLButtonElement
const timelineOrderButton = document.querySelector('#timeline-order-button') as HTMLButtonElement
const detailRefined = document.querySelector('#detail-refined') as HTMLDivElement
const detailPaths = document.querySelector('#detail-paths') as HTMLDivElement
const refineButton = document.querySelector('#refine-button') as HTMLButtonElement
const renameWorkstreamButton = document.querySelector('#rename-workstream-button') as HTMLButtonElement
const transcriptButton = document.querySelector('#transcript-button') as HTMLButtonElement
const headerCopyContextButton = document.querySelector('#header-copy-context-button') as HTMLButtonElement
const headerSendRemoteButton = document.querySelector('#header-send-remote-button') as HTMLButtonElement
const archiveWorkstreamButton = document.querySelector('#archive-workstream-button') as HTMLButtonElement
const refineStatus = document.querySelector('#refine-status') as HTMLElement
const suggestTitleButton = document.querySelector('#suggest-title-button') as HTMLButtonElement
const terminalFocusButton = document.querySelector('#terminal-focus-button') as HTMLButtonElement
const footerStats = document.querySelector('#footer-stats') as HTMLElement
const undoArchiveButton = document.querySelector('#undo-archive') as HTMLButtonElement
const footerActivity = document.querySelector('#footer-activity') as HTMLElement

const phoneToggle = document.querySelector('#phone-toggle') as HTMLButtonElement
const phoneDialog = document.querySelector('#phone-dialog') as HTMLDialogElement
const phoneOffline = document.querySelector('#phone-offline') as HTMLElement
const phoneOnline = document.querySelector('#phone-online') as HTMLElement
const phoneStartButton = document.querySelector('#phone-start-button') as HTMLButtonElement
const phoneStopButton = document.querySelector('#phone-stop-button') as HTMLButtonElement
const phoneCopyLinkButton = document.querySelector('#phone-copy-link-button') as HTMLButtonElement
const phoneAddressSelect = document.querySelector('#phone-address-select') as HTMLSelectElement
const phoneQrImage = document.querySelector('#phone-qr-image') as HTMLImageElement
const phonePairingCode = document.querySelector('#phone-pairing-code') as HTMLElement
const phoneDeviceCount = document.querySelector('#phone-device-count') as HTMLElement
const phoneStatus = document.querySelector('#phone-status') as HTMLElement

const switcherDialog = document.querySelector('#switcher-dialog') as HTMLDialogElement
const switcherTitle = document.querySelector('#switcher-title') as HTMLHeadingElement
const switcherClose = document.querySelector('#switcher-close') as HTMLButtonElement
const switcherQuery = document.querySelector('#switcher-query') as HTMLInputElement
const switcherResults = document.querySelector('#switcher-results') as HTMLDivElement
const switcherHelp = document.querySelector('#switcher-help') as HTMLParagraphElement
const keyboardHelpDialog = document.querySelector('#keyboard-help-dialog') as HTMLDialogElement
const keyboardHelpClose = document.querySelector('#keyboard-help-close') as HTMLButtonElement
const keyboardHelpOpen = document.querySelector('#keyboard-help-open') as HTMLButtonElement

const settingsToggle = document.querySelector('#settings-toggle') as HTMLButtonElement
const settingsDialog = document.querySelector('#settings-dialog') as HTMLDialogElement
const appearanceInputs = [...document.querySelectorAll<HTMLInputElement>('input[name="appearance"]')]
const sessionOrderOldestInput = document.querySelector('#session-order-oldest') as HTMLInputElement
const sessionOrderNewestInput = document.querySelector('#session-order-newest') as HTMLInputElement
const contextClaudeToCodexInput = document.querySelector('#context-claude-to-codex') as HTMLInputElement
const contextCodexToClaudeInput = document.querySelector('#context-codex-to-claude') as HTMLInputElement
const automaticWorkstreamNamingInput = document.querySelector('#automatic-workstream-naming') as HTMLInputElement
const automaticWorkingDocumentInput = document.querySelector('#automatic-working-document') as HTMLInputElement

const debugToggle = document.querySelector('#debug-toggle') as HTMLButtonElement
const debugDialog = document.querySelector('#debug-dialog') as HTMLDialogElement
const hostsToggle = document.querySelector('#hosts-toggle') as HTMLButtonElement
const hostsToggleLabel = document.querySelector('#hosts-toggle-label') as HTMLSpanElement
const hostsDialog = document.querySelector('#hosts-dialog') as HTMLDialogElement
const hostsCurrentSummary = document.querySelector('#hosts-current-summary') as HTMLParagraphElement
const hostsSaveCurrent = document.querySelector('#hosts-save-current') as HTMLButtonElement
const hostsOpenLocal = document.querySelector('#hosts-open-local') as HTMLButtonElement
const hostsGuideSummary = document.querySelector('#hosts-guide-summary') as HTMLElement
const hostsConnectCommand = document.querySelector('#hosts-connect-command') as HTMLElement
const hostsCopyCommand = document.querySelector('#hosts-copy-command') as HTMLButtonElement
const hostsList = document.querySelector('#hosts-list') as HTMLDivElement
const hostsForm = document.querySelector('#hosts-form') as HTMLFormElement
const hostsLabelInput = document.querySelector('#hosts-label-input') as HTMLInputElement
const hostsTargetInput = document.querySelector('#hosts-target-input') as HTMLInputElement
const hostsPortInput = document.querySelector('#hosts-port-input') as HTMLInputElement
const hostsDirInput = document.querySelector('#hosts-dir-input') as HTMLInputElement
const hostsEnsureInput = document.querySelector('#hosts-ensure-input') as HTMLInputElement
const hostsSaveButton = document.querySelector('#hosts-save-button') as HTMLButtonElement
const hostsStatus = document.querySelector('#hosts-status') as HTMLParagraphElement
const handoffDialog = document.querySelector('#handoff-dialog') as HTMLDialogElement
const handoffWorkstreamSummary = document.querySelector('#handoff-workstream-summary') as HTMLParagraphElement
const handoffForm = document.querySelector('#handoff-form') as HTMLFormElement
const handoffHostSelect = document.querySelector('#handoff-host-select') as HTMLSelectElement
const handoffManageHosts = document.querySelector('#handoff-manage-hosts') as HTMLButtonElement
const handoffTargetDirInput = document.querySelector('#handoff-target-dir-input') as HTMLInputElement
const handoffIncludePatch = document.querySelector('#handoff-include-patch') as HTMLInputElement
const handoffSubmitButton = document.querySelector('#handoff-submit-button') as HTMLButtonElement
const handoffOpenRemoteButton = document.querySelector('#handoff-open-remote-button') as HTMLButtonElement
const handoffStatus = document.querySelector('#handoff-status') as HTMLParagraphElement
const handoffResult = document.querySelector('#handoff-result') as HTMLDivElement
const debugLastScan = document.querySelector('#debug-last-scan') as HTMLElement
const debugPathsList = document.querySelector('#debug-paths') as HTMLUListElement
const debugStepsList = document.querySelector('#debug-steps') as HTMLUListElement
const debugCountsList = document.querySelector('#debug-counts') as HTMLUListElement
const debugErrorsList = document.querySelector('#debug-errors') as HTMLUListElement
const debugRescanButton = document.querySelector('#debug-rescan-button') as HTMLButtonElement

const transcriptDialog = document.querySelector('#transcript-dialog') as HTMLDialogElement
const transcriptSubtitle = document.querySelector('#transcript-subtitle') as HTMLElement
const transcriptTitle = document.querySelector('#transcript-title') as HTMLElement
const transcriptMeta = document.querySelector('#transcript-meta') as HTMLElement
const transcriptSearch = document.querySelector('#transcript-search') as HTMLInputElement
const transcriptBody = document.querySelector('#transcript-body') as HTMLDivElement
const copyTranscriptButton = document.querySelector('#copy-transcript-button') as HTMLButtonElement

const continuationDialog = document.querySelector('#continuation-dialog') as HTMLDialogElement
const continuationTitle = document.querySelector('#continuation-title') as HTMLElement
const continuationMeta = document.querySelector('#continuation-meta') as HTMLElement
const continuationRepositoryState = document.querySelector('#continuation-repository-state') as HTMLElement
const continuationContextLabel = document.querySelector('#continuation-context-label') as HTMLElement
const continuationContext = document.querySelector('#continuation-context') as HTMLTextAreaElement
const continuationCancelButton = document.querySelector('#continuation-cancel-button') as HTMLButtonElement
const continuationSecondaryButton = document.querySelector('#continuation-secondary-button') as HTMLButtonElement
const continuationPrimaryButton = document.querySelector('#continuation-primary-button') as HTMLButtonElement

const renameInput = document.querySelector('#rename-input') as HTMLInputElement
const renameStatus = document.querySelector('#rename-status') as HTMLElement
const renameSaveButton = document.querySelector('#rename-save-button') as HTMLButtonElement
const renameCancelButton = document.querySelector('#rename-cancel-button') as HTMLButtonElement

// ---------- State ----------
let projects: Project[] = []
let waitingQuestions = new Map<string, string>()
let attentionRequestVersion = 0
let selectedProjectId: string | null = null
let currentDetail: ProjectDetail | null = null
type WorkstreamView = 'overview' | 'reader' | 'activity' | 'terminal'
let currentWorkstreamView: WorkstreamView = 'overview'
const viewScrollPositions = new Map<string, { top: number; readerTop?: number }>()
let pendingScrollTop: number | undefined
let refinePollTimer: number | null = null
let labelPollTimer: number | null = null
let labelJobInFlight = false
let showArchivedWorkstreams = false
const pendingArchives = new Set<string>()
const WORKSTREAM_PAGE_SIZE = 20
const sidebarPages = { active: 1, archived: 1, directory: 1, search: 1 }
let activeTranscript: TranscriptView | null = null
let transcriptRequestVersion = 0
let projectsListVersion = 0
let loadAllProjectsInFlight = 0
let activeRefineProjectId: string | null = null
const projectDetailCache = new Map<string, CacheEntry<ProjectDetail>>()
const projectDocumentCache = new Map<string, CacheEntry<WorkstreamDocument>>()
const overviewExcerptsCache = new Map<string, CacheEntry<WorkstreamOverviewExcerpts>>()
const sessionDetailCache = new BoundedSessionCache({
  ttlMs: 60_000,
  maxBytes: DEFAULT_SESSION_CACHE_MAX_BYTES,
})
const sessionDigestSummaryCache = new SessionDigestSummaryCache({ ttlMs: 60_000 })
const contextPreviewLoadedIds = new Set<string>()
const contextPreviewFailedIds = new Set<string>()
const sessionDetailRequests = new Map<string, Promise<SessionDetail>>()
const terminalViews = new Map<string, TerminalView>()
let activeTerminalId: string | null = null
let terminalOnlyCwd: string | null = null
let terminalFitFrame: number | null = null
let terminalFitGeneration = 0
let terminalResizeObserver: ResizeObserver | null = null
let timelineRenderVersion = 0
let timelineObserver: IntersectionObserver | null = null
let timelineLoadsInFlight = 0
let timelineLoadQueue: TimelineLoadTask[] = []
let queuedTimelineSessionIds = new Set<string>()
let projectSelectionVersion = 0
let cwdCompletionState: DirectoryCompletionState | null = null
let cwdCompletionTimer: number | null = null
let cwdCompletionRequest = 0
let globalLaunchInFlight = false
let failedLabelProjectIds: string[] = []
let transcriptVisibleMessageLimit = 0
let transcriptSearchTimer: number | null = null
let stateEditing = false
let currentWorkstreamDocument: WorkstreamDocument | null = null
let pendingWorkstreamDocument: WorkstreamDocument | null = null
let documentEditing = false
let documentDraftBaseRevision: number | null = null
let documentDraftBaseSections: WorkstreamDocumentSections | null = null
let documentDraftReview: DocumentDraftReviewMeta | undefined
let documentDraftActiveField: keyof WorkstreamDocumentSections = 'overview'
let documentDraftConflictRevision: number | undefined
let documentDraftConflictSections: Partial<Record<keyof WorkstreamDocumentSections, string>> | undefined
let documentDraftSuspendedManual: DocumentDraftSnapshot | undefined
const documentDraftVersionByWorkstream = new Map<string, number>()
let documentDraftVersionCounter = 0
const documentSavesInFlight = new Map<string, { submittedVersion: number; baseRevision: number }>()
let documentBusyWorkstreamId: string | null = null
function isDocumentBusy(workstreamId?: string | null): boolean {
  return Boolean(workstreamId && (documentBusyWorkstreamId === workstreamId || documentSavesInFlight.has(workstreamId)))
}
const MAX_OVERVIEW_CHAT_CHARS = 2000
let autoDocumentSettings: AutoDocumentSettings | null = null
let autoDocumentToggleBusy = false
let currentHostSession: HostSessionInfo | null = null
let hostsBusy = false
let changeVisit: { workstreamId: string; ready: boolean; previousViewedAt?: string } | null = null
let changeSessionDigest: WorkstreamChangeDigest = { hasMessages: false }
let changeSessionCount = 0
let changeSessionLoad: 'loading' | 'loaded' | 'error' = 'loading'
type OverviewChatTurn = { role: 'user' | 'assistant'; text: string; response?: WorkstreamChatResponse }
const overviewChatByWorkstream = new Map<string, OverviewChatTurn[]>()
const overviewChatBusyWorkstreams = new Set<string>()
const workstreamVisitTracker = new WorkstreamVisitTracker()
const workstreamDrafts = new WorkstreamDraftStore()
const askDraftGenerationByWorkstream = new Map<string, number>()
let askDraftGenerationCounter = 0
let switcherFrozenOrder: string[] | null = null
const SWITCHER_FILE_SEARCH_DEBOUNCE_MS = 80
let switcherUserMovedSelection = false
let switcherPendingEnter: {
  openGeneration: number
  searchGeneration: number
  workstreamId: string
  query: string
} | null = null
let switcherFileSearchGeneration = 0
let switcherFileSearchTimer: number | null = null
let switcherFileSearchFlush: (() => void) | null = null
let switcherFileSearchWorkstreamId: string | null = null
let switcherFileSearchCompletedQuery = ''
let switcherFileSearchLoading = false
let switcherFileSearchPartial = false
let switcherFileSearchFallbackLocal = false
let switcherFileSearchResults: WorkstreamFileSearchResult[] = []
const DRAFT_HOST_KEY = window.gogoagent.system.remote
  ? `remote:${document.title || 'host'}`
  : 'local'
function currentDraftHostKey(): string {
  return DRAFT_HOST_KEY
}
let investigations: LinkedInvestigation[] = []
let investigationParentLink: LinkedInvestigation | undefined
let investigationParentName = ''
let investigationBusy = false
let investigationStartPending: { id: string; kind: AgentTerminalKind } | null = null
let availableAgents: Set<AgentTerminalKind> | null = null

const GLOBAL_CWD_STORAGE_KEY = 'gogoagent.globalCwd'
const GLOBAL_CWD_RECENTS_STORAGE_KEY = 'gogoagent.recentCwds.v1'
const GLOBAL_LAUNCH_KIND_STORAGE_KEY = 'gogoagent.launchKind.v1'
const AUTO_NAME_SEEN_STORAGE_KEY = 'gogoagent.autoNameCompletedWorkstreams.v5'
const AUTO_NAMING_ENABLED_STORAGE_KEY = 'gogoagent.autoNamingEnabled.v1'
const SESSION_ORDER_STORAGE_KEY = 'gogoagent.sessionOrder.v1'
const COLLAPSED_TIMELINE_SESSIONS_STORAGE_KEY = 'gogoagent.collapsedTimelineSessions.v1'
const EXPANDED_TIMELINE_SESSIONS_STORAGE_KEY = 'gogoagent.expandedTimelineSessions.v1'
const PINNED_WORKSTREAMS_STORAGE_KEY = 'gogoagent.pinnedWorkstreams.v1'
const TERMINAL_FOCUS_WORKSTREAMS_STORAGE_KEY = 'gogoagent.terminalFocusWorkstreams.v1'
const LAST_WORKSTREAM_VIEWS_STORAGE_KEY = 'gogoagent.lastWorkstreamViews.v1'
const LAST_VIEWED_TERMINALS_STORAGE_KEY = 'gogoagent.lastViewedTerminals.v1'
const LAST_CONTINUATION_REPOSITORIES_STORAGE_KEY = 'gogoagent.lastContinuationRepositories.v1'
const STATUS_NOTES_STORAGE_KEY = 'gogoagent.workstreamStatusNotes.v1'
const CONTEXT_SHARING_STORAGE_KEY = 'gogoagent.contextSharing.v1'
const THEME_STORAGE_KEY = 'gogoagent.theme.v1'
const READING_FILES_STORAGE_KEY = 'gogoagent.readingFiles.v1'
const READER_SCRATCHPAD_STORAGE_KEY = 'gogoagent.readerScratchpad.v1'
const READER_NOTES_OPEN_STORAGE_KEY = 'gogoagent.readerNotesOpen.v1'
const HUD_OPEN_STORAGE_KEY = 'gogoagent.hudOpen.v1'
const HUD_WIDTH_STORAGE_KEY = 'gogoagent.hudWidth.v1'
const HUD_AUTO_RISKY_STORAGE_KEY = 'gogoagent.hudAutoRisky.v1'

let hudController: SupervisorHudController | null = null

type Appearance = 'dark' | 'light' | 'system'
const systemLightTheme = window.matchMedia('(prefers-color-scheme: light)')
function readAppearance(): Appearance {
  const stored = localStorage.getItem(THEME_STORAGE_KEY)
  return stored === 'light' || stored === 'system' ? stored : 'dark'
}
let appearance: Appearance = readAppearance()
function currentResolvedTheme(): 'dark' | 'light' {
  return appearance === 'light' || (appearance === 'system' && systemLightTheme.matches) ? 'light' : 'dark'
}
function applyAppearance() {
  const resolved = currentResolvedTheme()
  document.documentElement.dataset.theme = resolved
  hudController?.setTheme(resolved)
}
function setAppearance(next: Appearance) {
  appearance = next
  localStorage.setItem(THEME_STORAGE_KEY, next)
  applyAppearance()
  renderSettingsControls()
}
applyAppearance()
systemLightTheme.addEventListener('change', () => { if (appearance === 'system') applyAppearance() })

function migrateSpoolLocalStorage() {
  try {
    const legacyPrefix = 'spool.'
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (!key?.startsWith(legacyPrefix)) continue
      const replacement = `gogoagent.${key.slice(legacyPrefix.length)}`
      if (localStorage.getItem(replacement) === null) {
        localStorage.setItem(replacement, localStorage.getItem(key) ?? '')
      }
    }
  } catch {
    // Storage may be unavailable in restrictive renderer environments.
  }
}

migrateSpoolLocalStorage()

const TERMINAL_FONT_FAMILY = '"JetBrains Mono", "Fira Code", "DejaVu Sans Mono", "Liberation Mono", ui-monospace, SFMono-Regular, Menlo, monospace'
const TERMINAL_FONT_SIZE = 13
const TERMINAL_LINE_HEIGHT = 1.1
const TERMINAL_BOTTOM_RESERVE_ROWS = 2
const TERMINAL_BOTTOM_GUTTER_PX = 12
const TERMINAL_SCROLLBAR_GUTTER_PX = 14
const TERMINAL_FIT_MAX_TRIM_PASSES = 4
const TERMINAL_REFIT_DELAYS_MS = [80, 250] as const
const TERMINAL_SCROLL_SETTLE_DELAYS_MS = [0, 60, 160, 320] as const
const TIMELINE_DETAIL_CONCURRENCY = 4
const TIMELINE_LAZY_ROOT_MARGIN_PX = 700
const TRANSCRIPT_SESSION_PAGE_SIZE = 3
const TRANSCRIPT_INITIAL_MESSAGE_LIMIT = 160
const TRANSCRIPT_MESSAGE_PAGE_SIZE = 240
const TRANSCRIPT_SEARCH_DEBOUNCE_MS = 120
const PROJECT_DETAIL_CACHE_MS = 60_000
const PROJECT_DETAIL_CACHE_MAX_ENTRIES = 64
const SESSION_DETAIL_CACHE_MS = 60_000
const CACHE_SWEEP_INTERVAL_MS = 30_000
const PROJECT_ACTIVITY_UI_THROTTLE_MS = 15_000
const RESUME_TRANSCRIPT_SESSION_LIMIT = 4
const RESUME_TRANSCRIPT_MESSAGE_LIMIT = 28
const RESUME_TRANSCRIPT_MESSAGE_CHARS = 1200
const RESUME_TRANSCRIPT_CHAR_BUDGET = 18_000
const BRIDGE_SESSION_LIMIT = 2
const BRIDGE_CANDIDATE_LIMIT = 12
let sessionOrder: SessionOrder = readSessionOrder()
const collapsedTimelineSessions = readStringSet(COLLAPSED_TIMELINE_SESSIONS_STORAGE_KEY)
const expandedTimelineSessions = readStringSet(EXPANDED_TIMELINE_SESSIONS_STORAGE_KEY)
let latestTimelineSessionId: string | undefined
const expandedTimelineCards = new Set<string>()
const pinnedWorkstreamIds = readStringSet(PINNED_WORKSTREAMS_STORAGE_KEY)
const terminalFocusWorkstreamIds = readStringSet(TERMINAL_FOCUS_WORKSTREAMS_STORAGE_KEY)
const lastWorkstreamViews = readStringRecord(LAST_WORKSTREAM_VIEWS_STORAGE_KEY)
const lastViewedTerminalIdsByWorkstream = readStringRecord(LAST_VIEWED_TERMINALS_STORAGE_KEY)
const lastContinuationRepositories = readStringRecord(LAST_CONTINUATION_REPOSITORIES_STORAGE_KEY)
const statusNotesByWorkstream = readStringRecord(STATUS_NOTES_STORAGE_KEY)
const readerNotesByWorkstream = readStringRecord(READER_SCRATCHPAD_STORAGE_KEY)
const readingFilesByWorkstream = readReadingFiles()
let readerNotesOpen = localStorage.getItem(READER_NOTES_OPEN_STORAGE_KEY) === 'true'
let readerNotesClearArmed = false
let readerNotesClearTimer: number | null = null
let readerNotesStatusTimer: number | null = null
const scratchpadSyncTimers = new Map<string, number>()
const scratchpadPendingText = new Map<string, string>()
let workspaceUiSyncedOnce = false
let workspaceUiSyncInFlight = false
let workspaceUiPatchQueue: Promise<void> = Promise.resolve()
let workspaceUiPatchesInFlight = 0
let workspaceUiMutationGeneration = 0
let switcherOpenGeneration = 0
const readerLastOpenByWorkstream = new Map<string, { path: string; terminalId: string | null }>()
interface ReaderImageViewState {
  path: string
  actualSize: boolean
  scrollLeft: number
  scrollTop: number
}
const readerImageViewByWorkstream = new Map<string, ReaderImageViewState>()
const MAX_READER_IMAGE_VIEW_STATES = 64
let readerWorkstreamId: string | null = null
let readerTerminalId: string | null = null
type ReaderImage = Omit<WorkstreamImageFile, 'base64'> & { image: HTMLImageElement; objectUrl?: string }
type PreloadReaderImage = WorkstreamImageFile | (Omit<WorkstreamImageFile, 'base64'> & { bytes: Uint8Array })
let readerFile: WorkstreamTextFile | ReaderImage | null = null
let readerRestorePending = false
let readerHtmlViewMode: 'preview' | 'source' = 'preview'
let readerHtmlAllowScripts = true
let readerSuggestedFiles: WorkstreamReadableFile[] = []
let readerSuggestedPartial = false
let readerSuggestedVersion = 0
interface ReaderPassageContext {
  workstreamId: string
  filePath: string
  displayPath: string
  heading?: string
  excerpt: string
  batchNotes?: {
    mode: 'selection' | 'open' | 'all'
    itemCount: number
    selectionStart?: number
    selectionEnd?: number
    openBlocks?: string[]
  }
}
let pendingReaderSelection: ReaderPassageContext | null = null
let activeReaderAction: ReaderPassageContext | null = null
let readerActionBusy = false
let readingListOpen = false
let readerRequestVersion = 0
let contextTerminalId: string | null = null
let contextSelection = ''
let cachedRightClickSelection = ''
let cachedRightClickTerminalId: string | null = null
let contextSharingSettings = readContextSharingSettings()
let automaticNamingEnabled = localStorage.getItem(AUTO_NAMING_ENABLED_STORAGE_KEY) === 'true'
const projectActivityRenderedAt = new Map<string, number>()

interface TranscriptSection {
  session: SessionRecord
  artifacts: ArtifactRecord[]
  candidates: ExtractionCandidate[]
  messages: SessionMessageRecord[]
  historyGap?: SessionHistoryGap
  loadingFull?: boolean
}

interface TranscriptView {
  title: string
  subtitle: string
  meta: string
  sections: TranscriptSection[]
  pendingSessions?: SessionRecord[]
  loadingSessions?: boolean
  loadError?: string
  focusMessageId?: string
  scope?: { workstreamId?: string; sessionId?: string }
  remoteSearchQuery?: string
  remoteSearchScopeKey?: string
  remoteSearchResults?: MessageSearchResult[]
  remoteSearching?: boolean
  remoteSearchError?: string
}

interface TimelineLoadTask {
  session: SessionRecord
  index: number
  renderVersion: number
  projectId: string
}

interface TerminalView {
  record: TerminalSessionRecord
  terminal: InstanceType<typeof window.Terminal>
  fitAddon?: FitAddonInstance
  unicode11Addon?: Unicode11AddonInstance
  webglAddon?: WebglAddonInstance
  webglContextLossDisposable?: { dispose: () => void }
  webglDisabled?: boolean
  onDataDisposable?: { dispose: () => void }
  linkProviderDisposable?: { dispose: () => void }
  element: HTMLDivElement
  freshlyCreated?: boolean
  logRestoreStarted: boolean
  logRestored: boolean
  awaitingRedraw?: boolean
  needsInputSuppressed?: boolean
  pendingData: Array<{ data: string; logBytes?: number }>
  pendingDataChars: number
  pendingWrites: string[]
  writeFrame: number | null
  scrollAfterWrite?: boolean
  scrollGeneration: number
  lastPtySize?: { cols: number; rows: number }
}

type SwitcherTarget =
  | { kind: 'view'; title: string; detail: string; view: WorkstreamView }
  | { kind: 'terminal'; title: string; detail: string; id: string; searchText: string }
  | { kind: 'doc'; title: string; detail: string; path: string }
  | { kind: 'workstream'; title: string; detail: string; id: string }

let switcherItems: SwitcherTarget[] = []
let switcherIndex = 0
let switcherScope: 'workstreams' | 'current' = 'workstreams'
let switcherReturnFocus: HTMLElement | null = null
let switcherSelecting = false

interface CacheEntry<T> {
  value: T
  cachedAt: number
}

interface TimelineMessageGroup {
  role: SessionMessageRecord['role']
  messages: SessionMessageRecord[]
}

interface ContextSharingSettings {
  claudeToCodex: boolean
  codexToClaude: boolean
}

interface WorkstreamDigestItem {
  label: string
  value: string
  detail?: string
  tone?: 'attention' | 'muted'
  terminalId?: string
  sessionId?: string
}

interface WorkstreamChangeItem {
  label: string
  value: string
  when?: string
  tone: 'attention' | 'check' | 'knowledge' | 'activity' | 'muted'
  action: 'terminal' | 'session' | 'article' | 'handoff' | 'activity'
  id?: string
}

type ContinuationDecision = 'cancel' | 'without-context' | 'with-context' | 'copy'

interface ContinuationReview {
  detail: ProjectDetail
  supportsDraft: boolean
  cwd: string
  targetKind: AgentTerminalKind
  context?: string
  repository: RepositoryState
}

interface ContinuationResult {
  decision: ContinuationDecision
  context?: string
}

// ---------- Helpers ----------
function readStringSet(storageKey: string) {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) ?? '[]') as unknown
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set<string>()
  }
}

function saveStringSet(storageKey: string, values: Set<string>) {
  localStorage.setItem(storageKey, JSON.stringify([...values]))
}

function readReadingFiles(): Record<string, string[]> {
  try {
    const parsed = JSON.parse(localStorage.getItem(READING_FILES_STORAGE_KEY) ?? '{}') as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).map(([id, paths]) => [
      id,
      Array.isArray(paths) ? paths.filter((item): item is string => typeof item === 'string').slice(0, 30) : [],
    ]))
  } catch { return {} }
}

function saveReadingFiles(workstreamId?: string) {
  localStorage.setItem(READING_FILES_STORAGE_KEY, JSON.stringify(readingFilesByWorkstream))
  if (workstreamId) {
    void pushWorkspaceUiPatch({
      readingFiles: { workstreamId, paths: readingFilesByWorkstream[workstreamId] ?? [] },
    })
  }
}

async function pushWorkspaceUiPatch(patch: WorkspaceUiStatePatch) {
  workspaceUiMutationGeneration += 1
  workspaceUiPatchesInFlight += 1
  const run = workspaceUiPatchQueue.then(async () => {
    try {
      await window.gogoagent.workspaceUi.patch(patch)
    } catch {
      // Keep localStorage cache intact if sidecar is temporarily reconnecting.
    } finally {
      workspaceUiPatchesInFlight = Math.max(0, workspaceUiPatchesInFlight - 1)
    }
  })
  workspaceUiPatchQueue = run.catch(() => undefined)
  await run
}

function flushPendingScratchpadSync(workstreamId?: string) {
  const targets = workstreamId ? [workstreamId] : [...scratchpadPendingText.keys()]
  for (const id of targets) {
    const timer = scratchpadSyncTimers.get(id)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      scratchpadSyncTimers.delete(id)
    }
    if (!scratchpadPendingText.has(id)) continue
    const text = scratchpadPendingText.get(id) ?? ''
    scratchpadPendingText.delete(id)
    void pushWorkspaceUiPatch({ scratchpad: { workstreamId: id, text } })
  }
}

function syncScratchpadToSidecar(workstreamId: string, text: string, immediate = false) {
  workspaceUiMutationGeneration += 1
  if (immediate) {
    const timer = scratchpadSyncTimers.get(workstreamId)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      scratchpadSyncTimers.delete(workstreamId)
    }
    scratchpadPendingText.delete(workstreamId)
    void pushWorkspaceUiPatch({ scratchpad: { workstreamId, text } })
    return
  }
  scratchpadPendingText.set(workstreamId, text)
  const existing = scratchpadSyncTimers.get(workstreamId)
  if (existing !== undefined) window.clearTimeout(existing)
  scratchpadSyncTimers.set(workstreamId, window.setTimeout(() => {
    scratchpadSyncTimers.delete(workstreamId)
    const latest = scratchpadPendingText.get(workstreamId)
    scratchpadPendingText.delete(workstreamId)
    if (latest !== undefined) {
      void pushWorkspaceUiPatch({ scratchpad: { workstreamId, text: latest } })
    }
  }, 400))
}

function hydrateWorkspaceUiState(remote: WorkspaceUiState) {
  pinnedWorkstreamIds.clear()
  for (const id of remote.pinnedWorkstreamIds) pinnedWorkstreamIds.add(id)
  saveStringSet(PINNED_WORKSTREAMS_STORAGE_KEY, pinnedWorkstreamIds)

  const preservedIds = new Set<string>(scratchpadPendingText.keys())
  if (document.activeElement === readerNotesInput && selectedProjectId) {
    preservedIds.add(selectedProjectId)
  }
  const preservedValues = new Map<string, string | undefined>()
  for (const id of preservedIds) {
    preservedValues.set(id, readerNotesByWorkstream.get(id))
  }
  readerNotesByWorkstream.clear()
  for (const [id, text] of Object.entries(remote.scratchpadByWorkstream)) {
    readerNotesByWorkstream.set(id, text)
  }
  for (const [id, value] of preservedValues.entries()) {
    if (value !== undefined) readerNotesByWorkstream.set(id, value)
    else readerNotesByWorkstream.delete(id)
  }
  saveStringRecord(READER_SCRATCHPAD_STORAGE_KEY, readerNotesByWorkstream)

  for (const key of Object.keys(readingFilesByWorkstream)) delete readingFilesByWorkstream[key]
  for (const [id, paths] of Object.entries(remote.readingFilesByWorkstream)) {
    readingFilesByWorkstream[id] = [...paths]
  }
  localStorage.setItem(READING_FILES_STORAGE_KEY, JSON.stringify(readingFilesByWorkstream))

  statusNotesByWorkstream.clear()
  for (const [id, note] of Object.entries(remote.statusNotesByWorkstream)) {
    statusNotesByWorkstream.set(id, note)
  }
  saveStringRecord(STATUS_NOTES_STORAGE_KEY, statusNotesByWorkstream)

  if (projects.length) {
    projects = sortProjectsByActivity(projects)
    renderProjectsList()
  }
  renderReadingList()
  renderReaderNotes()
  updateReaderKeepButton()
}

async function syncWorkspaceUiStateFromSidecar(allowMigrate = false) {
  if (workspaceUiSyncInFlight || workspaceUiPatchesInFlight > 0) return
  workspaceUiSyncInFlight = true
  const startGeneration = workspaceUiMutationGeneration
  try {
    let remote = await window.gogoagent.workspaceUi.get()
    if (workspaceUiPatchesInFlight > 0 || workspaceUiMutationGeneration !== startGeneration) return
    if (allowMigrate && !workspaceUiSyncedOnce) {
      const migrate: NonNullable<WorkspaceUiStatePatch['migrate']> = {}
      let needsMigrate = false
      if (remote.pinnedWorkstreamIds.length === 0 && pinnedWorkstreamIds.size > 0) {
        migrate.pinnedWorkstreamIds = [...pinnedWorkstreamIds]
        needsMigrate = true
      }
      const missingScratchpads: Record<string, string> = {}
      for (const [id, text] of readerNotesByWorkstream.entries()) {
        if (text.trim() && !remote.scratchpadByWorkstream[id]) missingScratchpads[id] = text
      }
      if (Object.keys(missingScratchpads).length > 0) {
        migrate.scratchpadByWorkstream = missingScratchpads
        needsMigrate = true
      }
      const missingReading: Record<string, string[]> = {}
      for (const [id, paths] of Object.entries(readingFilesByWorkstream)) {
        if (paths.length > 0 && !remote.readingFilesByWorkstream[id]?.length) missingReading[id] = paths
      }
      if (Object.keys(missingReading).length > 0) {
        migrate.readingFilesByWorkstream = missingReading
        needsMigrate = true
      }
      const missingNotes: Record<string, string> = {}
      for (const [id, note] of statusNotesByWorkstream.entries()) {
        if (note.trim() && !remote.statusNotesByWorkstream[id]) missingNotes[id] = note
      }
      if (Object.keys(missingNotes).length > 0) {
        migrate.statusNotesByWorkstream = missingNotes
        needsMigrate = true
      }
      if (needsMigrate) {
        remote = await window.gogoagent.workspaceUi.patch({ migrate })
        if (workspaceUiPatchesInFlight > 0 || workspaceUiMutationGeneration !== startGeneration) return
      }
    }
    workspaceUiSyncedOnce = true
    hydrateWorkspaceUiState(remote)
  } catch {
    // Older sidecar or transient reconnect; keep localStorage cache working.
  } finally {
    workspaceUiSyncInFlight = false
  }
}

function readStringRecord(storageKey: string) {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) ?? '{}') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map<string, string>()
    return new Map(
      Object.entries(parsed)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    )
  } catch {
    return new Map<string, string>()
  }
}

function saveStringRecord(storageKey: string, values: Map<string, string>) {
  localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(values)))
}

function rememberedWorkstreamView(workstreamId: string): WorkstreamView {
  const view = lastWorkstreamViews.get(workstreamId)
  return view === 'reader' || view === 'activity' || view === 'terminal' ? view : 'overview'
}

function readRecentDirectories() {
  try {
    const parsed = JSON.parse(localStorage.getItem(GLOBAL_CWD_RECENTS_STORAGE_KEY) ?? '[]') as unknown
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string' && Boolean(entry.trim())).slice(0, 8)
      : []
  } catch {
    return []
  }
}

function rememberDirectory(directory: string) {
  const normalized = directory.trim()
  if (!normalized) return
  const recent = [normalized, ...readRecentDirectories().filter((entry) => entry !== normalized)].slice(0, 8)
  localStorage.setItem(GLOBAL_CWD_RECENTS_STORAGE_KEY, JSON.stringify(recent))
}

function canLaunch(kind: TerminalKind) {
  return kind === 'shell' || availableAgents === null || availableAgents.has(kind)
}

function firstAvailableAgent() {
  return (['claude', 'codex', 'agy'] as const).find(canLaunch)
}

function missingCommandHint(kind: TerminalKind) {
  const host = window.gogoagent.system.remote ? 'the remote machine' : 'this machine'
  return `The “${kind}” command wasn’t detected on ${host}.`
}

function updateAgentSelect(select: HTMLSelectElement) {
  select.querySelector('option[value=""]')?.remove()
  for (const option of select.options) {
    const kind = option.value as AgentTerminalKind
    option.disabled = !canLaunch(kind)
    option.title = option.disabled ? missingCommandHint(kind) : ''
  }
  select.disabled = availableAgents?.size === 0
  if (select.disabled) select.add(new Option('No agents detected', '', false, true))
  else if (!canLaunch(select.value as AgentTerminalKind)) select.value = firstAvailableAgent() ?? ''
}

async function refreshAgentAvailability() {
  // Older sidecars and unsupported shells leave the manual launch choices usable.
  const agents = await window.gogoagent.terminals.availableAgents().catch(() => null)
  availableAgents = Array.isArray(agents) ? new Set(agents) : null
  const kind = selectedGlobalLaunchKind()
  // Never redirect a task the user has already typed to another agent.
  if (!canLaunch(kind) && !globalTask.value.trim() && !globalLaunchInFlight) {
    setGlobalLaunchKind(firstAvailableAgent() ?? 'shell', false)
  } else {
    updateGlobalLaunchControls()
  }
  const branch = document.querySelector<HTMLButtonElement>('#project-branch')!
  branch.disabled = availableAgents?.size === 0
  branch.title = branch.disabled ? 'A handoff needs an installed agent.' : ''
  if (readerActionDialog.open) renderReaderActionDialogMode()
  if (investigations.length) renderInvestigations()
  resumeListKey = ''
  renderWorkstreamLaunchLabels(currentDetail)
  for (const button of document.querySelectorAll<HTMLButtonElement>('.timeline-resume-button')) {
    const agent = button.dataset.agentKind as AgentTerminalKind
    button.disabled = !canLaunch(agent)
    button.title = button.disabled ? missingCommandHint(agent) : `Resume this ${terminalLabel(agent)} conversation.`
  }
}

function selectedGlobalLaunchKind(): TerminalKind {
  const selected = globalLaunchKindInputs.find((input) => input.checked)?.value
  return selected === 'codex' || selected === 'agy' || selected === 'shell' ? selected : 'claude'
}

function setGlobalLaunchKind(kind: TerminalKind, remember = true) {
  for (const input of globalLaunchKindInputs) input.checked = input.value === kind
  if (remember) localStorage.setItem(GLOBAL_LAUNCH_KIND_STORAGE_KEY, kind)
  const label = terminalLabel(kind)
  newWorkstreamButton.innerHTML = buttonContent(terminalKindIcon(kind), `Start ${label}`)
  newWorkstreamButton.title = `Start ${label} in this directory.`
  globalTask.classList.toggle('hidden', kind === 'shell')
  updateGlobalLaunchControls()
  refreshLaunchPreview()
}

function readContextSharingSettings(): ContextSharingSettings {
  try {
    const parsed = JSON.parse(localStorage.getItem(CONTEXT_SHARING_STORAGE_KEY) ?? '{}') as Partial<ContextSharingSettings>
    return {
      claudeToCodex: parsed.claudeToCodex !== false,
      codexToClaude: parsed.codexToClaude !== false,
    }
  } catch {
    return { claudeToCodex: true, codexToClaude: true }
  }
}

function saveContextSharingSettings() {
  localStorage.setItem(CONTEXT_SHARING_STORAGE_KEY, JSON.stringify(contextSharingSettings))
}

function workstreamStatusNote(project: Project) {
  return project.state?.currentState?.trim() ?? statusNotesByWorkstream.get(project.id)?.trim() ?? ''
}

function readSessionOrder(): SessionOrder {
  const value = localStorage.getItem(SESSION_ORDER_STORAGE_KEY)
  return value === 'newest-first' ? 'newest-first' : 'oldest-first'
}

function isTimelineCollapsed(id: string) {
  return collapsedTimelineSessions.has(id) || (id !== latestTimelineSessionId && !expandedTimelineSessions.has(id))
}

function setTimelineCollapsed(id: string, collapsed: boolean) {
  if (collapsed) {
    collapsedTimelineSessions.add(id)
    expandedTimelineSessions.delete(id)
  } else {
    expandedTimelineSessions.add(id)
    collapsedTimelineSessions.delete(id)
  }
}

function sortSessionsForDisplay<T extends Pick<SessionRecord, 'startedAt'>>(sessions: T[]) {
  return sessions.slice().sort((a, b) => (
    sessionOrder === 'oldest-first'
      ? a.startedAt.localeCompare(b.startedAt)
      : b.startedAt.localeCompare(a.startedAt)
  ))
}

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;'
      case '<': return '&lt;'
      case '>': return '&gt;'
      case '"': return '&quot;'
      default: return '&#39;'
    }
  })
}

function buttonContent(icon: IconName, label: string): string {
  return `${iconMarkup(icon)}<span class="button-label">${esc(label)}</span>`
}

function fmtRelative(iso?: string): string {
  if (!iso) return '—'
  const then = Date.parse(iso)
  if (!Number.isFinite(then)) return '—'
  const diff = Date.now() - then
  const min = 60 * 1000
  const hr = 60 * min
  const day = 24 * hr
  if (diff < min) return 'just now'
  if (diff < hr) return `${Math.round(diff / min)}m ago`
  if (diff < day) return `${Math.round(diff / hr)}h ago`
  if (diff < 30 * day) return `${Math.round(diff / day)}d ago`
  return new Date(then).toISOString().slice(0, 10)
}

function compactPath(value: string): string {
  const home = window.gogoagent.system.homeDirectory.replace(/[\\/]+$/, '')
  if (value === home) return '~'
  if (home && (value.startsWith(`${home}/`) || value.startsWith(`${home}\\`))) {
    return `~${value.slice(home.length)}`
  }
  return value.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~')
}

function fmtDateRange(firstIso: string, lastIso: string): string {
  const safeDate = (iso: string) => {
    const parsed = Date.parse(iso)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString().slice(0, 10)
    const match = iso.match(/^\d{4}-\d{2}-\d{2}/)
    return match ? match[0] : '—'
  }
  const first = safeDate(firstIso)
  const last = safeDate(lastIso)
  return first === last ? first : `${first} → ${last}`
}

function fmtNumber(value: number | undefined): string {
  if (!value) return '0'
  return new Intl.NumberFormat().format(value)
}

function fmtBytes(value: number | undefined): string {
  if (!value) return '0 B'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(1)} TB`
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

function fmtDuration(ms: number | undefined): string {
  if (!ms || ms < 60_000) return '<1m'
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  return remainder ? `${hours}h ${remainder}m` : `${hours}h`
}

function renderEmpty(target: HTMLElement, text: string) {
  target.innerHTML = `<p class="empty">${esc(text)}</p>`
}

let appNoticeSource: 'health' | 'action' | null = null
let appNoticeTimer: number | null = null

function setAppNotice(message: string, options: { source?: 'health' | 'action'; tone?: 'error' | 'info' } = {}) {
  const source = options.source ?? 'action'
  const tone = options.tone ?? 'error'
  if (appNoticeTimer !== null) {
    window.clearTimeout(appNoticeTimer)
    appNoticeTimer = null
  }
  if (!message) {
    appNoticeSource = null
    appNotice.replaceChildren()
    appNotice.classList.remove('info')
    appNotice.classList.add('hidden')
    return
  }
  appNoticeSource = source
  appNotice.classList.toggle('info', tone === 'info')
  const text = document.createElement('span')
  text.className = 'app-notice-text'
  text.textContent = message
  const dismiss = document.createElement('button')
  dismiss.type = 'button'
  dismiss.className = 'app-notice-dismiss'
  dismiss.setAttribute('aria-label', 'Dismiss notice')
  dismiss.textContent = '×'
  dismiss.addEventListener('click', () => setAppNotice(''))
  appNotice.replaceChildren(text, dismiss)
  appNotice.classList.remove('hidden')
  if (tone === 'info') {
    appNoticeTimer = window.setTimeout(() => {
      if (appNoticeSource === source) setAppNotice('')
    }, 5500)
  }
}

function compactReaderFilePath(filePath: string) {
  const repoRoot = currentDetail?.project.repoRoot?.replace(/\/+$/, '')
  if (repoRoot && filePath.startsWith(`${repoRoot}/`)) return filePath.slice(repoRoot.length + 1)
  return filePath.split(/[\\/]/).pop() || filePath
}

function resolveReaderHref(href: string, currentFilePath?: string) {
  const cleaned = selectedFilePath(href)
  if (!cleaned) return ''
  if (cleaned.startsWith('/') || cleaned.startsWith('~/') || cleaned === '~') return cleaned
  if (currentFilePath && (cleaned.startsWith('./') || cleaned.startsWith('../') || !cleaned.includes('/') || /\.(?:png|jpe?g|gif|webp|ico|bmp|avif)$/i.test(cleaned))) {
    const slash = Math.max(currentFilePath.lastIndexOf('/'), currentFilePath.lastIndexOf('\\'))
    if (slash > 0) {
      const baseDir = currentFilePath.slice(0, slash)
      const parts = `${baseDir}/${cleaned}`.split('/')
      const stack: string[] = []
      const leadingSlash = baseDir.startsWith('/')
      for (const part of parts) {
        if (!part || part === '.') continue
        if (part === '..') stack.pop()
        else stack.push(part)
      }
      return `${leadingSlash ? '/' : ''}${stack.join('/')}`
    }
  }
  return cleaned
}

function runningWorkstreamAgentForReader() {
  if (!selectedProjectId) return undefined
  const active = activeTerminalId ? terminalViews.get(activeTerminalId) : undefined
  if (active && active.record.workstreamId === selectedProjectId && active.record.kind !== 'shell' && active.record.status === 'running') {
    return active
  }
  return currentWorkstreamTerminals().find((view) => view.record.kind !== 'shell' && view.record.status === 'running')
}

function hideReaderSelectionBar() {
  readerSelectionBar.classList.add('hidden')
  pendingReaderSelection = null
}

function findNearestSectionHeading(node: Node | null): string | undefined {
  let current: Node | null = node
  while (current && current !== fileReaderContent) {
    if (current instanceof HTMLElement && current.parentElement?.classList.contains('reader-markdown')) {
      let cursor: Element | null = current
      while (cursor) {
        if (cursor.classList.contains('reader-heading-row')) {
          const text = cursor.querySelector<HTMLElement>('[data-section-heading]')?.dataset.sectionHeading?.trim()
          if (text) return text
        } else if (/^H[1-3]$/.test(cursor.tagName)) {
          const text = cursor.textContent?.trim()
          if (text) return text
        }
        cursor = cursor.previousElementSibling
      }
      return undefined
    }
    current = current.parentNode
  }
  return undefined
}

function extractElementReadableText(element: Element) {
  const clone = element.cloneNode(true) as Element
  clone.querySelectorAll('.reader-code-copy, .reader-section-action').forEach((button) => button.remove())
  return (clone.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim()
}

function extractMarkdownSectionContext(headingRow: HTMLElement): ReaderPassageContext | null {
  if (!readerFile || !selectedProjectId) return null
  const level = Number(headingRow.dataset.sectionLevel || '2')
  const heading = headingRow.querySelector<HTMLElement>('[data-section-heading]')?.dataset.sectionHeading?.trim()
    || extractElementReadableText(headingRow)
  const parts: string[] = []
  let totalChars = 0
  let cursor = headingRow.nextElementSibling
  while (cursor && totalChars < 2400) {
    if (cursor.classList.contains('reader-heading-row')) {
      const nextLevel = Number((cursor as HTMLElement).dataset.sectionLevel || '2')
      if (nextLevel <= level) break
    } else if (/^H[1-6]$/.test(cursor.tagName)) {
      const nextLevel = Number(cursor.tagName.slice(1))
      if (nextLevel <= level) break
    }
    const text = extractElementReadableText(cursor)
    if (text) {
      parts.push(text)
      totalChars += text.length
    }
    cursor = cursor.nextElementSibling
  }
  const excerpt = (parts.join('\n\n') || heading).slice(0, 1400).trim()
  return {
    workstreamId: selectedProjectId,
    filePath: readerFile.path,
    displayPath: compactReaderFilePath(readerFile.path),
    heading: heading || undefined,
    excerpt,
  }
}

function updateReaderSelectionBar() {
  if (currentWorkstreamView !== 'reader' || !readerFile || !selectedProjectId || readerActionDialog.open) {
    hideReaderSelectionBar()
    return
  }
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    hideReaderSelectionBar()
    return
  }
  const range = selection.getRangeAt(0)
  if (!fileReaderContent.contains(range.startContainer) || !fileReaderContent.contains(range.endContainer)) {
    hideReaderSelectionBar()
    return
  }
  const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
  if (startEl?.closest('button')) {
    hideReaderSelectionBar()
    return
  }
  const rawText = selection.toString().replace(/\r\n?/g, '\n').trim()
  if (rawText.length < 3) {
    hideReaderSelectionBar()
    return
  }
  const rect = range.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) {
    hideReaderSelectionBar()
    return
  }
  pendingReaderSelection = {
    workstreamId: selectedProjectId,
    filePath: readerFile.path,
    displayPath: compactReaderFilePath(readerFile.path),
    heading: findNearestSectionHeading(range.startContainer),
    excerpt: rawText.slice(0, 1400),
  }
  const running = runningWorkstreamAgentForReader()
  readerSelectionSend.classList.toggle('hidden', !running)
  if (running) readerSelectionSend.textContent = `Send to ${terminalLabel(running.record.kind)}`
  readerSelectionBar.classList.remove('hidden')
  const barRect = readerSelectionBar.getBoundingClientRect()
  const top = rect.top > barRect.height + 16 ? rect.top - barRect.height - 8 : Math.min(window.innerHeight - barRect.height - 12, rect.bottom + 8)
  const left = Math.max(12, Math.min(rect.left + rect.width / 2 - barRect.width / 2, window.innerWidth - barRect.width - 12))
  readerSelectionBar.style.top = `${Math.max(8, top)}px`
  readerSelectionBar.style.left = `${left}px`
}

function formatReaderAgentPrompt(context: ReaderPassageContext, instruction: string, maxTotalChars = 1900) {
  if (context.batchNotes) {
    const intro = 'Here is grouped feedback from reading the workstream docs:'
    const closing = instruction.trim() || 'Please review and address each item above.'
    const maxBody = Math.max(300, maxTotalChars - intro.length - closing.length - 12)
    const body = context.excerpt.length > maxBody
      ? `${context.excerpt.slice(0, maxBody - 1).trim()}…`
      : context.excerpt
    return `${intro}\n\n${body}\n\n${closing}`
  }
  const header = `Regarding ${context.displayPath}${context.heading ? ` (§ ${context.heading})` : ''} (${context.filePath}):`
  const maxExcerpt = Math.max(240, maxTotalChars - header.length - instruction.length - 20)
  const clipped = context.excerpt.length > maxExcerpt
    ? `${context.excerpt.slice(0, maxExcerpt - 1).trim()}…`
    : context.excerpt
  const quoted = clipped.split('\n').map((line) => `> ${line}`).join('\n')
  return instruction.trim()
    ? `${header}\n${quoted}\n\n${instruction.trim()}`
    : `${header}\n${quoted}\n\nWalk through this section with me and highlight any questions or gaps.`
}

function openReaderInKnowledgeDesk(context: ReaderPassageContext) {
  hideReaderSelectionBar()
  if (readerActionDialog.open) readerActionDialog.close()
  if (readerNotesOpen) setReaderNotesOpen(false)
  if (selectedProjectId !== context.workstreamId) return
  setWorkstreamView('overview')
  setKnowledgeOpen(true)
  overviewChatMode.value = 'answer'
  renderOverviewChat()
  const existing = overviewChatQuestion.value
  const existingTrimmed = existing.replace(/\s+$/, '')
  const separator = existingTrimmed ? '\n\n' : ''
  const remainingBudget = MAX_OVERVIEW_CHAT_CHARS - existingTrimmed.length - separator.length
  const prefix = context.batchNotes
    ? 'Questions from my reading notes:\n\n'
    : `Regarding ${context.displayPath}${context.heading ? ` (§ ${context.heading})` : ''}:\n`
  const suffix = '\n\n'
  const maxBodyBudget = remainingBudget - prefix.length - suffix.length
  if (maxBodyBudget < 24) {
    const remainingRaw = Math.max(0, MAX_OVERVIEW_CHAT_CHARS - existing.length)
    overviewChatQuestion.focus()
    overviewChatQuestion.setSelectionRange(existing.length, existing.length)
    overviewChatStatus.textContent = `Not enough space to insert notes (${remainingRaw} of ${MAX_OVERVIEW_CHAT_CHARS} characters remaining). Shorten or send your current question first.`
    renderOverviewChat()
    return
  }
  const desiredMax = context.batchNotes ? 1200 : 700
  const effectiveMax = Math.min(desiredMax, maxBodyBudget)
  let body = context.excerpt
  let clippedByLimit = false
  if (context.batchNotes) {
    if (body.length > effectiveMax) {
      body = `${body.slice(0, Math.max(1, effectiveMax - 1)).trim()}…`
      clippedByLimit = effectiveMax < Math.min(desiredMax, context.excerpt.length)
    }
  } else {
    const rawClipped = body.length > effectiveMax ? `${body.slice(0, Math.max(1, effectiveMax - 1)).trim()}…` : body
    let quoted = rawClipped.split('\n').map((line) => `> ${line}`).join('\n')
    if (quoted.length > maxBodyBudget) {
      quoted = `${quoted.slice(0, Math.max(1, maxBodyBudget - 1)).trim()}…`
      clippedByLimit = true
    } else if (effectiveMax < Math.min(desiredMax, context.excerpt.length)) {
      clippedByLimit = true
    }
    body = quoted
  }
  const insertion = `${prefix}${body}${suffix}`
  overviewChatQuestion.value = existingTrimmed
    ? `${existingTrimmed}${separator}${insertion}`
    : insertion
  overviewChatQuestion.focus()
  overviewChatQuestion.setSelectionRange(overviewChatQuestion.value.length, overviewChatQuestion.value.length)
  noteAskDraftEdited()
  const finalLen = overviewChatQuestion.value.length
  const left = Math.max(0, MAX_OVERVIEW_CHAT_CHARS - finalLen)
  if (clippedByLimit) {
    overviewChatStatus.textContent = `Inserted trimmed notes to fit (${finalLen} / ${MAX_OVERVIEW_CHAT_CHARS} characters, ${left} remaining).`
  } else if (left <= 400) {
    overviewChatStatus.textContent = `${left} characters remaining (${finalLen} / ${MAX_OVERVIEW_CHAT_CHARS}).`
  }
  renderOverviewChat()
}

function selectedReaderActionMode(): 'branch' | 'send' {
  const checked = readerActionModeInputs.find((input) => input.checked)?.value
  return checked === 'send' ? 'send' : 'branch'
}

function renderReaderActionDialogMode() {
  const running = runningWorkstreamAgentForReader()
  const mode = running ? selectedReaderActionMode() : 'branch'
  const isSend = mode === 'send' && Boolean(running)
  const isBatch = Boolean(activeReaderAction?.batchNotes)
  readerActionModeRow.classList.toggle('hidden', !running)
  if (running) {
    readerActionSendLabel.textContent = `Send to running ${terminalLabel(running.record.kind)}`
  }
  readerActionEyebrow.textContent = isSend ? 'Current workstream agent' : 'Linked child workstream'
  readerActionTitle.textContent = isSend && running
    ? (isBatch ? `Send grouped feedback to ${terminalLabel(running.record.kind)}` : `Send passage to ${terminalLabel(running.record.kind)}`)
    : (isBatch ? 'Spawn linked agent with grouped feedback' : 'Spawn linked agent')
  readerActionTitleRow.classList.toggle('hidden', isSend)
  readerActionAgentRow.classList.toggle('hidden', isSend)
  updateAgentSelect(readerActionAgent)
  readerActionSubmit.disabled = readerActionBusy || (!isSend && readerActionAgent.disabled)
  readerActionQueue.classList.toggle('hidden', isSend)
  readerActionSaveNote.classList.toggle('hidden', isBatch)
  readerActionSubmit.textContent = isSend ? 'Paste into terminal' : 'Start linked agent'
  readerActionWarning.textContent = !isSend && currentWorkstreamTerminals().some((view) => view.record.status === 'running')
    ? 'An agent is already running in this workstream. The linked agent will share the same working directory; its prompt is pasted for review before sending.'
    : isSend
      ? (isBatch
          ? 'Your grouped feedback will be pasted into the terminal input box for review (not sent automatically). Unchecked - [ ] items will be marked [x].'
          : 'The quoted passage and your note will be pasted into the terminal input box for review (not sent automatically).')
      : 'Creates a linked child workstream in this repo and pastes the prompt into the new terminal for review.'
}

function openReaderActionDialog(context: ReaderPassageContext, preferredMode: 'branch' | 'send' = 'branch') {
  hideReaderSelectionBar()
  activeReaderAction = context
  readerActionStatus.textContent = ''
  readerActionSource.textContent = `${context.displayPath}${context.heading ? ` · § ${context.heading}` : ''}`
  const previewLimit = context.batchNotes ? 1200 : 500
  readerActionExcerpt.textContent = context.excerpt.length > previewLimit
    ? `${context.excerpt.slice(0, previewLimit - 1).trim()}…`
    : context.excerpt
  const defaultTitle = context.batchNotes
    ? `Doc feedback (${context.batchNotes.itemCount} item${context.batchNotes.itemCount === 1 ? '' : 's'})`
    : (context.heading || context.excerpt.split('\n')[0] || context.displayPath)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80)
  readerActionStreamTitle.value = defaultTitle
  const defaultAgent = (currentDetail ? primaryWorkstreamAgent(currentDetail) : null) ?? 'claude'
  readerActionAgent.value = defaultAgent
  readerActionPrompt.value = ''
  readerActionPrompt.placeholder = context.batchNotes
    ? 'Optional overall instruction for this group (leave blank to ask the agent to review and address each item)…'
    : 'Ask a question, request a revision, or tell the agent what to work through…'
  const running = runningWorkstreamAgentForReader()
  const effectiveMode: 'branch' | 'send' = preferredMode === 'send' && running ? 'send' : 'branch'
  for (const input of readerActionModeInputs) input.checked = input.value === effectiveMode
  renderReaderActionDialogMode()
  if (!readerActionDialog.open) readerActionDialog.showModal()
  readerActionPrompt.focus()
}

async function submitReaderAction(queueOnly = false) {
  if (!activeReaderAction || readerActionBusy) return
  const context = activeReaderAction
  const workstreamId = context.workstreamId
  const running = runningWorkstreamAgentForReader()
  const mode = !queueOnly && running && selectedReaderActionMode() === 'send' ? 'send' : 'branch'
  const instruction = readerActionPrompt.value.trim()
  const formattedPrompt = formatReaderAgentPrompt(context, instruction, mode === 'send' ? 6000 : 1900)

  if (mode === 'send') {
    if (!running || running.record.status !== 'running') {
      readerActionStatus.textContent = 'No running agent terminal is available. Switch to Spawn linked agent instead.'
      renderReaderActionDialogMode()
      return
    }
    readerActionBusy = true
    readerActionSubmit.disabled = true
    readerActionStatus.textContent = 'Pasting into terminal…'
    try {
      await window.gogoagent.terminals.write(running.record.id, terminalPastePayload(formattedPrompt))
      markSentReaderNotes(context)
      readerActionDialog.close()
      selectTerminal(running.record.id)
      terminalStatus.textContent = context.batchNotes
        ? 'Grouped reading feedback pasted for review. Press Enter to send.'
        : 'Reader passage pasted for review. Press Enter to send.'
    } catch (error) {
      readerActionStatus.textContent = `Could not paste into terminal: ${(error as Error).message}`
    } finally {
      readerActionBusy = false
      readerActionSubmit.disabled = false
    }
    return
  }

  const title = (readerActionStreamTitle.value.trim() || context.heading || context.displayPath).slice(0, 120)
  const kindValue = readerActionAgent.value
  if (!queueOnly && !canLaunch(kindValue as AgentTerminalKind)) return
  const kind: AgentTerminalKind = kindValue === 'codex' || kindValue === 'agy' ? kindValue : 'claude'
  readerActionBusy = true
  readerActionSubmit.disabled = true
  readerActionQueue.disabled = true
  readerActionStatus.textContent = queueOnly ? 'Queueing follow-up…' : `Starting linked ${terminalLabel(kind)} agent…`
  try {
    const { item } = await window.gogoagent.workstreams.addInvestigation(workstreamId, { title, question: formattedPrompt })
    markSentReaderNotes(context)
    if (currentDetail?.project.id === workstreamId) {
      investigations.push(item)
      renderInvestigations()
    }
    readerActionDialog.close()
    if (queueOnly) {
      fileReaderStatus.textContent = `Queued “${item.title}” in Overview → Follow-up investigations.`
      return
    }
    await startInvestigation(item.id, kind)
  } catch (error) {
    readerActionStatus.textContent = `Failed: ${(error as Error).message}`
  } finally {
    readerActionBusy = false
    readerActionSubmit.disabled = readerActionAgent.disabled
    readerActionQueue.disabled = false
  }
}

function readableFileSourceLabel(source: WorkstreamReadableFile['source']) {
  if (source === 'agy_doc') return 'AGY doc'
  if (source === 'saved') return 'Saved'
  if (source === 'git_untracked') return 'New'
  if (source === 'git_modified') return 'Modified'
  if (source === 'agent_written') return 'Written'
  if (source === 'terminal_mention') return 'Terminal'
  if (source === 'indexed') return ''
  return 'Read'
}

function isReaderDocumentFile(file: Pick<WorkstreamReadableFile, 'kind' | 'path'>) {
  return file.kind === 'image' || file.kind === 'markdown' || isReaderHtmlFile(file)
}

function isReaderHtmlFile(file: Pick<WorkstreamReadableFile, 'kind' | 'path'>) {
  return file.kind === 'html' || /\.html?$/i.test(file.path)
}

function renderQuickReadButton() {
  const latestDoc = selectedProjectId && currentDetail?.project.id === selectedProjectId
    ? readerSuggestedFiles.find(isReaderDocumentFile)
    : undefined
  terminalQuickReadButton.classList.toggle('hidden', !latestDoc)
  if (!latestDoc) {
    delete terminalQuickReadButton.dataset.filePath
    return
  }
  terminalQuickReadButton.dataset.filePath = latestDoc.path
  const labelElement = terminalQuickReadButton.querySelector<HTMLElement>('.button-label')
  if (labelElement) labelElement.textContent = `${latestDoc.kind === 'image' ? 'View' : 'Read'} ${latestDoc.name}`
  terminalQuickReadButton.title = `Open ${latestDoc.displayPath} (${readableFileSourceLabel(latestDoc.source)} · ${fmtRelative(latestDoc.modifiedAt)}) in Reader.`
}

function renderRecentReadableFiles() {
  const files = selectedProjectId ? readerSuggestedFiles : []
  const partial = Boolean(selectedProjectId && readerSuggestedPartial)
  readerRecentCount.textContent = partial ? `(${files.length} · partial)` : `(${files.length})`
  readerRecentFiles.title = partial
    ? 'Directory scan stopped early; showing partial file suggestions. Click Refresh to retry.'
    : ''
  readerRecentFiles.classList.toggle('hidden', !selectedProjectId || (files.length === 0 && !partial))
  const partialNotice = partial
    ? '<p class="meta reader-partial-note">File scan stopped early in a large directory; showing partial suggestions.</p>'
    : ''
  if (!files.length) {
    readerRecentList.innerHTML = partialNotice
    renderQuickReadButton()
    return
  }
  readerRecentList.innerHTML = partialNotice + files.map((file) => {
    const active = readerFile?.path === file.path ? ' active' : ''
    const showSubpath = file.displayPath !== file.name
    return `<button class="secondary-button reader-recent-item${active}" type="button" data-recent-file-path="${esc(file.path)}" title="${esc(file.path)}">
      <span class="reader-recent-copy">
        <span class="reader-recent-name">${esc(file.name)}</span>
        ${showSubpath ? `<span class="reader-recent-path">${esc(file.displayPath)}</span>` : ''}
      </span>
      <span class="reader-recent-meta">
        <span class="reader-source-badge${isReaderDocumentFile(file) ? ' markdown' : ''}">${esc(readableFileSourceLabel(file.source))}</span>
        <span>${esc(fmtRelative(file.modifiedAt))}</span>
      </span>
    </button>`
  }).join('')
  renderQuickReadButton()
}

async function loadWorkstreamReadableFiles(workstreamId: string) {
  const version = ++readerSuggestedVersion
  try {
    const response = await window.gogoagent.workstreams.listReadableFiles(workstreamId)
    if (version !== readerSuggestedVersion || selectedProjectId !== workstreamId) return
    const files = Array.isArray(response) ? response : response.files
    const partial = Array.isArray(response) ? false : Boolean(response.partial)
    if (partial === readerSuggestedPartial && JSON.stringify(files) === JSON.stringify(readerSuggestedFiles)) return
    readerSuggestedFiles = files
    readerSuggestedPartial = partial
    if (!readerFile && (files.length > 0 || partial)) readerRecentFiles.open = true
    renderRecentReadableFiles()
  } catch {
    if (version !== readerSuggestedVersion || selectedProjectId !== workstreamId) return
    renderQuickReadButton()
  }
}

function disarmReaderNotesClear() {
  readerNotesClearArmed = false
  if (readerNotesClearTimer !== null) {
    window.clearTimeout(readerNotesClearTimer)
    readerNotesClearTimer = null
  }
  readerNotesClear.classList.remove('confirming')
  readerNotesClear.textContent = 'Clear'
}

function setReaderNotesStatus(message: string, autoClearMs = 2400) {
  readerNotesStatus.textContent = message
  if (readerNotesStatusTimer !== null) {
    window.clearTimeout(readerNotesStatusTimer)
    readerNotesStatusTimer = null
  }
  if (message && autoClearMs > 0) {
    readerNotesStatusTimer = window.setTimeout(() => {
      readerNotesStatusTimer = null
      if (readerNotesStatus.textContent === message) readerNotesStatus.textContent = ''
    }, autoClearMs)
  }
}

function restoreFocusAfterClosingNotes() {
  if (currentWorkstreamView === 'terminal') {
    const view = activeTerminalId ? terminalViews.get(activeTerminalId) : undefined
    if (view) {
      focusTerminalWithoutPageScroll(view)
      return
    }
  } else if (currentWorkstreamView === 'reader') {
    fileReaderContent.focus({ preventScroll: true })
    return
  }
  readerNotesToggle.focus({ preventScroll: true })
}

function setReaderNotesOpen(open: boolean, focus = false) {
  const wasFocusedInside = document.activeElement instanceof Node && readerNotesPanel.contains(document.activeElement)
  readerNotesOpen = open
  try { localStorage.setItem(READER_NOTES_OPEN_STORAGE_KEY, String(open)) } catch { /* ignore storage quota errors */ }
  renderReaderNotes()
  if (open && focus) {
    readerNotesInput.focus()
    readerNotesInput.setSelectionRange(readerNotesInput.value.length, readerNotesInput.value.length)
  } else if (!open && wasFocusedInside) {
    restoreFocusAfterClosingNotes()
  }
}

function extractReaderNotesBatch(notes: string): {
  text: string
  mode: 'selection' | 'open' | 'all'
  itemCount: number
  selectionStart?: number
  selectionEnd?: number
  openBlocks?: string[]
} | null {
  const start = readerNotesInput.selectionStart ?? 0
  const end = readerNotesInput.selectionEnd ?? 0
  if (end > start && readerNotesInput.value === notes) {
    const selected = notes.slice(start, end).trim()
    if (selected) {
      const checkedCount = selected.match(/^- \[[ xX]\]/gm)?.length ?? 0
      const itemCount = checkedCount || selected.split(/\n{2,}/).filter((block) => block.trim()).length || 1
      return { text: selected, mode: 'selection', itemCount, selectionStart: start, selectionEnd: end }
    }
  }
  const trimmed = notes.trim()
  if (!trimmed) return null
  if (/^- \[[ xX]\]/m.test(trimmed)) {
    const blocks = trimmed.split(/\n(?=- \[[ xX]\])/)
    const openBlocks = blocks
      .filter((block) => /^- \[ \]/.test(block.trimStart()))
      .map((block) => block.trim())
    if (openBlocks.length > 0) {
      return {
        text: openBlocks.join('\n\n'),
        mode: 'open',
        itemCount: openBlocks.length,
        openBlocks,
      }
    }
    return { text: trimmed, mode: 'all', itemCount: blocks.length }
  }
  const itemCount = trimmed.split(/\n{2,}/).filter((block) => block.trim()).length || 1
  return { text: trimmed, mode: 'all', itemCount }
}

function updateReaderNotesActionLabel() {
  const workstreamId = selectedProjectId
  const notes = workstreamId ? (readerNotesByWorkstream.get(workstreamId) ?? '') : ''
  const batch = extractReaderNotesBatch(notes)
  if (!batch) {
    readerNotesAgent.textContent = 'Send notes'
    readerNotesAgent.disabled = true
    return
  }
  readerNotesAgent.disabled = false
  if (batch.mode === 'selection') {
    readerNotesAgent.textContent = batch.itemCount > 1 ? `Send selection (${batch.itemCount})` : 'Send selection'
  } else if (batch.mode === 'open') {
    readerNotesAgent.textContent = `Send open (${batch.itemCount})`
  } else {
    readerNotesAgent.textContent = batch.itemCount > 1 ? `Send all (${batch.itemCount})` : 'Send notes'
  }
}

function markSentReaderNotes(context: ReaderPassageContext) {
  const batch = context.batchNotes
  if (!batch) return
  const current = readerNotesByWorkstream.get(context.workstreamId)
  if (!current) return
  let next = current
  let marked = 0
  if (batch.mode === 'selection' && batch.selectionStart !== undefined && batch.selectionEnd !== undefined) {
    const slice = current.slice(batch.selectionStart, batch.selectionEnd)
    if (slice.trim() === context.excerpt.trim()) {
      const startsAtLineStart = batch.selectionStart === 0 || current[batch.selectionStart - 1] === '\n'
      const pattern = startsAtLineStart ? /(^|\n)- \[ \]/g : /\n- \[ \]/g
      const updatedSlice = slice.replace(pattern, (match) => {
        marked += 1
        return match.replace('- [ ]', '- [x]')
      })
      if (marked > 0) {
        next = `${current.slice(0, batch.selectionStart)}${updatedSlice}${current.slice(batch.selectionEnd)}`
      }
    }
  } else if (batch.mode === 'open') {
    if (batch.openBlocks?.length) {
      // Check off only the exact open blocks captured when the dialog opened.
      let rebuilt = current
      for (const block of batch.openBlocks) {
        const index = rebuilt.indexOf(block)
        if (index === -1) continue
        if (index > 0 && rebuilt[index - 1] !== '\n') continue
        const updatedBlock = block.replace(/^- \[ \]/, '- [x]')
        if (updatedBlock !== block) {
          rebuilt = `${rebuilt.slice(0, index)}${updatedBlock}${rebuilt.slice(index + block.length)}`
          marked += 1
        }
      }
      next = rebuilt
    } else {
      next = current.replace(/(^|\n)- \[ \]/g, (match) => {
        marked += 1
        return match.replace('- [ ]', '- [x]')
      })
    }
  }
  if (marked > 0 && next !== current) {
    readerNotesByWorkstream.set(context.workstreamId, next)
    saveStringRecord(READER_SCRATCHPAD_STORAGE_KEY, readerNotesByWorkstream)
    syncScratchpadToSidecar(context.workstreamId, next, true)
    if (selectedProjectId === context.workstreamId) {
      renderReaderNotes()
      setReaderNotesStatus(`Marked ${marked} item${marked === 1 ? '' : 's'} as sent`, 2600)
    }
  }
}

function renderReaderNotes() {
  const workstreamId = selectedProjectId
  const notes = workstreamId ? (readerNotesByWorkstream.get(workstreamId) ?? '') : ''
  const trimmed = notes.trim()
  const openCount = trimmed ? (trimmed.match(/^- \[ \]/gm)?.length ?? 0) : 0
  const totalCount = trimmed
    ? (trimmed.match(/^- \[[ xX]\]/gm)?.length || trimmed.split(/\n{2,}/).filter((block) => block.trim()).length)
    : 0
  const badgeCount = openCount > 0 ? openCount : totalCount
  const open = readerNotesOpen && Boolean(workstreamId)
  readerNotesPanel.classList.toggle('hidden', !open)
  readerNotesToggle.disabled = !workstreamId
  readerNotesToggle.setAttribute('aria-expanded', open ? 'true' : 'false')
  readerNotesToggle.setAttribute('aria-pressed', open ? 'true' : 'false')
  readerNotesToggle.textContent = badgeCount > 0 ? `Notes (${badgeCount})` : 'Notes'
  readerNotesInput.disabled = !workstreamId
  if (readerNotesInput.value !== notes) {
    readerNotesInput.value = notes
  }
  const hasNotes = Boolean(trimmed && workstreamId)
  readerNotesCopy.disabled = !hasNotes
  readerNotesClear.disabled = !hasNotes
  updateReaderNotesActionLabel()
  if (!hasNotes) disarmReaderNotesClear()
}

function saveCurrentReaderNotes(text: string, immediate = false) {
  if (!selectedProjectId) return
  if (text.trim()) readerNotesByWorkstream.set(selectedProjectId, text)
  else readerNotesByWorkstream.delete(selectedProjectId)
  saveStringRecord(READER_SCRATCHPAD_STORAGE_KEY, readerNotesByWorkstream)
  syncScratchpadToSidecar(selectedProjectId, text, immediate)
  disarmReaderNotesClear()
  renderReaderNotes()
  setReaderNotesStatus(text.trim() ? 'Saved' : 'Notes cleared', 1800)
}

function appendReaderSelectionToNotes(context: ReaderPassageContext, noteText = '') {
  hideReaderSelectionBar()
  if (!selectedProjectId || selectedProjectId !== context.workstreamId) return
  const existing = readerNotesByWorkstream.get(selectedProjectId) ?? ''
  const heading = context.heading ? ` · § ${context.heading}` : ''
  const clipped = context.excerpt.length > 900 ? `${context.excerpt.slice(0, 899).trim()}…` : context.excerpt
  const quoted = clipped.split('\n').map((line) => `  > ${line}`).join('\n')
  const trimmedNote = noteText.trim()
  const snippet = `- [ ] ${context.displayPath}${heading}\n${quoted}\n  Note: ${trimmedNote}`
  const next = existing.trim() ? `${existing.replace(/\s+$/, '')}\n\n${snippet}` : snippet
  readerNotesByWorkstream.set(selectedProjectId, next)
  saveStringRecord(READER_SCRATCHPAD_STORAGE_KEY, readerNotesByWorkstream)
  syncScratchpadToSidecar(selectedProjectId, next, true)
  readerNotesOpen = true
  try { localStorage.setItem(READER_NOTES_OPEN_STORAGE_KEY, 'true') } catch { /* ignore */ }
  disarmReaderNotesClear()
  renderReaderNotes()
  readerNotesInput.scrollTop = readerNotesInput.scrollHeight
  readerNotesInput.focus()
  readerNotesInput.setSelectionRange(next.length, next.length)
  setReaderNotesStatus('Clipped to notes', 2200)
}

function renderReadingList() {
  const paths = selectedProjectId ? readingFilesByWorkstream[selectedProjectId] ?? [] : []
  readingListCount.textContent = paths.length ? `(${paths.length})` : ''
  readerSavedCount.textContent = `(${paths.length})`
  readingListToggle.setAttribute('aria-expanded', readingListOpen && Boolean(selectedProjectId) ? 'true' : 'false')
  readingListCard.classList.toggle('hidden', !readingListOpen || !selectedProjectId)
  readerSavedFiles.classList.toggle('hidden', !selectedProjectId || paths.length === 0)
  if (!paths.length) readerSavedFiles.open = false
  const rows = paths.map((filePath, index) => {
    const name = filePath.split(/[\\/]/).pop() || filePath
    const folder = compactPath(filePath.slice(0, -name.length).replace(/[\\/]+$/, ''))
    return `<div class="reading-list-row">
      <button class="secondary-button reading-list-open" type="button" data-reading-index="${index}" title="${esc(filePath)}"><span>${esc(name)}</span><small>${esc(folder)}</small></button>
      <button class="secondary-button reading-list-remove" type="button" data-remove-reading-index="${index}" aria-label="Remove ${esc(name)} from To read">Remove</button>
    </div>`
  }).join('')
  readingList.innerHTML = rows || '<p class="meta">No saved files yet. Open a file by path or from a terminal selection, then keep it here.</p>'
  readerSavedList.innerHTML = rows
}

function disposeReaderFile(file: WorkstreamTextFile | ReaderImage | null) {
  if (file?.kind === 'image' && file.objectUrl) {
    URL.revokeObjectURL(file.objectUrl)
    file.objectUrl = undefined
  }
}

function resetReaderViewState(workstreamId: string | null = null, lastReader?: { path: string; terminalId: string | null }) {
  readerRequestVersion += 1
  readerWorkstreamId = workstreamId
  readerTerminalId = workstreamId ? (resolveWorkstreamTerminalId(workstreamId, lastReader?.terminalId) ?? null) : null
  disposeReaderFile(readerFile)
  readerFile = null
  readerRestorePending = Boolean(lastReader)
  readerHtmlViewMode = 'preview'
  readerHtmlAllowScripts = false
  fileReaderContent.classList.remove('html-preview')
  readerSuggestedFiles = []
  readerSuggestedPartial = false
  readerSuggestedVersion += 1
  fileReaderTitle.textContent = 'Reader'
  fileReaderPath.value = lastReader?.path ?? ''
  fileReaderStatus.textContent = ''
  fileReaderMeta.textContent = ''
  fileReaderContent.innerHTML = readerEmptyHtml
  hideReaderSelectionBar()
  updateReaderKeepButton()
  setReaderPathOpen(true)
  readerRecentFiles.open = true
  readerSavedFiles.open = false
  readingListOpen = false
}

function updateReaderPreviewControls() {
  fileReaderImageSize.classList.toggle('hidden', readerFile?.kind !== 'image')
  if (readerFile?.kind !== 'image') fileReaderImageSize.onclick = null
  const isHtml = Boolean(readerFile && isReaderHtmlFile(readerFile))
  fileReaderHtmlMode.classList.toggle('hidden', !isHtml)
  fileReaderHtmlScripts.classList.toggle('hidden', !isHtml || readerHtmlViewMode !== 'preview')
  if (!isHtml) return
  fileReaderHtmlMode.textContent = readerHtmlViewMode === 'preview' ? 'View source' : 'Preview HTML'
  fileReaderHtmlScripts.setAttribute('aria-pressed', readerHtmlAllowScripts ? 'true' : 'false')
  fileReaderHtmlScripts.textContent = readerHtmlAllowScripts ? 'Scripts: On' : 'Scripts: Off'
}

let readerHtmlPreviewVersion = 0

async function prepareReaderImage(input: PreloadReaderImage): Promise<ReaderImage> {
  const image = new Image()
  image.alt = input.path.split(/[\\/]/).pop() || 'Image preview'
  image.draggable = false
  image.decoding = 'async'
  let objectUrl: string | undefined
  let src: string
  if ('bytes' in input && input.bytes instanceof Uint8Array) {
    const copy = new Uint8Array(input.bytes.byteLength)
    copy.set(input.bytes)
    const blob = new Blob([copy], { type: input.mimeType })
    objectUrl = URL.createObjectURL(blob)
    src = objectUrl
  } else {
    src = `data:${input.mimeType};base64,${'base64' in input ? input.base64 : ''}`
  }
  try {
    // Validate the image before replacing a working preview. Never navigate to the file.
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error('Could not display this image. Check the file and try again.'))
      image.src = src
    })
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
      throw new Error('Could not display this image. Check the file and try again.')
    }
    if (image.naturalWidth * image.naturalHeight > 40_000_000) {
      throw new Error('This image is too large to preview (40 megapixel limit).')
    }
    await image.decode().catch(() => { throw new Error('Could not decode this image.') })
    return {
      kind: 'image',
      path: input.path,
      size: input.size,
      modifiedAt: input.modifiedAt,
      mimeType: input.mimeType,
      image,
      objectUrl,
    }
  } catch (error) {
    if (objectUrl) URL.revokeObjectURL(objectUrl)
    throw error
  }
}

function saveReaderImageViewState(workstreamId: string | null, state: ReaderImageViewState) {
  if (!workstreamId) return
  if (readerImageViewByWorkstream.has(workstreamId)) readerImageViewByWorkstream.delete(workstreamId)
  readerImageViewByWorkstream.set(workstreamId, state)
  if (readerImageViewByWorkstream.size > MAX_READER_IMAGE_VIEW_STATES) {
    const oldestKey = readerImageViewByWorkstream.keys().next().value
    if (oldestKey) readerImageViewByWorkstream.delete(oldestKey)
  }
}

function renderReaderImage(image: HTMLImageElement, workstreamId: string | null, filePath: string) {
  const viewport = document.createElement('div')
  viewport.className = 'reader-image'
  image.style.setProperty('--image-ratio', String(image.naturalWidth / image.naturalHeight))
  const existing = workstreamId ? readerImageViewByWorkstream.get(workstreamId) : undefined
  const saved = existing?.path === filePath ? existing : undefined
  if (workstreamId && existing && existing.path !== filePath) {
    readerImageViewByWorkstream.delete(workstreamId)
  }
  const initialActual = Boolean(saved?.actualSize)
  let restoringScroll = initialActual
  const persist = () => {
    const actualSize = viewport.classList.contains('actual-size')
    saveReaderImageViewState(workstreamId, {
      path: filePath,
      actualSize,
      scrollLeft: actualSize ? Math.max(0, Math.round(viewport.scrollLeft)) : 0,
      scrollTop: actualSize ? Math.max(0, Math.round(viewport.scrollTop)) : 0,
    })
  }
  const applyMode = (actual: boolean) => {
    viewport.classList.toggle('actual-size', actual)
    viewport.tabIndex = actual ? 0 : -1
    fileReaderImageSize.textContent = actual ? 'Fit to window' : 'Actual size'
    image.title = fileReaderImageSize.textContent
  }
  const toggle = (x = 0.5, y = 0.5) => {
    restoringScroll = false
    const actual = !viewport.classList.contains('actual-size')
    applyMode(actual)
    // Zoom around the clicked point, or the center for keyboard and toolbar use.
    viewport.scrollLeft = actual ? Math.max(0, image.clientWidth * x - viewport.clientWidth / 2) : 0
    viewport.scrollTop = actual ? Math.max(0, image.clientHeight * y - viewport.clientHeight / 2) : 0
    persist()
  }
  applyMode(initialActual)
  fileReaderImageSize.onclick = () => toggle()
  image.onclick = event => {
    const x = image.clientWidth > 0 ? event.offsetX / image.clientWidth : 0.5
    const y = image.clientHeight > 0 ? event.offsetY / image.clientHeight : 0.5
    toggle(x, y)
  }
  viewport.addEventListener('scroll', () => {
    if (restoringScroll) return
    persist()
  }, { passive: true })
  viewport.append(image)
  fileReaderContent.replaceChildren(viewport)
  if (initialActual && saved) {
    const restoreScroll = () => {
      if (!viewport.isConnected || !restoringScroll) return
      viewport.scrollLeft = saved.scrollLeft
      viewport.scrollTop = saved.scrollTop
    }
    restoreScroll()
    requestAnimationFrame(() => {
      fitReaderImage()
      restoreScroll()
      restoringScroll = false
    })
  } else {
    persist()
  }
}

function fitReaderImage() {
  const viewport = readerFile?.kind === 'image' ? readerFile.image.parentElement : null
  if (!viewport?.offsetWidth) return
  // Allow for the header, wrapped toolbar and saved files above the image.
  const top = viewport.getBoundingClientRect().top + viewScroller().scrollTop
  viewport.style.setProperty('--preview-top', Math.ceil(top) + 'px')
}

new ResizeObserver(() => {
  if (readerFile?.kind === 'image') requestAnimationFrame(fitReaderImage)
}).observe(fileReaderView)

function renderCurrentReaderFile() {
  const file = readerFile
  updateReaderPreviewControls()
  if (!file) {
    fileReaderContent.classList.remove('html-preview')
    return
  }
  if (file.kind === 'image') {
    fileReaderContent.classList.remove('html-preview')
    renderReaderImage(file.image, readerWorkstreamId, file.path)
  } else if (isReaderHtmlFile(file) && readerHtmlViewMode === 'preview') {
    const previewVersion = ++readerHtmlPreviewVersion
    fileReaderContent.classList.add('html-preview')
    const shell = document.createElement('div')
    shell.className = 'reader-html-shell'
    const banner = document.createElement('div')
    banner.className = 'reader-html-banner'
    banner.textContent = readerHtmlAllowScripts
      ? 'Isolated HTML preview · inline scripts enabled in an opaque sandbox (network, storage, and local file access blocked).'
      : 'Isolated HTML preview · scripts disabled. Click “Scripts: Off” in the toolbar to allow inline interactive controls.'
    const frame = document.createElement('iframe')
    frame.className = 'reader-html-frame'
    frame.title = file.path.split(/[\\/]/).pop() || 'HTML preview'
    frame.setAttribute('sandbox', readerHtmlAllowScripts ? 'allow-scripts' : '')
    frame.setAttribute('referrerpolicy', 'no-referrer')
    shell.append(banner, frame)
    fileReaderContent.replaceChildren(shell)
    const kind = readerHtmlAllowScripts ? 'preview-scripts' : 'preview-static'
    void window.gogoagent.frames.registerSandboxedHtml({ html: file.content, kind })
      .then((frameUrl) => {
        if (previewVersion !== readerHtmlPreviewVersion || !frame.isConnected) return
        frame.src = frameUrl
      })
      .catch(() => {
        if (previewVersion !== readerHtmlPreviewVersion || !frame.isConnected) return
        frame.setAttribute('sandbox', '')
        frame.srcdoc = file.content
      })
  } else if (file.kind === 'markdown') {
    fileReaderContent.classList.remove('html-preview')
    fileReaderContent.innerHTML = renderMarkdownReader(file.content)
  } else {
    fileReaderContent.classList.remove('html-preview')
    fileReaderContent.innerHTML = `<pre class="file-reader-plain">${esc(file.content)}</pre>`
  }
  hideReaderSelectionBar()
}

function updateReaderKeepButton() {
  const file = readerFile
  const workstreamId = readerWorkstreamId
  updateReaderPreviewControls()
  fileReaderRefresh.classList.toggle('hidden', !file)
  fileReaderKeep.classList.toggle('hidden', !file || !workstreamId)
  if (!file || !workstreamId) return
  const saved = (readingFilesByWorkstream[workstreamId] ?? []).includes(file.path)
  fileReaderKeep.disabled = saved
  fileReaderKeep.textContent = saved ? 'In Files to read' : 'Add to Files to read'
}

function setReaderPathOpen(open: boolean, focus = false) {
  fileReaderForm.classList.toggle('hidden', !open)
  fileReaderPathToggle.classList.toggle('hidden', !readerFile)
  fileReaderPathToggle.setAttribute('aria-expanded', open ? 'true' : 'false')
  fileReaderPathToggle.textContent = open ? 'Hide path' : 'Open another file'
  if (focus) {
    fileReaderPath.focus()
    fileReaderPath.select()
  }
}

async function readReaderPath(restoring = false, fallbackPath?: string) {
  readerRestorePending = false
  const version = ++readerRequestVersion
  const workstreamId = readerWorkstreamId
  const filePath = fileReaderPath.value
  const previousFile = readerFile
  fileReaderStatus.textContent = 'Opening file…'
  if (!workstreamId || workstreamId !== selectedProjectId) {
    fileReaderStatus.textContent = 'Select a workstream to read its files here.'
    return
  }
  try {
    const resolvedTerminalId = resolveWorkstreamTerminalId(workstreamId, readerTerminalId)
    readerTerminalId = resolvedTerminalId ?? null
    const readWithTerminalFallback = async (targetPath: string) => {
      try {
        return await window.gogoagent.workstreams.readFile(workstreamId, targetPath, readerTerminalId ?? undefined)
      } catch (error) {
        if (readerTerminalId && /terminal not found in this workstream/i.test((error as Error).message)) {
          readerTerminalId = null
          return await window.gogoagent.workstreams.readFile(workstreamId, targetPath, undefined)
        }
        throw error
      }
    }
    let result: Awaited<ReturnType<typeof window.gogoagent.workstreams.readFile>>
    try {
      result = await readWithTerminalFallback(filePath)
    } catch (error) {
      if (
        fallbackPath
        && fallbackPath !== filePath
        && /file not found/i.test((error as Error).message)
      ) {
        result = await readWithTerminalFallback(fallbackPath)
      } else {
        throw error
      }
    }
    if (version !== readerRequestVersion || workstreamId !== selectedProjectId) return
    const file = result.kind === 'image' ? await prepareReaderImage(result) : result
    if (version !== readerRequestVersion || workstreamId !== selectedProjectId) {
      disposeReaderFile(file)
      return
    }
    if (previousFile?.path !== file.path) {
      readerHtmlViewMode = 'preview'
      readerHtmlAllowScripts = false
    }
    if (file.kind !== 'image') {
      readerImageViewByWorkstream.delete(workstreamId)
    }
    disposeReaderFile(previousFile)
    readerFile = file
    readerLastOpenByWorkstream.set(workstreamId, { path: file.path, terminalId: readerTerminalId })
    fileReaderPath.value = file.path
    fileReaderTitle.textContent = file.path.split(/[\\/]/).pop() || file.path
    const dimensions = file.kind === 'image' ? `${file.image.naturalWidth} × ${file.image.naturalHeight} px · ` : ''
    fileReaderMeta.textContent = `${dimensions}${fmtBytes(file.size)} · modified ${fmtRelative(file.modifiedAt)}`
    renderCurrentReaderFile()
    if (!restoring) viewScrollPositions.delete('reader:' + workstreamId)
    fileReaderStatus.textContent = ''
    updateReaderKeepButton()
    setReaderPathOpen(false)
    readerRecentFiles.open = false
    renderRecentReadableFiles()
    if (file.kind === 'image') fitReaderImage()
    if (currentWorkstreamView === 'reader') {
      if (restoring) finishViewScroll(true)
      else {
        restoreViewScroll()
        fileReaderContent.focus({ preventScroll: true })
      }
    }
  } catch (error) {
    if (version !== readerRequestVersion || workstreamId !== selectedProjectId) return
    const message = (error as Error).message.replace(/^\/workstreams\/[^ ]+\/read-file -> \d+: /, '')
    fileReaderStatus.textContent = previousFile ? `${message} Showing the previously loaded version.` : message
    setReaderPathOpen(true, currentWorkstreamView === 'reader')
  }
}

async function openFileReader(filePath: string, workstreamId: string | null, terminalId: string | null = null, fallbackPath?: string) {
  if (!workstreamId) {
    setAppNotice('Attach this terminal to a workstream to read its files here.')
    return
  }
  if (selectedProjectId !== workstreamId) await selectProject(workstreamId, 'reader')
  if (selectedProjectId !== workstreamId) return
  readerWorkstreamId = workstreamId
  readerRestorePending = false
  if (filePath.trim()) {
    readerTerminalId = resolveWorkstreamTerminalId(workstreamId, terminalId) ?? null
    fileReaderPath.value = filePath
  }
  setWorkstreamView('reader')
  if (filePath.trim()) {
    setReaderPathOpen(!readerFile)
    void readReaderPath(false, fallbackPath)
  } else {
    fileReaderStatus.textContent = ''
    setReaderPathOpen(true, true)
  }
}

function selectedFilePath(selection: string) {
  const firstLine = selection.trim().split(/\r?\n/, 1)[0]
    .trim()
    .replace(/^[`'"<(\[*]+|[`'">)\]*]+$/g, '')
    .replace(/#[^/\\]*$/, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/[.,;!?]+$/, '')
  if (firstLine.startsWith('file://')) {
    try {
      const parsed = new URL(firstLine)
      if (parsed.protocol === 'file:') return decodeURIComponent(parsed.pathname)
    } catch {
      return firstLine
    }
  }
  return firstLine
}

const TERMINAL_LINK_PATTERN = /(?:file:\/\/\/[^\s"'`<>()[\]]+|(?:~\/|\/|\.\.?\/)[A-Za-z0-9._@\-/]+\.[A-Za-z0-9]{1,12}(?::\d+(?::\d+)?)?|[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)+\.[A-Za-z0-9]{1,12}(?::\d+(?::\d+)?)?|\b[A-Za-z0-9._-]+\.(?:md|markdown|mdown|html?|png|jpe?g|gif|webp|ico|bmp|avif)(?::\d+(?::\d+)?)?)/gi

function registerTerminalFileLinkProvider(
  terminal: InstanceType<typeof window.Terminal>,
  terminalId: string,
) {
  if (!terminal.registerLinkProvider || !terminal.buffer) return undefined
  const isMac = /mac/i.test(navigator.platform || navigator.userAgent)
  const modLabel = isMac ? 'Cmd' : 'Ctrl'
  return terminal.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      const activeBuffer = terminal.buffer?.active
      if (!activeBuffer) {
        callback(undefined)
        return
      }
      const targetIndex = bufferLineNumber - 1
      const targetLine = activeBuffer.getLine(targetIndex)
      if (!targetLine) {
        callback(undefined)
        return
      }

      // Reconstruct wrapped lines so long paths (such as AGY brain paths) link cleanly.
      let startIndex = targetIndex
      for (let steps = 0; steps < 4 && startIndex > 0; steps += 1) {
        const line = activeBuffer.getLine(startIndex)
        if (!line?.isWrapped) break
        startIndex -= 1
      }
      let endIndex = targetIndex
      for (let steps = 0; steps < 4 && endIndex + 1 < activeBuffer.length; steps += 1) {
        const nextLine = activeBuffer.getLine(endIndex + 1)
        if (!nextLine?.isWrapped) break
        endIndex += 1
      }

      const segments: Array<{ y: number; startOffset: number; text: string }> = []
      let combined = ''
      for (let lineIndex = startIndex; lineIndex <= endIndex; lineIndex += 1) {
        const line = activeBuffer.getLine(lineIndex)
        if (!line) continue
        // Preserve trailing width on intermediate wrapped rows so column offsets stay exact.
        const text = line.translateToString(lineIndex === endIndex)
        segments.push({ y: lineIndex + 1, startOffset: combined.length, text })
        combined += text
      }
      if (!combined.trim()) {
        callback(undefined)
        return
      }

      const offsetToCell = (offset: number) => {
        for (let index = segments.length - 1; index >= 0; index -= 1) {
          const segment = segments[index]
          if (offset >= segment.startOffset) {
            return { x: offset - segment.startOffset + 1, y: segment.y }
          }
        }
        return { x: 1, y: bufferLineNumber }
      }

      const links: TerminalLink[] = []
      TERMINAL_LINK_PATTERN.lastIndex = 0
      for (const match of combined.matchAll(TERMINAL_LINK_PATTERN)) {
        const raw = match[0]
        const startOffset = match.index ?? 0
        if (!raw) continue
        // Skip URLs like https://example.com/foo/bar.md
        const before = combined.slice(Math.max(0, startOffset - 12), startOffset)
        if (!raw.startsWith('file://') && /(?:https?|ssh|ftp|mailto):\/\/\S*$/i.test(before)) continue
        const trimmedRaw = raw.replace(/[.,;:!?)]+$/, '')
        if (!trimmedRaw) continue
        const endOffset = startOffset + trimmedRaw.length - 1
        const startCell = offsetToCell(startOffset)
        const endCell = offsetToCell(endOffset)
        if (bufferLineNumber < startCell.y || bufferLineNumber > endCell.y) continue
        const cleanPath = selectedFilePath(trimmedRaw)
        if (!cleanPath) continue
        links.push({
          range: { start: startCell, end: endCell },
          text: trimmedRaw,
          decorations: { pointerCursor: true, underline: true },
          activate(event) {
            if (!event.ctrlKey && !event.metaKey) return
            event.preventDefault()
            const view = terminalViews.get(terminalId)
            const workstreamId = view?.record.workstreamId ?? selectedProjectId
            void openFileReader(cleanPath, workstreamId, view?.record.id ?? null)
          },
          hover() {
            const view = terminalViews.get(terminalId)
            if (view) view.element.title = `${modLabel}+Click to open ${cleanPath} in Reader`
          },
          leave() {
            const view = terminalViews.get(terminalId)
            if (view) view.element.title = ''
          },
        })
      }

      callback(links.length ? links : undefined)
    },
  })
}

function hideTerminalContextMenu() {
  terminalContextMenu.classList.add('hidden')
  contextTerminalId = null
  contextSelection = ''
}

async function copyText(text: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', 'true')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  document.execCommand('copy')
  textarea.remove()
}

function recordTerminalInput(view: TerminalView, data: string) {
  const activityAt = new Date().toISOString()
  view.record.lastActivityAt = activityAt
  bumpProjectActivity(view.record.workstreamId, activityAt)
  void window.gogoagent.terminals.write(view.record.id, data)
}

function copyTerminalSelection(view: TerminalView) {
  if (!view.terminal.hasSelection?.()) return false
  const selection = view.terminal.getSelection?.() ?? ''
  if (!selection) return false
  void copyText(selection)
    .then(() => {
      if (terminalViews.get(view.record.id) === view) terminalStatus.textContent = 'Selection copied'
    })
    .catch((error) => {
      if (terminalViews.get(view.record.id) === view) terminalStatus.textContent = `Selection copy failed: ${(error as Error).message}`
    })
  view.terminal.clearSelection?.()
  return true
}

const DEC_PRIVATE_MODE_PATTERN = /\x1b\[\?([0-9;]+)([hl])/g

function trackBracketedPasteMode(record: TerminalSessionRecord, data: string) {
  if (!data.includes('\x1b[?')) return
  DEC_PRIVATE_MODE_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = DEC_PRIVATE_MODE_PATTERN.exec(data)) !== null) {
    const params = match[1].split(';')
    const enabled = match[2] === 'h'
    if (params.includes('2004')) {
      record.bracketedPasteMode = enabled
    }
    if (params.includes('1049') || params.includes('1047') || params.includes('47')) {
      record.altScreenMode = enabled
    }
  }
}

function syncXtermBracketedPasteMode(view: TerminalView) {
  const shouldEnable = view.record.bracketedPasteMode === true
    || (view.record.bracketedPasteMode === undefined && view.record.status === 'running' && view.record.kind !== 'shell')
  if (shouldEnable) {
    view.terminal.write('\x1b[?2004h')
  }
}

function syncXtermAltScreenMode(view: TerminalView) {
  if (view.record.altScreenMode === true) {
    view.terminal.write('\x1b[?1049h')
  }
}

function pasteClipboardIntoTerminal(view: TerminalView) {
  if (!navigator.clipboard?.readText) return false
  void navigator.clipboard.readText()
    .then((text) => {
      if (!text || terminalViews.get(view.record.id) !== view) return
      const isLiveAgent = view.record.status === 'running' && view.record.kind !== 'shell'
      const hasNewline = /[\r\n]/.test(text)
      // Agent TUIs (AGY, Claude, Codex) rely on bracketed paste for multi-line
      // input; sending raw newlines when xterm missed the startup \x1b[?2004h
      // sequence can prematurely submit or corrupt the TUI.
      if (isLiveAgent && hasNewline && view.record.bracketedPasteMode !== false) {
        recordTerminalInput(view, terminalPastePayload(text.replace(/\r\n/g, '\n')))
        return
      }
      if (view.terminal.paste) {
        view.terminal.paste(text)
      } else {
        recordTerminalInput(view, text)
      }
    })
    .catch((error) => {
      if (terminalViews.get(view.record.id) === view) terminalStatus.textContent = `Paste failed: ${(error as Error).message}`
    })
  return true
}

const flashButtonState = new WeakMap<HTMLButtonElement, { original: string; timer: number }>()

function flashButton(button: HTMLButtonElement, label: string) {
  const target = button.querySelector<HTMLElement>('.button-label') ?? button
  const existing = flashButtonState.get(button)
  if (existing) window.clearTimeout(existing.timer)
  const original = existing ? existing.original : (target.textContent ?? '')
  target.textContent = label
  const timer = window.setTimeout(() => {
    target.textContent = original
    flashButtonState.delete(button)
  }, 1400)
  flashButtonState.set(button, { original, timer })
}

function highlight(text: string, query: string): string {
  const q = query.trim().toLowerCase()
  if (!q) return esc(text)
  const lower = text.toLowerCase()
  let cursor = 0
  let html = ''
  while (cursor < text.length) {
    const index = lower.indexOf(q, cursor)
    if (index === -1) {
      html += esc(text.slice(cursor))
      break
    }
    html += esc(text.slice(cursor, index))
    html += `<mark>${esc(text.slice(index, index + q.length))}</mark>`
    cursor = index + q.length
  }
  return html
}

function getCachedValue<T>(cache: Map<string, CacheEntry<T>>, key: string, ttlMs: number) {
  const entry = cache.get(key)
  if (!entry) return null
  if (Date.now() - entry.cachedAt > ttlMs) {
    cache.delete(key)
    return null
  }
  cache.delete(key)
  cache.set(key, entry)
  return entry.value
}

function setCachedValue<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T, maxEntries = PROJECT_DETAIL_CACHE_MAX_ENTRIES) {
  cache.delete(key)
  while (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    cache.delete(oldestKey)
  }
  cache.set(key, { value, cachedAt: Date.now() })
}

function pruneCache<T>(cache: Map<string, CacheEntry<T>>, ttlMs: number) {
  const now = Date.now()
  for (const [key, entry] of cache) {
    if (now - entry.cachedAt > ttlMs) cache.delete(key)
  }
}

function pruneRendererCaches() {
  pruneCache(projectDetailCache, PROJECT_DETAIL_CACHE_MS)
  pruneCache(projectDocumentCache, PROJECT_DETAIL_CACHE_MS)
  pruneCache(overviewExcerptsCache, SESSION_DETAIL_CACHE_MS)
  sessionDetailCache.pruneExpired()
  sessionDigestSummaryCache.pruneExpired()
}

async function getProjectDetail(projectId: string) {
  const detail = await window.gogoagent.projects.get(projectId)
  setCachedValue(projectDetailCache, projectId, detail)
  return detail
}

async function getSessionDetail(sessionId: string) {
  const cached = sessionDetailCache.get(sessionId)
  if (cached) return cached
  const pending = sessionDetailRequests.get(sessionId)
  if (pending) return pending

  const request = window.gogoagent.sessions.get(sessionId)
    .then((detail) => {
      sessionDetailCache.set(sessionId, detail)
      sessionDigestSummaryCache.set(sessionId, extractSessionDigestSummary(detail))
      return detail
    })
    .finally(() => {
      if (sessionDetailRequests.get(sessionId) === request) sessionDetailRequests.delete(sessionId)
    })
  sessionDetailRequests.set(sessionId, request)
  return request
}

function currentWorkstreamTerminals() {
  return [...terminalViews.values()]
    .filter((view) => {
      if (selectedProjectId) return view.record.workstreamId === selectedProjectId
      return !view.record.workstreamId || view.record.id === activeTerminalId
    })
    .sort((a, b) => a.record.startedAt.localeCompare(b.record.startedAt))
}

function sameStringArray(a: string[] | undefined, b: string[] | undefined) {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  return left.every((value, index) => value === right[index])
}

function bumpProjectActivity(workstreamId: string | undefined, timestamp = new Date().toISOString()) {
  if (!workstreamId || showArchivedWorkstreams) return false

  const project = projects.find((entry) => entry.id === workstreamId)
  if (!project || timestamp.localeCompare(project.lastUpdatedAt) <= 0) return false

  const nowMs = Date.now()
  const previousMs = Date.parse(project.lastUpdatedAt)
  const nextMs = Date.parse(timestamp)
  const lastRenderedMs = projectActivityRenderedAt.get(workstreamId) ?? 0
  const staleEnoughToShow =
    !Number.isFinite(previousMs) ||
    !Number.isFinite(nextMs) ||
    nextMs - previousMs >= 60_000
  const shouldRender =
    staleEnoughToShow ||
    nowMs - lastRenderedMs >= PROJECT_ACTIVITY_UI_THROTTLE_MS

  if (!shouldRender) return false

  projectActivityRenderedAt.set(workstreamId, nowMs)
  const updatedProject = { ...project, lastUpdatedAt: timestamp }
  projects = projects.map((entry) => entry.id === workstreamId ? updatedProject : entry)

  if (currentDetail?.project.id === workstreamId && timestamp.localeCompare(currentDetail.project.lastUpdatedAt) > 0) {
    currentDetail = { ...currentDetail, project: { ...currentDetail.project, lastUpdatedAt: timestamp } }
    setCachedValue(projectDetailCache, workstreamId, currentDetail)
    renderDetailMeta(currentDetail.project)
  }

  // Keep the sidebar stable while output is streaming. Re-sorting and
  // rebuilding every card here can move a click target or drop keyboard focus.
  const card = projectRows.get(`card:${workstreamId}`)?.node
  const activity = card?.querySelector<HTMLElement>('.session-card-meta')
  if (activity) {
    activity.textContent = fmtRelative(timestamp)
    activity.title = timestamp
  }
  return true
}

function liveTerminalIds(project: Project) {
  const ids = new Set(
    (project.activeTerminalIds ?? []).filter(id => terminalViews.get(id)?.record.status !== 'exited'),
  )
  for (const view of terminalViews.values()) {
    if (view.record.workstreamId === project.id && view.record.status === 'running') {
      ids.add(view.record.id)
    }
  }
  return [...ids]
}

function projectNeedsInputTerminalIds(project: Project) {
  return liveTerminalIds(project).filter(id => {
    const view = terminalViews.get(id)
    return view ? terminalNeedsInput(view) : project.needsInputTerminalIds?.includes(id)
  })
}

function projectFirstNeedsInputTerminalId(project: Project | undefined) {
  if (!project) return undefined
  return projectNeedsInputTerminalIds(project)[0]
}

async function jumpToNeedsInputTerminal(projectId: string, terminalId?: string) {
  setWorkstreamListOpen(false)
  const project = projects.find((entry) => entry.id === projectId)
  const targetId = terminalId ?? projectFirstNeedsInputTerminalId(project)
  if (selectedProjectId !== projectId) {
    await selectProject(projectId, 'terminal')
    if (selectedProjectId !== projectId) return
  }

  const view = targetId ? terminalViews.get(targetId) : undefined
  if (view) {
    selectTerminal(view.record.id, { jumpToPrompt: true })
    return
  }

  const fallback = currentWorkstreamTerminals().find(terminalNeedsInput)
  if (fallback) {
    selectTerminal(fallback.record.id, { jumpToPrompt: true })
  }
}

function normalizedTerminalText(data: string) {
  return stripAnsi(data)
    .replace(/\u00a0/g, ' ')
    .replace(/\r/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
}

function updateTerminalNeedsInputSuppression(view: TerminalView, data: string) {
  if (!data) return false

  const text = normalizedTerminalText(data)
  if (!text) return false

  const shouldSuppress = /\bno response requested\b/i.test(text)
    || /\bno need to (?:check in|respond)\b/i.test(text)
    || /\bi'?ll (?:ping|come back|let you know)\b/i.test(text)
    || /\b(?:shells?|commands?|jobs?) still running\b/i.test(text)
    || /\bbackground command\b/i.test(text)
    || /\bwaiting on (?:the )?background\b/i.test(text)
    || /\bwaiting on .* to complete\b/i.test(text)
  const shouldClearSuppression = /\b(?:awaiting|waiting for|needs) (?:user )?input\b/i.test(text)
    || /\binput required\b/i.test(text)
    || /\bapproval required\b/i.test(text)
    || /\bpress (?:enter|y|n)\b/i.test(text)
    || /\benter to select\b/i.test(text)
    || /\bselect (?:one|an option)\b/i.test(text)
    || /\bchoose (?:one|an option|a number)\b/i.test(text)
    || /\bi need from you\b/i.test(text)
    || /\bplease (?:confirm|provide|choose|select|approve)\b/i.test(text)
    || /\bdo you want to\b/i.test(text)

  const next = shouldSuppress ? true : shouldClearSuppression ? false : view.needsInputSuppressed ?? false
  if ((view.needsInputSuppressed ?? false) === next) return false
  view.needsInputSuppressed = next
  return true
}

function terminalNeedsInput(view: TerminalView) {
  return view.record.status === 'running' && Boolean(view.record.needsInput) && !view.needsInputSuppressed
}

function loadedSessionDigestSummaries(detail: ProjectDetail): SessionDigestSummary[] {
  const summaries: SessionDigestSummary[] = []
  for (const session of detail.sessions) {
    const sessionDetail = sessionDetailCache.get(session.id)
    if (sessionDetail) {
      summaries.push(extractSessionDigestSummary(sessionDetail))
      continue
    }
    const summary = sessionDigestSummaryCache.get(session.id)
    if (summary) summaries.push(summary)
  }
  return summaries
}

async function loadWorkstreamContextPreview(detail: ProjectDetail, selectionVersion: number) {
  const recentSessions = detail.sessions
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 3)
  const results = await Promise.allSettled(recentSessions.map((session) => getSessionDetail(session.id)))
  if (selectionVersion !== projectSelectionVersion || currentDetail?.project.id !== detail.project.id) return
  contextPreviewLoadedIds.add(detail.project.id)
  if (results.length && results.every((result) => result.status === 'rejected')) contextPreviewFailedIds.add(detail.project.id)
  else contextPreviewFailedIds.delete(detail.project.id)
  renderWorkstreamDigest(currentDetail)
}

function digestTerminalState(): WorkstreamDigestItem {
  const terminals = currentWorkstreamTerminals()
  if (!terminals.length) {
    return {
      label: 'Terminal',
      value: 'No live terminal',
      tone: 'muted',
    }
  }

  const running = terminals.filter((view) => view.record.status === 'running')
  const needingInput = terminals.filter(terminalNeedsInput)
  const detail = terminals
    .slice(-3)
    .map((view) => {
      const state = terminalNeedsInput(view) ? 'needs input' : view.record.status
      const activeAt = view.record.lastActivityAt ?? view.record.endedAt ?? view.record.startedAt
      return `${terminalLabel(view.record.kind)} ${state} · ${fmtRelative(activeAt)}`
    })
    .join(' · ')

  if (needingInput.length) {
    return {
      label: 'Terminal',
      value: `${needingInput.length} needs input`,
      detail,
      tone: 'attention',
      terminalId: needingInput[0]?.record.id,
    }
  }

  return {
    label: 'Terminal',
    value: running.length
      ? `${running.length} running`
      : `${terminals.length} terminal${terminals.length === 1 ? '' : 's'} attached`,
    detail,
  }
}

function latestDigestAction(detail: ProjectDetail): WorkstreamDigestItem {
  const latestMessage = selectLatestDigestExcerpt(loadedSessionDigestSummaries(detail), 'latestUpdate')

  if (latestMessage) {
    return {
      label: 'Agent update',
      value: latestMessage.value,
      detail: `${latestMessage.sessionTitle} · ${fmtRelative(latestMessage.timestamp)}`,
      sessionId: latestMessage.sessionId,
    }
  }

  const latestSession = detail.sessions
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  return {
    label: 'Recent session',
    value: latestSession ? latestSession.title || latestSession.id : 'No session activity yet',
    detail: latestSession ? `updated ${fmtRelative(latestSession.updatedAt)}` : undefined,
    tone: latestSession ? undefined : 'muted',
    sessionId: latestSession?.id,
  }
}

function latestRequestDigest(detail: ProjectDetail): WorkstreamDigestItem {
  const latestRequest = selectLatestDigestExcerpt(loadedSessionDigestSummaries(detail), 'latestRequest')

  if (latestRequest) {
    return {
      label: 'Your request',
      value: latestRequest.value,
      detail: `${latestRequest.sessionTitle} · ${fmtRelative(latestRequest.timestamp)}`,
      sessionId: latestRequest.sessionId,
    }
  }

  return {
    label: 'Your request',
    value: contextPreviewFailedIds.has(detail.project.id)
      ? 'Recent transcript could not be loaded.'
      : detail.sessions.length && !contextPreviewLoadedIds.has(detail.project.id)
        ? 'Loading recent transcript…'
        : 'No request text in the loaded recent sessions.',
    tone: 'muted',
  }
}

function renderWorkstreamDigest(detail: ProjectDetail) {
  const statusNote = workstreamStatusNote(detail.project)
  const items: WorkstreamDigestItem[] = [
    statusNote
      ? { label: 'Status', value: statusNote }
      : {
          label: 'Status',
          value: `${detail.project.sessionCount} session${detail.project.sessionCount === 1 ? '' : 's'} · active ${fmtRelative(detail.project.lastUpdatedAt)}`,
          detail: compactPath(detail.project.repoRoot),
          tone: 'muted',
        },
    digestTerminalState(),
    latestDigestAction(detail),
    latestRequestDigest(detail),
  ]

  workstreamDigest.innerHTML = items
    .map((item) => `
      <div
        class="workstream-digest-row${item.tone ? ` ${esc(item.tone)}` : ''}${item.terminalId || item.sessionId ? ' actionable' : ''}"
        ${item.terminalId ? `data-terminal-id="${esc(item.terminalId)}" role="button" tabindex="0" title="Jump to the waiting terminal."` : ''}
        ${item.sessionId ? `data-session-id="${esc(item.sessionId)}" role="button" tabindex="0" title="Open the source transcript."` : ''}
      >
        <span class="workstream-digest-label">${esc(item.label)}</span>
        <span class="workstream-digest-main">${esc(item.value)}</span>
        ${item.detail ? `<span class="workstream-digest-detail">${esc(item.detail)}</span>` : ''}
      </div>
    `)
    .join('')
  renderWorkstreamState(detail)
  renderWorkstreamChanges(detail)
}

function renderWorkstreamChanges(detail: ProjectDetail) {
  const visit = changeVisit?.workstreamId === detail.project.id ? changeVisit : null
  if (!visit?.ready) {
    workstreamChangesTitle.textContent = 'Recent activity'
    workstreamChangesMeta.textContent = 'Checking recorded activity…'
    workstreamChangesList.innerHTML = '<p class="meta">Reading workstream history…</p>'
    workstreamChangesNote.textContent = ''
    return
  }
  const baseline = visit.previousViewedAt
  const baselineMs = baseline ? Date.parse(baseline) : Number.NaN
  const afterVisit = (value?: string) => Boolean(value && Number.isFinite(baselineMs) && Date.parse(value) > baselineMs)
  workstreamChangesTitle.textContent = baseline ? 'Since your last visit' : 'Recent activity'
  workstreamChangesMeta.textContent = baseline ? `Last opened ${fmtRelative(baseline)}` : ''

  const items: WorkstreamChangeItem[] = []
  const waiting = currentWorkstreamTerminals().find(terminalNeedsInput)
  if (waiting) items.push({ label: 'Needs you now', value: `${terminalLabel(waiting.record.kind)} is waiting for input.`, when: waiting.record.lastActivityAt, tone: 'attention', action: 'terminal', id: waiting.record.id })

  const { check, latestUpdate, hasMessages } = changeSessionDigest
  if (check) items.push({ label: 'Check mentioned', value: check.value, when: check.when, tone: 'check', action: 'session', id: check.sessionId })

  if (afterVisit(detail.project.state?.updatedAt)) {
    const state = detail.project.state
    const value = state?.blocker?.trim()
      ? `Current blocker: ${digestText(state.blocker, 150)}`
      : state?.currentState?.trim()
        ? digestText(state.currentState, 150)
        : state?.nextAction?.trim()
          ? `Next action: ${digestText(state.nextAction, 150)}`
          : 'Saved workstream notes were updated.'
    items.push({ label: 'Handoff updated', value, when: state?.updatedAt, tone: 'knowledge', action: 'handoff' })
  }
  if (currentWorkstreamDocument?.workstreamId === detail.project.id && afterVisit(currentWorkstreamDocument.updatedAt)) {
    items.push({ label: 'Article updated', value: 'The working document has newer saved content.', when: currentWorkstreamDocument.updatedAt, tone: 'knowledge', action: 'article' })
  }

  if (latestUpdate) items.push({ label: 'Agent update', value: latestUpdate.value, when: latestUpdate.when, tone: 'activity', action: 'session', id: latestUpdate.sessionId })
  if (!hasMessages && changeSessionCount > 0) {
    const latestSession = detail.sessions
      .filter((session) => !baseline || afterVisit(session.updatedAt))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
    if (latestSession) items.push({ label: 'Session activity', value: latestSession.title || latestSession.id, when: latestSession.updatedAt, tone: 'activity', action: 'session', id: latestSession.id })
  }
  const ended = currentWorkstreamTerminals().filter((view) => afterVisit(view.record.endedAt)).at(-1)
  if (ended && items.length < 4) items.push({ label: 'Terminal ended', value: `${terminalLabel(ended.record.kind)} exited.`, when: ended.record.endedAt, tone: 'muted', action: 'terminal', id: ended.record.id })

  workstreamChangesList.innerHTML = items.length
    ? items.slice(0, 4).map((item) => `<button class="workstream-change-row ${item.tone}" type="button" data-change-action="${item.action}" ${item.id ? `data-change-id="${esc(item.id)}"` : ''}>
        <span class="workstream-change-copy"><span class="workstream-change-label">${esc(item.label)}</span><span class="workstream-change-text">${esc(item.value)}</span></span>
        <span class="workstream-change-time">${item.when ? esc(fmtRelative(item.when)) : ''}</span>
      </button>`).join('')
    : `<p class="meta">${changeSessionLoad === 'loading' ? 'Reading recent session excerpts…' : baseline ? 'No recorded changes since your last visit.' : 'No recorded activity yet.'}</p>`
  workstreamChangesNote.textContent = [
    changeSessionLoad === 'loading' && items.length ? 'Checking recent session excerpts…' : '',
    changeSessionLoad === 'error' ? 'Some recent session excerpts could not be loaded.' : '',
    changeSessionLoad !== 'loading' && changeSessionCount > 4 ? `Checked excerpts from up to 4 of ${changeSessionCount} ${baseline ? 'updated' : 'recorded'} sessions. Open Activity for the full history.` : '',
  ].filter(Boolean).join(' ')
}

function overviewExcerptsCacheKey(detail: ProjectDetail, baseline?: string) {
  const sessionKey = detail.sessions
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 6)
    .map((session) => `${session.id}:${session.updatedAt}`)
    .join('|')
  return `${detail.project.id}::${baseline ?? ''}::${sessionKey}`
}

async function loadWorkstreamOverviewExcerpts(detail: ProjectDetail, selectionVersion: number) {
  const baseline = changeVisit?.workstreamId === detail.project.id ? changeVisit.previousViewedAt : undefined
  const cacheKey = overviewExcerptsCacheKey(detail, baseline)
  const cached = getCachedValue(overviewExcerptsCache, cacheKey, SESSION_DETAIL_CACHE_MS)
  if (cached) {
    for (const summary of cached.summaries) sessionDigestSummaryCache.set(summary.sessionId, summary)
    contextPreviewLoadedIds.add(detail.project.id)
    contextPreviewFailedIds.delete(detail.project.id)
    changeSessionDigest = cached.changes
    changeSessionCount = cached.changeSessionCount
    changeSessionLoad = 'loaded'
    renderWorkstreamDigest(detail)
    return
  }

  changeSessionDigest = { hasMessages: false }
  changeSessionLoad = 'loading'
  renderWorkstreamChanges(detail)

  try {
    const excerpts = await window.gogoagent.workstreams.getOverviewExcerpts(detail.project.id, baseline)
    if (selectionVersion !== projectSelectionVersion || currentDetail?.project.id !== detail.project.id) return
    setCachedValue(overviewExcerptsCache, cacheKey, excerpts)
    for (const summary of excerpts.summaries) sessionDigestSummaryCache.set(summary.sessionId, summary)
    contextPreviewLoadedIds.add(detail.project.id)
    contextPreviewFailedIds.delete(detail.project.id)
    changeSessionDigest = excerpts.changes
    changeSessionCount = excerpts.changeSessionCount
    changeSessionLoad = 'loaded'
    renderWorkstreamDigest(currentDetail)
  } catch (error) {
    if (selectionVersion !== projectSelectionVersion || currentDetail?.project.id !== detail.project.id) return
    if (/ -> 404\b/.test((error as Error).message)) {
      void loadWorkstreamChanges(detail, selectionVersion)
      void loadWorkstreamContextPreview(detail, selectionVersion)
      return
    }
    contextPreviewLoadedIds.add(detail.project.id)
    contextPreviewFailedIds.add(detail.project.id)
    changeSessionLoad = 'error'
    renderWorkstreamDigest(currentDetail)
  }
}

async function loadWorkstreamChanges(detail: ProjectDetail, selectionVersion: number) {
  const baseline = changeVisit?.workstreamId === detail.project.id ? changeVisit.previousViewedAt : undefined
  const baselineMs = baseline ? Date.parse(baseline) : Number.NaN
  const candidates = detail.sessions
    .filter((session) => !baseline || (Number.isFinite(baselineMs) && Date.parse(session.updatedAt) > baselineMs))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  changeSessionCount = candidates.length
  changeSessionDigest = { hasMessages: false }
  changeSessionLoad = 'loading'
  renderWorkstreamChanges(detail)
  const results = await Promise.allSettled(candidates.slice(0, 4).map((session) => getSessionDetail(session.id)))
  if (selectionVersion !== projectSelectionVersion || currentDetail?.project.id !== detail.project.id) return
  const fulfilled = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
  changeSessionDigest = extractWorkstreamChangeDigest(fulfilled, baseline)
  changeSessionLoad = results.some((result) => result.status === 'rejected') ? 'error' : 'loaded'
  renderWorkstreamChanges(currentDetail)
}

const documentSections: Array<{ key: keyof WorkstreamDocumentSections; label: string }> = [
  { key: 'overview', label: 'Overview' },
  { key: 'currentStatus', label: 'Current status' },
  { key: 'findings', label: 'Findings' },
  { key: 'decisions', label: 'Decisions' },
  { key: 'openQuestions', label: 'Open questions' },
  { key: 'nextSteps', label: 'Next steps' },
]

function renderDocumentText(value: string, sourceSessionIds: string[]) {
  return esc(value).replace(/\[\[workstream:([\w-]+)\]\]/g, (_match, workstreamId: string) =>
    `<button class="document-source-link" type="button" data-workstream-id="${workstreamId}">Read linked investigation</button>`)
    .replace(/\[(\d+)\]/g, (match, number: string) => {
    const sessionId = sourceSessionIds[Number(number) - 1]
    return sessionId
      ? `<button class="document-source-link" type="button" data-session-id="${esc(sessionId)}" title="Open source session ${number}">${match}</button>`
      : match
    })
}

function renderAutoDocumentControls() {
  const enabled = autoDocumentSettings ? autoDocumentSettings.enabled : true
  const minMinutes = autoDocumentSettings?.minActiveMinutes ?? 60
  const minKb = Math.max(1, Math.round((autoDocumentSettings?.minOutputBytes ?? 18_000) / 1000))
  documentAutoDescription.textContent = `Local Codex drafts updates after ${minMinutes} min of active work and about ${minKb} KB of new output. Changes to documents you’ve edited wait for your review.`
  automaticWorkingDocumentInput.checked = enabled
  automaticWorkingDocumentInput.disabled = autoDocumentToggleBusy
}

async function loadAutoDocumentSettings() {
  try {
    autoDocumentSettings = await window.gogoagent.workstreams.getAutoDocumentSettings()
  } catch {
    // Keep default UI state if sidecar is restarting.
  }
  renderAutoDocumentControls()
}

async function setAutoDocumentEnabledSetting(enabled: boolean) {
  if (autoDocumentToggleBusy) return
  autoDocumentToggleBusy = true
  renderAutoDocumentControls()
  try {
    autoDocumentSettings = await window.gogoagent.workstreams.setAutoDocumentEnabled(enabled)
  } catch (error) {
    setAppNotice(`Could not change automatic document updates: ${(error as Error).message}`)
  } finally {
    autoDocumentToggleBusy = false
    renderAutoDocumentControls()
  }
}

function renderWorkstreamDocument() {
  const detail = currentDetail
  const document = currentWorkstreamDocument
  const archivePending = Boolean(detail && pendingArchives.has(detail.project.id))
  const busy = isDocumentBusy(detail?.project.id) || archivePending
  documentDraftButton.disabled = busy || !document || !detail
  documentEditButton.disabled = busy || !document || !detail
  documentSaveButton.disabled = busy
  documentCancelButton.disabled = busy
  documentDraftButton.classList.toggle('hidden', documentEditing)
  documentEditButton.classList.toggle('hidden', documentEditing)
  documentSaveButton.classList.toggle('hidden', !documentEditing)
  documentCancelButton.classList.toggle('hidden', !documentEditing)
  documentArticle.classList.toggle('hidden', documentEditing)
  documentSaved.textContent = ''
  documentForm.classList.toggle('hidden', !documentEditing)
  renderAutoDocumentControls()
  const pending = !documentEditing ? document?.pendingAutoDraft : undefined
  if (pending && detail) {
    const details: string[] = [`Prepared ${fmtRelative(pending.generatedAt)}`]
    if (pending.activeMinutes && pending.activeMinutes > 0) details.push(`~${pending.activeMinutes} min active work`)
    if (pending.outputBytes && pending.outputBytes > 0) details.push(`~${Math.max(1, Math.round(pending.outputBytes / 1024))} KB output`)
    documentPendingBanner.classList.remove('hidden')
    documentPendingBanner.innerHTML = `
      <div class="document-pending-banner-copy">
        <strong>Auto-draft highlights ready to review</strong>
        <p>${esc(details.join(' · '))}. Your manual edits stay untouched until you apply.</p>
      </div>
      <div class="button-row">
        <button type="button" data-pending-action="apply" ${busy ? 'disabled' : ''}>Apply update</button>
        <button type="button" class="secondary-button" data-pending-action="review" ${busy ? 'disabled' : ''}>Review &amp; edit</button>
        <button type="button" class="secondary-button" data-pending-action="dismiss" ${busy ? 'disabled' : ''}>Dismiss</button>
      </div>
    `
  } else {
    documentPendingBanner.classList.add('hidden')
    documentPendingBanner.innerHTML = ''
  }
  if (!detail || !document) {
    documentArticle.innerHTML = documentStatus.textContent ? '' : '<p class="meta loading-document">Loading working document…</p>'
    return
  }
  if (documentEditing) return
  const sections = documentSections.filter(({ key }) => document.sections[key].trim())
  documentDraftButton.textContent = sections.length ? 'Update from activity' : 'Draft from recent activity'
  if (!sections.length) {
    documentArticle.replaceChildren()
    return
  }
  const sourceSessions = document.sourceSessionIds
    .map((id) => detail.sessions.find((session) => session.id === id))
  const stale = Boolean(document.evidenceThrough && detail.project.lastUpdatedAt > document.evidenceThrough)
  const savedLabel = document.updatedBy === 'auto' ? 'Auto-updated' : 'Saved'
  documentSaved.textContent = `${savedLabel} ${document.updatedAt ? fmtRelative(document.updatedAt) : 'recently'}${stale ? ' · New activity since draft' : ''}`
  documentArticle.innerHTML = `
    ${sections.length >= 3 ? `<nav class="workstream-document-toc" aria-label="Article sections">
      ${sections.map(({ key, label }) => `<a href="#document-section-${key}">${esc(label)}</a>`).join('')}
      ${sourceSessions.length ? '<a href="#document-section-sources">Sources</a>' : ''}
    </nav>` : ''}
    <div class="workstream-document-content">
      ${sections.map(({ key, label }) => `
        <section id="document-section-${key}" class="workstream-document-section">
          <h2>${esc(label)}</h2>
          <p>${renderDocumentText(document.sections[key], document.sourceSessionIds)}</p>
          ${key === 'openQuestions' ? '<button type="button" class="document-queue-button" data-queue-open-question>Queue a follow-up</button>' : ''}
          ${key === 'findings' && !detail.project.archivedAt ? '<button type="button" class="document-queue-button" data-share-selection>Share a finding…</button>' : ''}
        </section>
      `).join('')}
      ${sourceSessions.length ? `<section id="document-section-sources" class="workstream-document-section">
        <h2>Sources</h2>
        <div class="workstream-document-sources">${sourceSessions.map((session, index) => session
            ? `<button type="button" data-session-id="${esc(session.id)}">[${index + 1}] ${esc(session.title || session.id)}</button>`
            : `<span class="meta">[${index + 1}] Source no longer in this workstream</span>`).join('')}</div>
      </section>` : ''}
    </div>
  `
}

function captureTextFieldSelection(field: HTMLTextAreaElement): TextFieldSelection {
  return {
    start: field.selectionStart ?? field.value.length,
    end: field.selectionEnd ?? field.value.length,
    scrollTop: field.scrollTop,
  }
}

function restoreTextFieldSelection(field: HTMLTextAreaElement, selection?: TextFieldSelection) {
  if (!selection) return
  const max = field.value.length
  const start = Math.max(0, Math.min(selection.start, max))
  const end = Math.max(start, Math.min(selection.end, max))
  try {
    field.setSelectionRange(start, end)
  } catch {
    // Ignore selection errors on hidden/disconnected textareas.
  }
  field.scrollTop = selection.scrollTop
}

function captureCurrentAskDraft(workstreamId: string | null = selectedProjectId) {
  if (!workstreamId) return
  const hostKey = currentDraftHostKey()
  const text = overviewChatQuestion.value
  const drawerOpen = detailRoot.classList.contains('knowledge-open')
  const mode = overviewChatMode.value === 'rewrite' ? 'rewrite' : 'answer'
  const section = (overviewChatSection.value || 'overview') as keyof WorkstreamDocumentSections
  if (!text.length && !drawerOpen) {
    workstreamDrafts.clearAsk(hostKey, workstreamId)
    return
  }
  const generation = askDraftGenerationByWorkstream.get(workstreamId) ?? 0
  workstreamDrafts.setAsk(hostKey, workstreamId, {
    text,
    mode,
    section,
    drawerOpen,
    selection: captureTextFieldSelection(overviewChatQuestion),
    generation,
  })
}

function noteAskDraftEdited(workstreamId: string | null = selectedProjectId) {
  if (!workstreamId) return
  askDraftGenerationCounter += 1
  askDraftGenerationByWorkstream.set(workstreamId, askDraftGenerationCounter)
  captureCurrentAskDraft(workstreamId)
  renderOverviewChatLengthGuard()
}

function renderOverviewChatLengthGuard() {
  const workstreamId = currentDetail?.project.id ?? selectedProjectId
  const busy = Boolean(workstreamId && overviewChatBusyWorkstreams.has(workstreamId))
  const len = overviewChatQuestion.value.length
  const overBy = len - MAX_OVERVIEW_CHAT_CHARS
  overviewChatSend.disabled = busy || !currentDetail || overBy > 0
  if (overBy > 0) {
    overviewChatStatus.textContent = `Question is too long (${len} / ${MAX_OVERVIEW_CHAT_CHARS} characters). Remove ${overBy} character${overBy === 1 ? '' : 's'} to send.`
  } else if (/too long|characters remaining|Not enough space/i.test(overviewChatStatus.textContent ?? '')) {
    const remaining = MAX_OVERVIEW_CHAT_CHARS - len
    overviewChatStatus.textContent = remaining <= 400
      ? `${remaining} characters remaining (${len} / ${MAX_OVERVIEW_CHAT_CHARS}).`
      : ''
  }
}

function buildDocumentDraftSnapshot(workstreamId: string): DocumentDraftSnapshot | undefined {
  if (!documentEditing || !pendingWorkstreamDocument) return undefined
  const sections = { ...pendingWorkstreamDocument.sections }
  const selections: Partial<Record<keyof WorkstreamDocumentSections, TextFieldSelection>> = {}
  for (const { key } of documentSections) {
    const field = documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${key}`)
    if (!field) continue
    sections[key] = field.value
    selections[key] = captureTextFieldSelection(field)
  }
  return {
    document: { ...pendingWorkstreamDocument, sections },
    baseRevision: documentDraftBaseRevision ?? pendingWorkstreamDocument.revision,
    baseSections: documentDraftBaseSections
      ? { ...documentDraftBaseSections }
      : { ...(currentWorkstreamDocument?.sections ?? pendingWorkstreamDocument.sections) },
    draftVersion: documentDraftVersionByWorkstream.get(workstreamId) ?? 0,
    review: documentDraftReview ? { ...documentDraftReview } : undefined,
    sections,
    activeField: documentDraftActiveField,
    selections,
    pageScrollTop: viewScroller().scrollTop,
    conflictRevision: documentDraftConflictRevision,
    conflictSections: documentDraftConflictSections ? { ...documentDraftConflictSections } : undefined,
  }
}

function rebaseManualDraftOntoDocument(
  manual: DocumentDraftSnapshot,
  latest: WorkstreamDocument,
  acceptedReviewSection?: keyof WorkstreamDocumentSections,
): { rebased: DocumentDraftState; conflictedFields: Array<keyof WorkstreamDocumentSections> } {
  const nextSections: WorkstreamDocumentSections = { ...manual.sections }
  const nextBaseSections: WorkstreamDocumentSections = { ...latest.sections }
  const conflictSections: Partial<Record<keyof WorkstreamDocumentSections, string>> = {}
  const conflictedFields: Array<keyof WorkstreamDocumentSections> = []
  const base = manual.baseSections ?? manual.document.sections
  const existingConflicts = manual.conflictSections ?? {}
  for (const { key } of documentSections) {
    const baseVal = base[key]
    const localVal = manual.sections[key]
    const serverVal = latest.sections[key]
    const hadUnresolvedConflict = existingConflicts[key] !== undefined
    const localChanged = localVal !== baseVal
    const serverChanged = serverVal !== baseVal
    if (acceptedReviewSection === key) {
      nextSections[key] = serverVal
      nextBaseSections[key] = serverVal
    } else if (hadUnresolvedConflict) {
      if (localVal === serverVal) {
        nextSections[key] = localVal
        nextBaseSections[key] = serverVal
      } else {
        // Keep unresolved conflict comparisons visible across unrelated external updates
        // until the user explicitly resolves them or both versions agree.
        nextSections[key] = localVal
        nextBaseSections[key] = baseVal
        conflictSections[key] = serverVal
        conflictedFields.push(key)
      }
    } else if (!localChanged) {
      nextSections[key] = serverVal
      nextBaseSections[key] = serverVal
    } else if (!serverChanged || localVal === serverVal) {
      nextSections[key] = localVal
      nextBaseSections[key] = serverVal
    } else {
      nextSections[key] = localVal
      nextBaseSections[key] = baseVal
      conflictSections[key] = serverVal
      conflictedFields.push(key)
    }
  }
  const rebased: DocumentDraftState = {
    ...manual,
    document: { ...latest, sections: nextSections },
    sections: nextSections,
    baseRevision: latest.revision,
    baseSections: nextBaseSections,
    conflictRevision: conflictedFields.length ? latest.revision : undefined,
    conflictSections: conflictedFields.length ? conflictSections : undefined,
  }
  return { rebased, conflictedFields }
}

function applyManualDocumentRebase(
  workstreamId: string,
  latest: WorkstreamDocument,
  reason: 'external' | 'conflict-save',
): boolean {
  const snapshot = buildDocumentDraftSnapshot(workstreamId)
  if (!snapshot) return false
  const { rebased, conflictedFields } = rebaseManualDraftOntoDocument(snapshot, latest)
  documentDraftBaseRevision = rebased.baseRevision
  documentDraftBaseSections = { ...rebased.baseSections }
  documentDraftConflictRevision = latest.revision
  documentDraftConflictSections = rebased.conflictSections
  if (pendingWorkstreamDocument) {
    pendingWorkstreamDocument = rebased.document
  }
  // Update untouched textareas with the latest server text while preserving locally edited fields.
  for (const { key } of documentSections) {
    const field = documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${key}`)
    if (field && field.value !== rebased.sections[key]) {
      field.value = rebased.sections[key]
    }
  }
  renderManualConflictPanels(documentDraftConflictSections)
  if (conflictedFields.length) {
    documentStatus.textContent = reason === 'conflict-save'
      ? 'This document changed elsewhere while you were editing. Compare the latest saved sections with your draft and click Save article again to overwrite, or Cancel to discard.'
      : 'This document changed elsewhere while you were away. Compare the latest saved sections with your draft and click Save article again to overwrite, or Cancel to discard.'
  } else {
    documentStatus.textContent = reason === 'conflict-save'
      ? 'Loaded external updates to other sections while keeping your edits. Review and click Save article again to save, or Cancel to discard.'
      : 'This document changed elsewhere while you were away. Review your draft and click Save article again to overwrite, or Cancel to discard.'
  }
  captureCurrentDocumentDraft(workstreamId)
  return conflictedFields.length > 0
}

function renderManualConflictPanels(conflictSections?: Partial<Record<keyof WorkstreamDocumentSections, string>>) {
  for (const existing of documentForm.querySelectorAll('.document-conflict-compare')) {
    existing.remove()
  }
  if (!conflictSections) return
  for (const { key, label } of documentSections) {
    const serverVal = conflictSections[key]
    if (serverVal === undefined) continue
    const field = documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${key}`)
    const container = field?.closest('label')
    if (!container) continue
    const box = document.createElement('div')
    box.className = 'document-conflict-compare document-review-before'
    box.innerHTML = `<p class="label">Latest saved ${esc(label)}</p><p>${serverVal ? esc(serverVal) : 'This section is empty.'}</p>`
    container.before(box)
  }
}

function captureCurrentDocumentDraft(workstreamId: string | null = selectedProjectId) {
  if (!workstreamId || !documentEditing || !pendingWorkstreamDocument) return
  const snapshot = buildDocumentDraftSnapshot(workstreamId)
  if (!snapshot) return
  workstreamDrafts.setDocument(currentDraftHostKey(), workstreamId, {
    ...snapshot,
    suspendedManualDraft: documentDraftSuspendedManual,
  })
}

function noteDocumentDraftEdited(workstreamId: string | null = selectedProjectId) {
  if (!workstreamId || !documentEditing) return
  documentDraftVersionCounter += 1
  documentDraftVersionByWorkstream.set(workstreamId, documentDraftVersionCounter)
  captureCurrentDocumentDraft(workstreamId)
}

function preserveManualDraftBeforeReview(workstreamId: string): DocumentDraftSnapshot | undefined {
  if (selectedProjectId === workstreamId && documentEditing) {
    captureCurrentDocumentDraft(workstreamId)
  }
  const existing = workstreamDrafts.getDocument(currentDraftHostKey(), workstreamId)
  if (!existing) return undefined
  if (!existing.review) {
    const { suspendedManualDraft: _ignored, ...manualSnapshot } = existing
    return manualSnapshot
  }
  return existing.suspendedManualDraft
}

function updateReviewComparisonText(latestOriginal: string) {
  const beforePara = documentForm.querySelector<HTMLParagraphElement>('.document-review-before p:last-of-type')
  if (beforePara) {
    beforePara.textContent = latestOriginal ? latestOriginal : 'This section is empty.'
  }
}

function reconcileExternalDocumentUpdate(workstreamId: string, latest: WorkstreamDocument) {
  if (!documentEditing || selectedProjectId !== workstreamId) return
  // Never flag our own in-flight save as an external edit; saveWorkstreamDocument reconciles on settle.
  if (documentSavesInFlight.has(workstreamId)) return
  if (documentDraftReview) {
    const section = documentDraftReview.section
    const latestSectionText = latest.sections[section]
    if (latestSectionText !== documentDraftReview.original) {
      documentDraftReview = { ...documentDraftReview, original: latestSectionText }
      updateReviewComparisonText(latestSectionText)
      documentDraftConflictRevision = latest.revision
      documentStatus.textContent = 'This section changed elsewhere while you were reviewing. Compare the updated current text with your proposal, then click Save article again to overwrite or Cancel to discard.'
      captureCurrentDocumentDraft(workstreamId)
    } else if (documentDraftBaseRevision !== null && latest.revision !== documentDraftBaseRevision) {
      // Only untouched sections changed externally; keep latest server revision & sections cleanly.
      documentDraftBaseRevision = latest.revision
      documentDraftBaseSections = { ...latest.sections }
      documentDraftConflictRevision = undefined
      if (pendingWorkstreamDocument) {
        pendingWorkstreamDocument = {
          ...pendingWorkstreamDocument,
          revision: latest.revision,
          sections: {
            ...latest.sections,
            [section]: documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${section}`)?.value
              ?? pendingWorkstreamDocument.sections[section],
          },
        }
      }
      captureCurrentDocumentDraft(workstreamId)
    }
    return
  }
  if (documentDraftBaseRevision !== null && latest.revision !== documentDraftBaseRevision) {
    applyManualDocumentRebase(workstreamId, latest, 'external')
  } else if (documentDraftConflictSections && Object.keys(documentDraftConflictSections).length > 0) {
    renderManualConflictPanels(documentDraftConflictSections)
    if (!documentStatus.textContent) {
      documentStatus.textContent = 'This document changed elsewhere while you were away. Compare the latest saved sections with your draft and click Save article again to overwrite, or Cancel to discard.'
    }
  }
}

function captureCurrentPlaceSnapshot(workstreamId: string | null = selectedProjectId) {
  if (!workstreamId) return
  const active = document.activeElement
  const askDrawerOpen = detailRoot.classList.contains('knowledge-open')
  let focusTarget: 'ask' | 'document' | 'terminal' | 'reader' | 'view-tab' | 'none' = 'none'
  if (askDrawerOpen && (active === overviewChatQuestion || (active instanceof Node && overviewChatCard.contains(active)))) {
    focusTarget = 'ask'
  } else if (documentEditing && active instanceof Node && documentForm.contains(active)) {
    focusTarget = 'document'
  } else if (currentWorkstreamView === 'terminal') {
    focusTarget = 'terminal'
  } else if (currentWorkstreamView === 'reader') {
    focusTarget = 'reader'
  } else {
    focusTarget = 'view-tab'
  }
  workstreamDrafts.setPlace(currentDraftHostKey(), workstreamId, {
    view: currentWorkstreamView,
    focusTarget,
    documentField: documentDraftActiveField,
    terminalId: activeTerminalId,
    askDrawerOpen,
  })
}

function restoreWorkstreamPlaceFocus(projectId: string, options: { fallbackToView?: boolean } = {}) {
  if (selectedProjectId !== projectId) return
  const hostKey = currentDraftHostKey()
  const place = workstreamDrafts.getPlace(hostKey, projectId)
  const askDraft = workstreamDrafts.getAsk(hostKey, projectId)
  const docDraft = workstreamDrafts.getDocument(hostKey, projectId)

  if (currentWorkstreamView === 'overview') {
    if ((place?.focusTarget === 'ask' || askDraft?.drawerOpen) && askDraft) {
      setKnowledgeOpen(true, { focus: false, persist: false })
      overviewChatQuestion.focus({ preventScroll: true })
      restoreTextFieldSelection(overviewChatQuestion, askDraft.selection)
      return
    }
    if ((place?.focusTarget === 'document' || docDraft) && documentEditing) {
      const targetKey = place?.documentField ?? docDraft?.activeField ?? 'overview'
      const field = documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${targetKey}`)
        ?? documentForm.querySelector<HTMLTextAreaElement>('textarea')
      if (field) {
        field.focus({ preventScroll: true })
        restoreTextFieldSelection(field, docDraft?.selections[targetKey])
      }
      if (docDraft && Number.isFinite(docDraft.pageScrollTop)) {
        viewScroller().scrollTop = docDraft.pageScrollTop
      }
      return
    }
    if (options.fallbackToView) {
      workstreamViewTabs.querySelector<HTMLButtonElement>('[data-view="overview"]')?.focus({ preventScroll: true })
    }
    return
  }

  if (currentWorkstreamView === 'terminal') {
    const preferredTerminalId = place?.terminalId ?? lastViewedTerminalIdsByWorkstream.get(projectId) ?? activeTerminalId
    const preferredView = preferredTerminalId ? terminalViews.get(preferredTerminalId) : undefined
    if (preferredView && preferredView.record.workstreamId === projectId) {
      selectTerminal(preferredView.record.id)
      return
    }
    const remaining = currentWorkstreamTerminals()
    if (remaining.length) {
      const fallbackView = remaining.find((view) => view.record.id === activeTerminalId) ?? remaining[remaining.length - 1]
      selectTerminal(fallbackView.record.id)
      return
    }
    renderTerminalTabs()
    if (options.fallbackToView) {
      const resumeOrTab = !terminalResume.classList.contains('hidden')
        ? terminalResume
        : workstreamViewTabs.querySelector<HTMLButtonElement>('[data-view="terminal"]')
      resumeOrTab?.focus({ preventScroll: true })
    }
    return
  }

  if (currentWorkstreamView === 'reader') {
    if (options.fallbackToView) {
      ;(fileReaderForm.classList.contains('hidden') ? fileReaderContent : fileReaderPath).focus({ preventScroll: true })
    }
    return
  }

  if (options.fallbackToView) {
    workstreamViewTabs.querySelector<HTMLButtonElement>(`[data-view="${currentWorkstreamView}"]`)?.focus({ preventScroll: true })
  }
}

function renderOverviewChat() {
  const workstreamId = currentDetail?.project.id ?? selectedProjectId
  const turns = workstreamId ? overviewChatByWorkstream.get(workstreamId) ?? [] : []
  const busy = Boolean(workstreamId && overviewChatBusyWorkstreams.has(workstreamId))
  overviewChatHistory.innerHTML = turns
    .map((turn, index) => `<div class="overview-chat-turn ${turn.role}">
        <p class="overview-chat-role">${turn.role === 'user' ? 'You' : 'Knowledge desk'}</p>
        <p>${turn.role === 'assistant' && turn.response
          ? renderDocumentText(turn.text, turn.response.sourceSessionIds) : esc(turn.text)}</p>
        ${turn.response?.evidenceSessionsTotal !== undefined
          ? `<p class="overview-chat-evidence">Used excerpts from ${turn.response.evidenceSessionsUsed ?? 0} of ${turn.response.evidenceSessionsTotal} recorded sessions.</p>` : ''}
        ${turn.response?.replacement && turn.response.section
          ? `<button type="button" class="secondary-button" data-review-turn="${index}">Review article edit</button>` : ''}
        ${turn.role === 'assistant' && !turn.response?.replacement ? `<button type="button" class="secondary-button" data-queue-turn="${index}">Queue this question</button>` : ''}
        ${turn.role === 'assistant' && !currentDetail?.project.archivedAt ? `<button type="button" class="secondary-button" data-share-turn="${index}">Share a finding…</button>` : ''}
      </div>`).join('')
  overviewChatSend.disabled = busy || !currentDetail || overviewChatQuestion.value.length > MAX_OVERVIEW_CHAT_CHARS
  overviewChatSend.textContent = busy ? 'Thinking…' : overviewChatMode.value === 'rewrite' ? 'Propose edit' : 'Ask'
  const rewrite = overviewChatMode.value === 'rewrite'
  overviewChatQuestion.placeholder = rewrite ? 'What should change?' : 'What’s still unresolved?'
  overviewChatSection.classList.toggle('hidden', !rewrite)
  overviewChatSectionLabel.classList.toggle('hidden', !rewrite)
  overviewChatHistory.scrollTop = overviewChatHistory.scrollHeight
  renderOverviewChatLengthGuard()
}

function setKnowledgeOpen(open: boolean, options: { focus?: boolean; persist?: boolean } = {}) {
  const { focus = true, persist = true } = options
  if (open && readerNotesOpen) setReaderNotesOpen(false)
  detailRoot.classList.toggle('knowledge-open', open)
  overviewChatToggle.setAttribute('aria-expanded', open ? 'true' : 'false')
  if (open) {
    overviewChatHistory.scrollTop = overviewChatHistory.scrollHeight
    if (focus) {
      overviewChatQuestion.focus()
      const saved = selectedProjectId ? workstreamDrafts.getAsk(currentDraftHostKey(), selectedProjectId) : undefined
      if (saved && saved.text === overviewChatQuestion.value) {
        restoreTextFieldSelection(overviewChatQuestion, saved.selection)
      }
    }
  } else if (
    focus && (
      document.activeElement === overviewChatBackdrop
      || (document.activeElement instanceof Node && overviewChatCard.contains(document.activeElement))
    )
  ) {
    overviewChatToggle.focus()
  }
  if (persist) captureCurrentAskDraft()
}

function setWorkstreamListOpen(open: boolean) {
  const wasOpen = appShell.classList.contains('sidebar-open')
  if (open) rememberViewScroll()
  appShell.classList.toggle('sidebar-open', open)
  workstreamsToggle.setAttribute('aria-expanded', open ? 'true' : 'false')
  if (open) projectsSearch.focus()
  else {
    if (wasOpen) restoreViewScroll()
    workstreamsToggle.focus({ preventScroll: true })
  }
}

async function sendOverviewChat() {
  if (!currentDetail) return
  const workstreamId = currentDetail.project.id
  if (overviewChatBusyWorkstreams.has(workstreamId)) return
  const rawText = overviewChatQuestion.value
  const question = rawText.trim()
  if (!question) { overviewChatQuestion.focus(); return }
  if (rawText.length > MAX_OVERVIEW_CHAT_CHARS) {
    renderOverviewChatLengthGuard()
    overviewChatQuestion.focus()
    return
  }
  const sentGeneration = askDraftGenerationByWorkstream.get(workstreamId) ?? 0
  const hostKey = currentDraftHostKey()
  const mode = overviewChatMode.value === 'rewrite' ? 'rewrite' : 'answer'
  const section = mode === 'rewrite' ? overviewChatSection.value as keyof WorkstreamDocumentSections : undefined
  const turns = overviewChatByWorkstream.get(workstreamId) ?? []
  const history = turns.slice(-6).map(({ role, text }) => ({ role, text }))
  overviewChatBusyWorkstreams.add(workstreamId)
  overviewChatStatus.textContent = mode === 'rewrite' ? 'Preparing a proposed edit…' : 'Reading workstream evidence…'
  renderOverviewChat()
  try {
    const response = await window.gogoagent.workstreams.askOverview(workstreamId, { question, mode, section, history })
    turns.push({ role: 'user', text: question }, { role: 'assistant', text: response.answer, response })
    overviewChatByWorkstream.set(workstreamId, turns)
    const latestGeneration = askDraftGenerationByWorkstream.get(workstreamId) ?? 0
    const unchangedSinceSend = latestGeneration === sentGeneration
    if (currentDetail?.project.id === workstreamId) {
      if (unchangedSinceSend && overviewChatQuestion.value === rawText) {
        overviewChatQuestion.value = ''
        captureCurrentAskDraft(workstreamId)
      }
      overviewChatStatus.textContent = response.replacement ? 'Edit ready for review.' : ''
    } else if (unchangedSinceSend) {
      const saved = workstreamDrafts.getAsk(hostKey, workstreamId)
      if (saved && saved.text === rawText) {
        if (saved.drawerOpen) {
          workstreamDrafts.setAsk(hostKey, workstreamId, {
            ...saved,
            text: '',
            selection: { start: 0, end: 0, scrollTop: 0 },
          })
        } else {
          workstreamDrafts.clearAsk(hostKey, workstreamId)
        }
      }
    }
  } catch (error) {
    if (currentDetail?.project.id === workstreamId) overviewChatStatus.textContent = `Could not answer: ${(error as Error).message}`
  } finally {
    overviewChatBusyWorkstreams.delete(workstreamId)
    renderOverviewChat()
  }
}

function reviewOverviewEdit(index: number) {
  if (!currentDetail || !currentWorkstreamDocument || isWorkstreamArchivePending(currentDetail.project.id)) return
  const workstreamId = currentDetail.project.id
  const response = overviewChatByWorkstream.get(workstreamId)?.[index]?.response
  if (!response?.section || !response.replacement) return
  const sourceKey = `ask:${workstreamId}:${index}:${response.section}`
  if (documentEditing && documentDraftReview?.sourceKey === sourceKey) {
    setKnowledgeOpen(false)
    const field = documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${response.section}`)
    field?.focus()
    documentForm.scrollIntoView({ block: 'start', behavior: 'smooth' })
    return
  }
  if (documentEditing && documentDraftReview && documentDraftReview.sourceKey !== sourceKey) {
    const activeField = documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${documentDraftReview.section}`)
    const currentProposalText = activeField?.value ?? pendingWorkstreamDocument?.sections[documentDraftReview.section] ?? ''
    if (
      documentDraftReview.initialProposal !== undefined
      && currentProposalText !== documentDraftReview.initialProposal
    ) {
      overviewChatStatus.textContent = 'You have unsaved edits in an open proposal review. Save or cancel it before opening another suggestion.'
      return
    }
  }
  const suspendedManualDraft = preserveManualDraftBeforeReview(workstreamId)
  showDocumentEditor({
    ...currentWorkstreamDocument,
    sections: { ...currentWorkstreamDocument.sections, [response.section]: response.replacement },
    sourceSessionIds: response.sourceSessionIds,
    evidenceThrough: response.evidenceThrough,
  }, {
    section: response.section,
    original: currentWorkstreamDocument.sections[response.section],
    sourceKey,
    initialProposal: response.replacement,
  }, { suspendedManualDraft })
  setKnowledgeOpen(false)
  documentStatus.textContent = 'Review the proposed change before saving.'
  documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${response.section}`)?.focus()
  documentForm.scrollIntoView({ block: 'start', behavior: 'smooth' })
}

function renderInvestigations() {
  investigationParent.classList.toggle('hidden', !investigationParentLink)
  investigationParent.innerHTML = investigationParentLink
    ? `Part of <button type="button" data-parent-id="${esc(investigationParentLink.parentWorkstreamId)}">${esc(investigationParentName || 'parent workstream')}</button>. Original question: ${esc(investigationParentLink.question)}
       <div class="button-row"><button type="button" class="secondary-button" data-propose-parent>Propose parent article update</button></div>
       <p class="meta" role="status"></p>` : ''
  investigationCount.textContent = investigations.length ? `(${investigations.length})` : ''
  investigationList.innerHTML = investigations.map((item) => `<div class="investigation-row" data-investigation-id="${esc(item.id)}">
        <div>${item.question.replace(/[.?!]+$/, '') === item.title
          ? `<h4>${esc(item.question)}</h4>`
          : `<h4>${esc(item.title)}</h4><p>${esc(item.question)}</p>`}</div>
        <div class="button-row">${item.childWorkstreamId
          ? `<button type="button" class="secondary-button" data-open-child="${esc(item.childWorkstreamId)}">Open workstream</button>`
          : `<select aria-label="Agent for ${esc(item.title)}"><option value="claude">Claude</option><option value="codex">Codex</option><option value="agy">AGY</option></select>
             <button type="button" class="secondary-button" data-start-id="${esc(item.id)}" ${investigationBusy || availableAgents?.size === 0 ? 'disabled' : ''}>Start</button>
             <button type="button" class="secondary-button" data-remove-id="${esc(item.id)}" ${investigationBusy ? 'disabled' : ''}>Remove</button>`}
        </div>
      </div>`).join('')
  for (const select of investigationList.querySelectorAll('select')) updateAgentSelect(select)
  investigationAdd.disabled = investigationBusy || !currentDetail
}

function prefillInvestigation(question: string) {
  const cleaned = question.replace(/\[\d+\]/g, '').trim().slice(0, 2000)
  if (!cleaned) return
  investigationTitle.value = cleaned.split(/[\n.?!]/)[0].trim().slice(0, 80) || 'Follow-up investigation'
  investigationQuestion.value = cleaned
  setKnowledgeOpen(false)
  investigationPanel.open = true
  investigationTitle.focus({ preventScroll: true })
  investigationTitle.closest('.investigation-compose')?.scrollIntoView({ block: 'nearest' })
}

async function loadInvestigations(workstreamId: string, selectionVersion: number) {
  try {
    const links = await window.gogoagent.workstreams.listInvestigations(workstreamId)
    if (selectionVersion !== projectSelectionVersion || currentDetail?.project.id !== workstreamId) return
    investigations = links.items
    investigationParentLink = links.parent
    investigationParentName = links.parentName ?? ''
    renderInvestigations()
  } catch (error) {
    if (selectionVersion === projectSelectionVersion && currentDetail?.project.id === workstreamId) {
      investigationCount.textContent = 'Unavailable'
      investigationStatus.textContent = `Could not load investigations: ${(error as Error).message}`
    }
  }
}

async function addInvestigation() {
  if (!currentDetail || investigationBusy) return
  const title = investigationTitle.value.trim()
  const question = investigationQuestion.value.trim()
  if (!title || !question) { investigationStatus.textContent = 'Add a title and a question.'; return }
  const workstreamId = currentDetail.project.id
  investigationBusy = true
  investigationStatus.textContent = 'Adding investigation…'
  renderInvestigations()
  try {
    const { item } = await window.gogoagent.workstreams.addInvestigation(workstreamId, { title, question })
    if (currentDetail?.project.id === workstreamId) {
      investigations.push(item)
      investigationTitle.value = ''
      investigationQuestion.value = ''
      investigationStatus.textContent = 'Added to this workstream.'
    }
  } catch (error) {
    if (currentDetail?.project.id === workstreamId) investigationStatus.textContent = `Could not add investigation: ${(error as Error).message}`
  } finally { investigationBusy = false; if (currentDetail?.project.id === workstreamId) renderInvestigations() }
}

async function startInvestigation(id: string, kind: AgentTerminalKind) {
  if (!currentDetail || investigationBusy || !canLaunch(kind)) return
  const workstreamId = currentDetail.project.id
  investigationBusy = true
  investigationStatus.textContent = 'Starting linked workstream…'
  renderInvestigations()
  try {
    const { item, terminal } = await window.gogoagent.workstreams.startInvestigation(workstreamId, id, kind)
    if (currentDetail?.project.id === workstreamId) investigations = investigations.map((entry) => entry.id === id ? item : entry)
    const view = ensureTerminalView(terminal)
    await loadAllProjects()
    if (selectedProjectId === workstreamId && !appShell.classList.contains('sidebar-open')
      && item.childWorkstreamId && projects.some((project) => project.id === item.childWorkstreamId)) {
      await selectProject(item.childWorkstreamId)
      selectTerminal(terminal.id)
    } else if (selectedProjectId === workstreamId && !appShell.classList.contains('sidebar-open')) {
      showDraftWorkstream(view)
      selectTerminal(terminal.id)
    }
    if (!terminal.contextStatus) {
      setAppNotice('This sidecar cannot prefill the question. Copy it from the linked investigation when the agent is ready.', { tone: 'info' })
    }
  } catch (error) {
    if (currentDetail?.project.id === workstreamId) investigationStatus.textContent = `Could not start investigation: ${(error as Error).message}`
  } finally { investigationBusy = false; if (currentDetail?.project.id === workstreamId) renderInvestigations() }
}

let crossCheckBusy = false
let hudOpen = localStorage.getItem(HUD_OPEN_STORAGE_KEY) !== 'false'
let hudAutoCheckRisky = localStorage.getItem(HUD_AUTO_RISKY_STORAGE_KEY) === 'true'
let hudRefreshTimer: { id: number; workstreamId: string; dueAt: number } | null = null
let hudRetry: { workstreamId: string; delay: number } | null = null
let hudBusyClearTimer: number | null = null
let hudRefreshInFlight = false

function setHudTransientBusyMessage(message: string | null, clearAfterMs?: number) {
  if (hudBusyClearTimer !== null) {
    window.clearTimeout(hudBusyClearTimer)
    hudBusyClearTimer = null
  }
  hudController?.setBusyMessage(message)
  if (message !== null && clearAfterMs !== undefined) {
    hudBusyClearTimer = window.setTimeout(() => {
      hudBusyClearTimer = null
      hudController?.setBusyMessage(null)
    }, clearAfterMs)
  }
}
let hudLastRefreshAtMs = 0
const hudStateByWorkstream = new Map<string, WorkstreamSupervisorHudState>()
const crossCheckPreviewByWorkstream = new Map<string, CrossCheckDossierPreview>()
const autoCheckedFingerprints = new Set<string>()

function readStoredHudWidth(): { preset: HudWidthPreset | null; cssValue: string } {
  const raw = localStorage.getItem(HUD_WIDTH_STORAGE_KEY) ?? 'compact'
  if (raw === 'split') return { preset: 'split', cssValue: 'calc(50% - 5px)' }
  if (raw === 'wide') return { preset: 'wide', cssValue: 'calc(68% - 5px)' }
  if (raw.endsWith('px')) {
    const px = Number.parseInt(raw, 10)
    if (Number.isFinite(px) && px >= 300 && px <= 2400) {
      return { preset: null, cssValue: `${px}px` }
    }
  }
  return { preset: 'compact', cssValue: '372px' }
}

function applyHudWidthPreset(preset: HudWidthPreset, persist = true) {
  const cssValue = preset === 'split'
    ? 'calc(50% - 5px)'
    : preset === 'wide'
      ? 'calc(68% - 5px)'
      : '372px'
  terminalWorkspaceRow.style.setProperty('--hud-pane-width', cssValue)
  if (persist) {
    try { localStorage.setItem(HUD_WIDTH_STORAGE_KEY, preset) } catch { /* ignore */ }
  }
  hudController?.setWidthPreset(preset)
  scheduleTerminalFit()
}

function applyHudPixelWidth(px: number) {
  terminalWorkspaceRow.style.setProperty('--hud-pane-width', `${Math.max(300, Math.round(px))}px`)
  hudController?.setWidthPreset(null)
  scheduleTerminalFit()
}

function saveHudPixelWidth() {
  // The CSS limits depend on the space left for the terminal.
  const width = Math.round(terminalHudPane.getBoundingClientRect().width)
  if (width >= 300) {
    terminalWorkspaceRow.style.setProperty('--hud-pane-width', `${width}px`)
    try { localStorage.setItem(HUD_WIDTH_STORAGE_KEY, `${width}px`) } catch { /* ignore */ }
  }
}

function setHudOpen(open: boolean, persist = true) {
  hudOpen = open
  if (persist) {
    try { localStorage.setItem(HUD_OPEN_STORAGE_KEY, open ? 'true' : 'false') } catch { /* ignore */ }
  }
  const wasVisible = !terminalHudPane.classList.contains('hidden')
  const visible = open && Boolean(selectedProjectId) && !detailRoot.classList.contains('terminal-only')
  terminalHudPane.classList.toggle('hidden', !visible)
  terminalHudResizer.classList.toggle('hidden', !visible)
  terminalHudToggle.setAttribute('aria-expanded', visible ? 'true' : 'false')
  updateHudToggleBadge(visible && selectedProjectId ? hudStateByWorkstream.get(selectedProjectId) ?? null : null)
  if (wasVisible !== visible) {
    scheduleTerminalFit()
    if (visible && selectedProjectId) {
      void refreshSupervisorHud(selectedProjectId)
    } else if (!visible) {
      cancelHudRefresh()
      hudRetry = null
    }
  }
}

function isCrossCheckTitle(title: string | undefined): boolean {
  if (!title) return false
  const lower = title.toLowerCase()
  return lower.includes('cross-check')
    || lower.includes('verify (read-only)')
    || lower.includes('cold-eye codebase')
    || lower.startsWith('perform a strict, read-only cold-eye')
}

function shortAgentName(kind: AgentHarnessKind): string {
  if (kind === 'claude') return 'Claude'
  if (kind === 'codex') return 'Codex'
  return 'AGY'
}

function activeRunningBuilderView(): TerminalView | undefined {
  return currentWorkstreamTerminals()
    .filter((v) => v.record.status === 'running' && v.record.kind !== 'shell' && !isCrossCheckTitle(v.record.title))
    .sort((a, b) => (b.record.lastActivityAt ?? b.record.startedAt).localeCompare(a.record.lastActivityAt ?? a.record.startedAt))[0]
}

function activeRunningVerifyView(): TerminalView | undefined {
  return currentWorkstreamTerminals()
    .filter((v) => v.record.status === 'running' && v.record.kind !== 'shell' && isCrossCheckTitle(v.record.title))
    .sort((a, b) => (b.record.lastActivityAt ?? b.record.startedAt).localeCompare(a.record.lastActivityAt ?? a.record.startedAt))[0]
}

function updateHudToggleBadge(hud: WorkstreamSupervisorHudState | null) {
  const open = !terminalHudPane.classList.contains('hidden')
  const approval = hud?.whatsGoingOn.activeApproval
  const highRisk = approval?.riskLevel === 'high'
  const waiting = !open && selectedProjectId && currentWorkstreamTerminals().some(terminalNeedsInput)
  terminalTabs.classList.toggle('hud-has-approval', open && Boolean(approval) && !highRisk)
  terminalHudToggle.dataset.tone = highRisk ? 'alert' : waiting ? 'warn' : ''
  const action = open ? 'Hide progress and approvals' : 'Show progress and approvals'
  const status = highRisk ? 'High-risk approval pending' : waiting ? 'Approval needed' : ''
  terminalHudToggle.title = status ? `${action} · ${status}` : action
  terminalHudToggle.setAttribute('aria-label', terminalHudToggle.title)
}

function renderTerminalHudToggle() {
  setHudOpen(hudOpen, false)
}

function describeCrossCheckError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if ((message.includes('/cross-check/') || message.includes('/hud')) && message.includes('404')) {
    return 'The running sidecar does not support progress and approvals. Restart gogoagent to load the new routes.'
  }
  return message
}

async function prepareAndReadCrossCheckDossier(kind?: AgentHarnessKind) {
  const project = currentDetail?.project
  if (!project || crossCheckBusy) return
  const workstreamId = project.id
  crossCheckBusy = true
  hudController?.setBusyMessage('Scanning repository anatomy & recent agent claims…')
  try {
    const { preview } = await window.gogoagent.workstreams.prepareCrossCheckDossier(workstreamId, kind)
    crossCheckPreviewByWorkstream.set(workstreamId, preview)
    if (selectedProjectId === workstreamId) {
      void loadWorkstreamReadableFiles(workstreamId)
      await openFileReader(preview.dossierPath, workstreamId)
    }
  } catch (error) {
    if (selectedProjectId === workstreamId) {
      setAppNotice(`Could not prepare dossier: ${describeCrossCheckError(error)}`)
    }
  } finally {
    crossCheckBusy = false
    hudController?.setBusyMessage(null)
  }
}

async function runHeadlessHudDeepCheck(
  workstreamId: string,
  options: { kind?: AgentHarnessKind; trigger?: 'manual' | 'auto_risky_turn'; fingerprint?: string } = {},
) {
  try {
    await window.gogoagent.workstreams.runHudDeepCheck(workstreamId, options)
    if (selectedProjectId === workstreamId) {
      await refreshSupervisorHud(workstreamId)
    }
  } catch (error) {
    if (selectedProjectId === workstreamId && options.trigger !== 'auto_risky_turn') {
      setAppNotice(`Could not start background deep check: ${describeCrossCheckError(error)}`)
    }
  }
}

async function refreshSupervisorHud(workstreamId: string) {
  if (!workstreamId || selectedProjectId !== workstreamId || document.hidden) return
  if (!hudOpen) {
    if (selectedProjectId === workstreamId) updateHudToggleBadge(null)
    return
  }
  if (hudRefreshInFlight) {
    scheduleHudRefresh(workstreamId, 800)
    return
  }
  cancelHudRefresh()
  hudRefreshInFlight = true
  hudLastRefreshAtMs = Date.now()
  try {
    const hud = await window.gogoagent.workstreams.getHud(workstreamId)
    hudStateByWorkstream.set(workstreamId, hud)
    if (selectedProjectId !== workstreamId || !hudOpen || document.hidden) return
    hudRetry = null

    hudController?.updateState(hud)
    updateHudToggleBadge(hud)

    // Opt-in Tier-2 auto-check on risky settled turns.
    if (
      hudAutoCheckRisky
      && hud.regressionWatch.riskyTurnReadyForAutoCheck
      && hud.regressionWatch.riskyTurnFingerprint
      && !autoCheckedFingerprints.has(`${workstreamId}:${hud.regressionWatch.riskyTurnFingerprint}`)
    ) {
      autoCheckedFingerprints.add(`${workstreamId}:${hud.regressionWatch.riskyTurnFingerprint}`)
      void runHeadlessHudDeepCheck(workstreamId, {
        kind: hud.recommendedVerifier,
        trigger: 'auto_risky_turn',
        fingerprint: hud.regressionWatch.riskyTurnFingerprint,
      })
    }

    const anyRunningTerminal = currentWorkstreamTerminals().some((v) => v.record.status === 'running')
    const fastUpdating = hud.narrative?.updating === true || hud.whatsGoingOn.activeApproval?.translating === true
    if (
      !document.hidden
      && (anyRunningTerminal || fastUpdating || hud.regressionWatch.deepCheck.status === 'running')
    ) {
      scheduleHudRefresh(workstreamId, fastUpdating ? 1600 : 2600)
    }
  } catch {
    // A transient disconnect can otherwise strand a quiet, waiting terminal.
    if (selectedProjectId === workstreamId && hudOpen && !document.hidden) {
      const delay = hudRetry?.workstreamId === workstreamId ? Math.min(30_000, hudRetry.delay * 2) : 2000
      hudRetry = { workstreamId, delay }
      cancelHudRefresh()
      scheduleHudRefresh(workstreamId, delay)
    }
  } finally {
    hudRefreshInFlight = false
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    cancelHudRefresh()
  } else if (selectedProjectId) {
    hudRetry = null
    scheduleHudRefresh(selectedProjectId, 250)
  }
})

function cancelHudRefresh() {
  if (hudRefreshTimer !== null) window.clearTimeout(hudRefreshTimer.id)
  hudRefreshTimer = null
}

function scheduleHudRefresh(workstreamId: string, delayMs = 1000) {
  if (!workstreamId || selectedProjectId !== workstreamId || document.hidden) return
  if (!hudOpen) {
    updateHudToggleBadge(null)
    return
  }
  const now = Date.now()
  const elapsed = now - hudLastRefreshAtMs
  const effectiveDelay = hudRetry?.workstreamId === workstreamId
    ? hudRetry.delay
    : Math.max(120, delayMs - Math.max(0, elapsed - 300))
  const dueAt = now + effectiveDelay
  // Output can arrive faster than the debounce interval. A new event may
  // bring the next poll forward (especially approvals), never postpone it.
  if (hudRefreshTimer?.workstreamId === workstreamId && hudRefreshTimer.dueAt <= dueAt) return
  cancelHudRefresh()
  const id = window.setTimeout(() => {
    hudRefreshTimer = null
    if (selectedProjectId !== workstreamId || document.hidden || !hudOpen) return
    void refreshSupervisorHud(workstreamId)
  }, effectiveDelay)
  hudRefreshTimer = { id, workstreamId, dueAt }
}

async function sendHudPromptToBuilder(prompt: string, preferredBuilder?: AgentHarnessKind) {
  const builderView = (preferredBuilder ? runningWorkstreamAgentTerminal(preferredBuilder) : undefined)
    ?? activeRunningBuilderView()
  if (builderView) {
    selectTerminal(builderView.record.id)
    const payload = builderView.record.bracketedPasteMode === false
      ? prompt
        .replace(/[\r\n]+/g, ' ')
        .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
        .trim()
      : terminalPastePayload(prompt)
    if (!payload) return
    await window.gogoagent.terminals.write(builderView.record.id, payload)
    focusTerminalWithoutPageScroll(builderView)
    const builderName = shortAgentName(builderView.record.kind as AgentHarnessKind)
    terminalStatus.textContent = `Injected fix prompt into ${builderName} — review and press Enter.`
    setHudTransientBusyMessage(`Injected fix prompt into ${builderName} — review and press Enter in terminal.`, 2600)
    return
  }

  await copyText(prompt)
  terminalStatus.textContent = `Copied fix prompt to clipboard (start or resume your builder tab and paste).`
  setHudTransientBusyMessage('Copied prompt to clipboard — start or resume a builder terminal tab to paste.', 3200)
}

async function respondHudApproval(input: {
  terminalId: string
  promptId: string
  value: string
  isChoice: boolean
}) {
  if (!selectedProjectId) throw new Error('This workstream is no longer open.')
  const activeHud = hudStateByWorkstream.get(selectedProjectId)
  const expectedApproval = activeHud?.whatsGoingOn.activeApproval
  const targetView = terminalViews.get(input.terminalId)
  if (
    !targetView
    || targetView.record.workstreamId !== selectedProjectId
    || targetView.record.status !== 'running'
    || targetView.record.kind === 'shell'
    || expectedApproval?.terminalId !== input.terminalId
    || expectedApproval.promptId !== input.promptId
  ) {
    scheduleHudRefresh(selectedProjectId, 150)
    throw new Error('The approval prompt changed. Review the current prompt before replying.')
  }
  try {
    setHudTransientBusyMessage('Sending response to terminal…')
    await window.gogoagent.terminals.respondDecision(input.terminalId, {
      text: input.value,
      choice: input.isChoice,
      decisionId: input.promptId,
      submit: true,
    })
    targetView.record.needsInput = false
    renderTerminalTabs({ fit: false })
    if (selectedProjectId) {
      scheduleHudRefresh(selectedProjectId, 320)
    }
  } catch (error) {
    if (selectedProjectId === targetView.record.workstreamId) scheduleHudRefresh(selectedProjectId, 150)
    throw error
  } finally {
    setHudTransientBusyMessage(null)
  }
}

async function startWorkstreamCrossCheck(kind: AgentHarnessKind) {
  if (!currentDetail || crossCheckBusy || investigationBusy) return
  const runningVerify = activeRunningVerifyView()
  if (runningVerify && runningVerify.record.kind === kind) {
    selectTerminal(runningVerify.record.id)
    return
  }
  const workstreamId = currentDetail.project.id
  crossCheckBusy = true
  terminalStatus.textContent = `Preparing dossier and starting interactive read-only ${shortAgentName(kind)} tab…`
  hudController?.setBusyMessage(`Launching interactive read-only ${shortAgentName(kind)} terminal…`)
  try {
    const size = preferredTerminalSize()
    const { preview, terminal } = await window.gogoagent.workstreams.startCrossCheck(workstreamId, kind, {
      cols: Math.max(60, size.cols),
      rows: size.rows,
    })
    crossCheckPreviewByWorkstream.set(workstreamId, preview)
    ensureTerminalView(terminal)
    selectTerminal(terminal.id)
    void loadWorkstreamReadableFiles(workstreamId)
    terminalStatus.textContent = `${shortAgentName(kind)} running in enforced read-only/plan mode.`
  } catch (error) {
    if (currentDetail?.project.id === workstreamId) {
      setAppNotice(`Could not start interactive verification: ${describeCrossCheckError(error)}`)
    }
  } finally {
    crossCheckBusy = false
    hudController?.setBusyMessage(null)
    if (currentDetail?.project.id === workstreamId) renderTerminalHudToggle()
  }
}

function setupSupervisorHud() {
  const storedWidth = readStoredHudWidth()
  terminalWorkspaceRow.style.setProperty('--hud-pane-width', storedWidth.cssValue)

  hudController = createSupervisorHudController(terminalHudFrame, currentResolvedTheme(), {
    onSelectPreset: (preset) => applyHudWidthPreset(preset, true),
    onCloseHud: () => setHudOpen(false, true),
    onOpenFileInReader: (relOrAbsPath) => {
      if (!selectedProjectId) return
      const cleanLoc = relOrAbsPath
        .replace(/^[`"']+|[`"']+$/g, '')
        .replace(/#L\d+(?:-L?\d+)?$/i, '')
        .replace(/:\d+(?:-\d+)?(?::\d+)?$/, '')
        .trim()
      if (cleanLoc) void openFileReader(cleanLoc, selectedProjectId, activeTerminalId)
    },
    onSendPromptToBuilder: (prompt, preferredBuilder) => sendHudPromptToBuilder(prompt, preferredBuilder),
    onRespondApproval: (input) => respondHudApproval(input),
    onRunDeepCheck: async (kind) => {
      if (!selectedProjectId) return
      await runHeadlessHudDeepCheck(selectedProjectId, { kind, trigger: 'manual' })
    },
    onStartInteractiveVerify: (kind) => startWorkstreamCrossCheck(kind),
    onOpenDossier: (kind) => prepareAndReadCrossCheckDossier(kind),
    onToggleAutoCheckRisky: (enabled) => {
      hudAutoCheckRisky = enabled
      try { localStorage.setItem(HUD_AUTO_RISKY_STORAGE_KEY, enabled ? 'true' : 'false') } catch { /* ignore */ }
      hudController?.setAutoCheckRisky(enabled)
    },
    onShortcut: (shortcut) => {
      if (shortcut === 'workstreams') openSwitcher('workstreams')
      else if (shortcut === 'views') openSwitcher('current')
      else if (shortcut === 'notes') setReaderNotesOpen(readerNotesPanel.classList.contains('hidden'), true)
      else if (shortcut === 'previous-workstream') void switchToPreviousWorkstream()
      else if (shortcut === 'next-waiting') void jumpToNextWaitingTerminal()
      else if (shortcut === 'help') openKeyboardHelp()
      else if (shortcut === 'focus-terminal') {
        const view = activeTerminalId ? terminalViews.get(activeTerminalId) : undefined
        if (view) focusTerminalWithoutPageScroll(view)
      }
    },
  })
  hudController.setWidthPreset(storedWidth.preset)
  hudController.setAutoCheckRisky(hudAutoCheckRisky)
  setHudOpen(hudOpen, false)

  // Drag resizer with pointer capture + iframe drag shield for zero-stutter resizing beside xterm.
  let dragging = false
  terminalHudResizer.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    event.preventDefault()
    dragging = true
    try { terminalHudResizer.setPointerCapture(event.pointerId) } catch { /* ignore */ }
    terminalHudResizer.classList.add('dragging')
    terminalHudDragShield.classList.remove('hidden')
  })
  terminalHudResizer.addEventListener('pointermove', (event) => {
    if (!dragging) return
    const rowRect = terminalWorkspaceRow.getBoundingClientRect()
    applyHudPixelWidth(rowRect.right - event.clientX)
  })
  const stopDrag = (event: PointerEvent) => {
    if (!dragging) return
    dragging = false
    if (terminalHudResizer.hasPointerCapture(event.pointerId)) {
      try { terminalHudResizer.releasePointerCapture(event.pointerId) } catch { /* ignore */ }
    }
    terminalHudResizer.classList.remove('dragging')
    terminalHudDragShield.classList.add('hidden')
    saveHudPixelWidth()
    scheduleTerminalFit()
  }
  terminalHudResizer.addEventListener('pointerup', stopDrag)
  terminalHudResizer.addEventListener('pointercancel', stopDrag)
  terminalHudResizer.addEventListener('lostpointercapture', stopDrag)
  terminalHudResizer.addEventListener('dblclick', () => applyHudWidthPreset('compact', true))
  terminalHudResizer.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const cur = terminalHudPane.getBoundingClientRect().width || 372
    const delta = event.key === 'ArrowLeft' ? 28 : -28
    applyHudPixelWidth(cur + delta)
    saveHudPixelWidth()
  })
}

function reviewInvestigationStart(id: string, kind: AgentTerminalKind) {
  const item = investigations.find((entry) => entry.id === id && !entry.childWorkstreamId)
  if (!item || !currentDetail) return
  investigationStartPending = { id, kind }
  investigationStartTitle.textContent = item.title
  investigationStartSummary.textContent = 'This creates a linked workstream in the same working directory as the parent.'
  investigationStartQuestion.textContent = item.question
  investigationStartAgent.textContent = terminalLabel(kind)
  investigationStartDirectory.textContent = currentDetail.project.repoRoot
  investigationStartWarning.textContent = currentWorkstreamTerminals().some((view) => view.record.status === 'running')
    ? 'An agent is already running in this workstream. Both agents will share the same working directory.' : ''
  if (!investigationStartDialog.open) investigationStartDialog.showModal()
  investigationStartConfirm.focus()
}

async function removeInvestigation(id: string) {
  if (!currentDetail || investigationBusy) return
  const workstreamId = currentDetail.project.id
  investigationBusy = true
  renderInvestigations()
  try {
    await window.gogoagent.workstreams.removeInvestigation(workstreamId, id)
    if (currentDetail?.project.id === workstreamId) {
      investigations = investigations.filter((item) => item.id !== id)
      investigationStatus.textContent = 'Removed from queue.'
    }
  } catch (error) {
    if (currentDetail?.project.id === workstreamId) investigationStatus.textContent = `Could not remove investigation: ${(error as Error).message}`
  } finally { investigationBusy = false; if (currentDetail?.project.id === workstreamId) renderInvestigations() }
}

async function proposeParentArticleUpdate() {
  if (!currentDetail || !investigationParentLink) return
  const childId = currentDetail.project.id
  const parentId = investigationParentLink.parentWorkstreamId
  const title = investigationParentLink.title
  const status = investigationParent.querySelector<HTMLElement>('[role="status"]')!
  status.textContent = 'Preparing parent article proposal…'
  try {
    const [childDocument, parentDocument] = await Promise.all([
      window.gogoagent.workstreams.getDocument(childId),
      window.gogoagent.workstreams.getDocument(parentId),
    ])
    const finding = childDocument.sections.findings.trim() || childDocument.sections.currentStatus.trim()
    if (!finding) {
      status.textContent = 'Document the child investigation findings first, then propose an update.'
      return
    }
    const sourceText = finding.replace(/\[\d+\]/g, '').trim()
    const addition = `From linked investigation “${title}” [[workstream:${childId}]]:\n${sourceText}`
    await selectProject(parentId)
    if (selectedProjectId !== parentId) return
    const suspendedManualDraft = preserveManualDraftBeforeReview(parentId)
    currentWorkstreamDocument = parentDocument
    const previous = parentDocument.sections.findings.trim()
    showDocumentEditor({
      ...parentDocument,
      sections: { ...parentDocument.sections, findings: previous ? `${previous}\n\n${addition}` : addition },
    }, { section: 'findings', original: parentDocument.sections.findings }, { suspendedManualDraft })
    documentStatus.textContent = 'Review the linked investigation finding before saving it to the parent article.'
    setWorkstreamView('overview')
    documentForm.querySelector<HTMLTextAreaElement>('#document-section-input-findings')?.focus()
  } catch (error) {
    if (currentDetail?.project.id === childId) status.textContent = `Could not prepare update: ${(error as Error).message}`
  }
}

function showDocumentEditor(
  document: WorkstreamDocument,
  review?: DocumentDraftReviewMeta,
  options: { restoreDraft?: DocumentDraftState; suspendedManualDraft?: DocumentDraftSnapshot; focus?: boolean } = {},
) {
  if (isWorkstreamArchivePending()) return
  const { restoreDraft, suspendedManualDraft, focus = true } = options
  pendingWorkstreamDocument = document
  documentEditing = true
  documentDraftBaseRevision = restoreDraft ? restoreDraft.baseRevision : (currentWorkstreamDocument?.revision ?? document.revision)
  documentDraftBaseSections = restoreDraft
    ? { ...restoreDraft.baseSections }
    : { ...(currentWorkstreamDocument?.sections ?? document.sections) }
  documentDraftReview = restoreDraft ? (restoreDraft.review ? { ...restoreDraft.review } : undefined) : (review ? { ...review } : undefined)
  documentDraftConflictRevision = restoreDraft?.conflictRevision
  documentDraftConflictSections = restoreDraft?.conflictSections ? { ...restoreDraft.conflictSections } : undefined
  documentDraftSuspendedManual = restoreDraft ? restoreDraft.suspendedManualDraft : suspendedManualDraft
  if (selectedProjectId) {
    if (restoreDraft) {
      documentDraftVersionByWorkstream.set(selectedProjectId, restoreDraft.draftVersion)
    } else {
      documentDraftVersionCounter += 1
      documentDraftVersionByWorkstream.set(selectedProjectId, documentDraftVersionCounter)
    }
  }
  const effectiveReview = documentDraftReview
  const fields = effectiveReview ? documentSections.filter(({ key }) => key === effectiveReview.section) : documentSections
  documentDraftActiveField = restoreDraft?.activeField ?? fields[0].key
  documentForm.innerHTML = effectiveReview
    ? `<div class="document-review-grid">
        <div class="document-review-before"><p class="label">Current ${esc(fields[0].label)}</p><p>${effectiveReview.original ? esc(effectiveReview.original) : 'This section is empty.'}</p></div>
        <div class="document-review-after"><p class="label">Proposed ${esc(fields[0].label)}</p><label>Review and edit<textarea id="document-section-input-${effectiveReview.section}" maxlength="12000"></textarea></label></div>
      </div><p class="meta">Only this section changes when you save.</p>`
    : fields.map(({ key, label }) => `
      <label>${esc(label)}<textarea id="document-section-input-${key}" maxlength="12000"></textarea></label>
    `).join('')
  for (const { key } of fields) {
    const field = documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${key}`)
    if (!field) continue
    field.value = restoreDraft ? restoreDraft.sections[key] : document.sections[key]
    if (restoreDraft?.selections[key]) {
      restoreTextFieldSelection(field, restoreDraft.selections[key])
    }
  }
  if (!effectiveReview) {
    renderManualConflictPanels(documentDraftConflictSections)
  }
  renderWorkstreamDocument()
  if (focus) {
    const targetField = documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${documentDraftActiveField}`)
      ?? documentForm.querySelector<HTMLTextAreaElement>('textarea')
    targetField?.focus()
    if (targetField && restoreDraft?.selections[documentDraftActiveField]) {
      restoreTextFieldSelection(targetField, restoreDraft.selections[documentDraftActiveField])
    }
  }
  if (!restoreDraft) captureCurrentDocumentDraft()
}

async function loadWorkstreamDocument(workstreamId: string, selectionVersion: number, quiet = false) {
  try {
    const document = await window.gogoagent.workstreams.getDocument(workstreamId)
    if (selectionVersion !== projectSelectionVersion || selectedProjectId !== workstreamId) return
    setCachedValue(projectDocumentCache, workstreamId, document)
    const changed = JSON.stringify(document) !== JSON.stringify(currentWorkstreamDocument)
    currentWorkstreamDocument = document
    if (documentEditing) {
      reconcileExternalDocumentUpdate(workstreamId, document)
      return
    }
    if (!quiet && changed) documentStatus.textContent = ''
    // Detail and document load concurrently. renderDetail draws both if the document arrives first.
    if (!currentDetail) return
    if (changed) {
      renderWorkstreamDocument()
      renderWorkstreamChanges(currentDetail)
      if (currentWorkstreamView === 'overview') finishViewScroll(true)
    }
    if (
      changeVisit?.workstreamId === workstreamId
      && changeVisit.ready
      && !currentDetail.project.archivedAt
      && document.updatedAt
    ) {
      const targetDetail = currentDetail
      markWorkstreamViewedIfNeeded(workstreamId, activeTerminalId, {
        project: targetDetail.project,
        documentUpdatedAt: document.updatedAt,
        onMarked: (view) => {
          if (selectedProjectId !== workstreamId) return
          targetDetail.project.view = view
          targetDetail.project.newSinceLastView = false
          syncProjectFromDetail(targetDetail.project)
        },
      })
    }
  } catch (error) {
    if (selectionVersion !== projectSelectionVersion || selectedProjectId !== workstreamId) return
    if (documentEditing || quiet) return
    documentStatus.textContent = `Could not load working document: ${(error as Error).message}`
    if (!currentWorkstreamDocument) documentArticle.innerHTML = ''
  }
}

async function applyPendingAutoDraft() {
  if (!currentDetail || !currentWorkstreamDocument?.pendingAutoDraft || documentBusyWorkstreamId === currentDetail.project.id || isWorkstreamArchivePending(currentDetail.project.id)) return
  const workstreamId = currentDetail.project.id
  const selectionVersion = projectSelectionVersion
  const pending = currentWorkstreamDocument.pendingAutoDraft
  documentBusyWorkstreamId = workstreamId
  documentStatus.textContent = 'Applying auto-drafted highlights…'
  renderWorkstreamDocument()
  try {
    const saved = await window.gogoagent.workstreams.saveDocument(workstreamId, {
      ...currentWorkstreamDocument,
      sections: pending.sections,
      sourceSessionIds: pending.sourceSessionIds,
      evidenceThrough: pending.evidenceThrough ?? currentWorkstreamDocument.evidenceThrough,
    })
    if (selectionVersion !== projectSelectionVersion || currentDetail?.project.id !== workstreamId) return
    currentWorkstreamDocument = saved
    setCachedValue(projectDocumentCache, workstreamId, saved)
    documentStatus.textContent = 'Applied auto-drafted highlights.'
    if (currentDetail) {
      renderWorkstreamChanges(currentDetail)
      markWorkstreamViewedIfNeeded(workstreamId, activeTerminalId, {
        project: currentDetail.project,
        documentUpdatedAt: saved.updatedAt,
      })
    }
  } catch (error) {
    if (selectionVersion === projectSelectionVersion && currentDetail?.project.id === workstreamId) {
      documentStatus.textContent = `Could not apply update: ${(error as Error).message}`
    }
  } finally {
    if (documentBusyWorkstreamId === workstreamId) documentBusyWorkstreamId = null
    if (selectionVersion === projectSelectionVersion && currentDetail?.project.id === workstreamId) renderWorkstreamDocument()
  }
}

function reviewPendingAutoDraft() {
  if (!currentWorkstreamDocument?.pendingAutoDraft || isWorkstreamArchivePending()) return
  const pending = currentWorkstreamDocument.pendingAutoDraft
  documentStatus.textContent = 'Review the auto-drafted highlights before saving.'
  showDocumentEditor({
    ...currentWorkstreamDocument,
    sections: pending.sections,
    sourceSessionIds: pending.sourceSessionIds,
    evidenceThrough: pending.evidenceThrough ?? currentWorkstreamDocument.evidenceThrough,
  })
}

async function dismissPendingAutoDraftInUi() {
  if (!currentDetail || !currentWorkstreamDocument?.pendingAutoDraft || documentBusyWorkstreamId === currentDetail.project.id || isWorkstreamArchivePending(currentDetail.project.id)) return
  const workstreamId = currentDetail.project.id
  const selectionVersion = projectSelectionVersion
  documentBusyWorkstreamId = workstreamId
  documentStatus.textContent = 'Dismissing auto-draft…'
  renderWorkstreamDocument()
  try {
    const updated = await window.gogoagent.workstreams.dismissPendingDocumentDraft(workstreamId)
    if (selectionVersion !== projectSelectionVersion || currentDetail?.project.id !== workstreamId) return
    currentWorkstreamDocument = updated
    documentStatus.textContent = 'Auto-draft dismissed.'
  } catch (error) {
    if (selectionVersion === projectSelectionVersion && currentDetail?.project.id === workstreamId) {
      documentStatus.textContent = `Could not dismiss auto-draft: ${(error as Error).message}`
    }
  } finally {
    if (documentBusyWorkstreamId === workstreamId) documentBusyWorkstreamId = null
    if (selectionVersion === projectSelectionVersion && currentDetail?.project.id === workstreamId) renderWorkstreamDocument()
  }
}

async function draftWorkstreamDocument() {
  if (!currentDetail || !currentWorkstreamDocument || documentBusyWorkstreamId === currentDetail.project.id || isWorkstreamArchivePending(currentDetail.project.id)) return
  const workstreamId = currentDetail.project.id
  const selectionVersion = projectSelectionVersion
  documentBusyWorkstreamId = workstreamId
  documentStatus.textContent = 'Drafting article from recent workstream activity…'
  renderWorkstreamDocument()
  try {
    const draft = await window.gogoagent.workstreams.draftDocument(workstreamId)
    if (selectionVersion !== projectSelectionVersion || currentDetail?.project.id !== workstreamId) return
    documentStatus.textContent = 'Draft ready. Review every section before saving.'
    showDocumentEditor(draft)
  } catch (error) {
    if (selectionVersion === projectSelectionVersion && currentDetail?.project.id === workstreamId) {
      documentStatus.textContent = `Draft failed: ${(error as Error).message}`
    }
  } finally {
    if (documentBusyWorkstreamId === workstreamId) documentBusyWorkstreamId = null
    if (selectionVersion === projectSelectionVersion && currentDetail?.project.id === workstreamId) renderWorkstreamDocument()
  }
}

async function saveWorkstreamDocument() {
  if (!currentDetail || !currentWorkstreamDocument || !pendingWorkstreamDocument || isDocumentBusy(currentDetail.project.id)) return
  const pending = pendingWorkstreamDocument
  const workstreamId = currentDetail.project.id
  const hostKey = currentDraftHostKey()
  const review = documentDraftReview ? { ...documentDraftReview } : undefined
  const baseRevision = documentDraftBaseRevision ?? pending.revision

  if (review) {
    const latestSectionText = currentWorkstreamDocument.sections[review.section]
    if (latestSectionText !== review.original && documentDraftConflictRevision !== currentWorkstreamDocument.revision) {
      documentDraftReview = { ...review, original: latestSectionText }
      updateReviewComparisonText(latestSectionText)
      documentDraftConflictRevision = currentWorkstreamDocument.revision
      documentStatus.textContent = 'This section changed elsewhere while you were reviewing. Compare the updated current text with your proposal, then click Save article again to overwrite or Cancel to discard.'
      captureCurrentDocumentDraft(workstreamId)
      return
    }
  } else if (
    (currentWorkstreamDocument.revision !== baseRevision && documentDraftConflictRevision !== currentWorkstreamDocument.revision)
    || (documentDraftConflictSections && Object.keys(documentDraftConflictSections).length > 0 && documentDraftConflictRevision !== currentWorkstreamDocument.revision)
  ) {
    reconcileExternalDocumentUpdate(workstreamId, currentWorkstreamDocument)
    return
  }

  captureCurrentDocumentDraft(workstreamId)
  const submittedVersion = documentDraftVersionByWorkstream.get(workstreamId) ?? 0
  const sections: WorkstreamDocumentSections = review
    ? {
        ...currentWorkstreamDocument.sections,
        [review.section]:
          documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${review.section}`)?.value
          ?? pending.sections[review.section],
      }
    : Object.fromEntries(documentSections.map(({ key }) => [
        key,
        documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${key}`)?.value ?? pending.sections[key],
      ])) as unknown as WorkstreamDocumentSections

  // Single-section reviews always merge onto the latest server document; full edits submit confirmed revision or baseRevision.
  const submitRevision = review
    ? currentWorkstreamDocument.revision
    : (documentDraftConflictRevision === currentWorkstreamDocument.revision
        ? currentWorkstreamDocument.revision
        : baseRevision)

  documentSavesInFlight.set(workstreamId, { submittedVersion, baseRevision })
  documentStatus.textContent = 'Saving working document…'
  renderWorkstreamDocument()
  try {
    const saved = await window.gogoagent.workstreams.saveDocument(workstreamId, {
      ...pending,
      revision: submitRevision,
      sections,
    })
    setCachedValue(projectDocumentCache, workstreamId, saved)
    const isVisibleNow = selectedProjectId === workstreamId && currentDetail?.project.id === workstreamId
    if (isVisibleNow) {
      currentWorkstreamDocument = saved
    }

    const latestVersion = documentDraftVersionByWorkstream.get(workstreamId) ?? 0
    const hasNewerTyping = latestVersion > submittedVersion
    const storedDraft = workstreamDrafts.getDocument(hostKey, workstreamId)
    const suspendedManual = isVisibleNow ? documentDraftSuspendedManual : storedDraft?.suspendedManualDraft

    if (hasNewerTyping) {
      if (isVisibleNow && documentEditing) {
        documentDraftBaseRevision = saved.revision
        documentDraftBaseSections = { ...saved.sections }
        documentDraftConflictRevision = undefined
        documentDraftConflictSections = undefined
        if (documentDraftReview) {
          const sec = documentDraftReview.section
          documentDraftReview = { ...documentDraftReview, original: saved.sections[sec] }
          updateReviewComparisonText(saved.sections[sec])
        }
        if (pendingWorkstreamDocument) {
          pendingWorkstreamDocument = { ...saved, sections: { ...pendingWorkstreamDocument.sections } }
        }
        if (documentDraftSuspendedManual) {
          const { rebased } = rebaseManualDraftOntoDocument(documentDraftSuspendedManual, saved, review?.section)
          documentDraftSuspendedManual = rebased
        }
        captureCurrentDocumentDraft(workstreamId)
        documentStatus.textContent = 'Earlier save completed. Your newer edits remain in the editor.'
      } else if (storedDraft) {
        const updatedReview = storedDraft.review
          ? { ...storedDraft.review, original: saved.sections[storedDraft.review.section] }
          : undefined
        const updatedManual = storedDraft.suspendedManualDraft
          ? rebaseManualDraftOntoDocument(storedDraft.suspendedManualDraft, saved, review?.section).rebased
          : undefined
        workstreamDrafts.setDocument(hostKey, workstreamId, {
          ...storedDraft,
          document: { ...saved, sections: storedDraft.sections },
          baseRevision: saved.revision,
          baseSections: { ...saved.sections },
          review: updatedReview,
          conflictRevision: undefined,
          conflictSections: undefined,
          suspendedManualDraft: updatedManual,
        })
      }
      if (isVisibleNow && currentDetail) {
        renderWorkstreamChanges(currentDetail)
        markWorkstreamViewedIfNeeded(workstreamId, activeTerminalId, {
          project: currentDetail.project,
          documentUpdatedAt: saved.updatedAt,
        })
      }
      return
    }

    if (review && suspendedManual) {
      const { rebased: restoredManual, conflictedFields } = rebaseManualDraftOntoDocument(suspendedManual, saved, review.section)
      workstreamDrafts.setDocument(hostKey, workstreamId, restoredManual)
      if (isVisibleNow) {
        const sectionLabel = documentSections.find(({ key }) => key === review.section)?.label ?? review.section
        showDocumentEditor(restoredManual.document, undefined, { restoreDraft: restoredManual, focus: true })
        documentStatus.textContent = conflictedFields.length
          ? `Saved ${sectionLabel}. Some other edited sections also changed elsewhere — compare before saving.`
          : `Saved ${sectionLabel}. Your unfinished edits to other sections are preserved.`
      }
    } else {
      workstreamDrafts.clearDocument(hostKey, workstreamId)
      if (isVisibleNow) {
        pendingWorkstreamDocument = null
        documentEditing = false
        documentDraftBaseRevision = null
        documentDraftBaseSections = null
        documentDraftReview = undefined
        documentDraftConflictRevision = undefined
        documentDraftConflictSections = undefined
        documentDraftSuspendedManual = undefined
        documentStatus.textContent = documentSections.some(({ key }) => saved.sections[key].trim()) ? '' : 'Working document saved.'
      }
    }

    if (isVisibleNow && currentDetail) {
      renderWorkstreamChanges(currentDetail)
      markWorkstreamViewedIfNeeded(workstreamId, activeTerminalId, {
        project: currentDetail.project,
        documentUpdatedAt: saved.updatedAt,
      })
    }
  } catch (error) {
    const isVisibleNow = selectedProjectId === workstreamId && currentDetail?.project.id === workstreamId
    const message = (error as Error).message
    if (/\b409\b|conflict|revision/i.test(message)) {
      let mergedInUi = false
      let latestLoaded: WorkstreamDocument | null = null
      try {
        latestLoaded = await window.gogoagent.workstreams.getDocument(workstreamId)
        setCachedValue(projectDocumentCache, workstreamId, latestLoaded)
      } catch {
        // Keep existing local draft intact even if reload fails.
      }
      const activeSave = documentSavesInFlight.get(workstreamId)
      if (activeSave?.submittedVersion === submittedVersion) {
        documentSavesInFlight.delete(workstreamId)
      }
      const visibleNow = selectedProjectId === workstreamId && currentDetail?.project.id === workstreamId
      if (latestLoaded) {
        if (visibleNow) {
          currentWorkstreamDocument = latestLoaded
          if (documentEditing) {
            if (documentDraftReview) {
              const sec = documentDraftReview.section
              documentDraftReview = { ...documentDraftReview, original: latestLoaded.sections[sec] }
              updateReviewComparisonText(latestLoaded.sections[sec])
              documentDraftBaseRevision = latestLoaded.revision
              documentDraftBaseSections = { ...latestLoaded.sections }
              documentDraftConflictRevision = latestLoaded.revision
              if (pendingWorkstreamDocument) {
                pendingWorkstreamDocument = {
                  ...latestLoaded,
                  sections: {
                    ...latestLoaded.sections,
                    [sec]: documentForm.querySelector<HTMLTextAreaElement>(`#document-section-input-${sec}`)?.value
                      ?? pendingWorkstreamDocument.sections[sec],
                  },
                }
              }
              captureCurrentDocumentDraft(workstreamId)
              mergedInUi = true
              documentStatus.textContent = 'This section changed elsewhere while you were reviewing. Compare the updated current text with your proposal, then click Save article again to overwrite or Cancel to discard.'
            } else {
              applyManualDocumentRebase(workstreamId, latestLoaded, 'conflict-save')
              mergedInUi = true
            }
          }
        } else {
          const storedDraft = workstreamDrafts.getDocument(hostKey, workstreamId)
          if (storedDraft) {
            if (storedDraft.review) {
              const sec = storedDraft.review.section
              workstreamDrafts.setDocument(hostKey, workstreamId, {
                ...storedDraft,
                document: {
                  ...latestLoaded,
                  sections: { ...latestLoaded.sections, [sec]: storedDraft.sections[sec] },
                },
                baseRevision: latestLoaded.revision,
                baseSections: { ...latestLoaded.sections },
                review: { ...storedDraft.review, original: latestLoaded.sections[sec] },
                conflictRevision: latestLoaded.revision,
              })
            } else {
              const { rebased } = rebaseManualDraftOntoDocument(storedDraft, latestLoaded)
              workstreamDrafts.setDocument(hostKey, workstreamId, {
                ...rebased,
                conflictRevision: latestLoaded.revision,
              })
            }
          }
        }
      }
      if (visibleNow && !mergedInUi) {
        documentStatus.textContent = review
          ? 'This section changed elsewhere while you were reviewing. Compare the updated current text with your proposal, then click Save article again to overwrite or Cancel to discard.'
          : 'This document changed elsewhere while you were editing. Your draft is preserved — review and click Save article again to overwrite, or Cancel to discard.'
      }
    } else if (isVisibleNow) {
      documentStatus.textContent = `Save failed: ${message}`
    }
  } finally {
    const activeSave = documentSavesInFlight.get(workstreamId)
    if (activeSave?.submittedVersion === submittedVersion) {
      documentSavesInFlight.delete(workstreamId)
    }
    if (currentDetail?.project.id === workstreamId) {
      renderWorkstreamDocument()
    }
  }
}

type WorkstreamStateField = 'goal' | 'currentState' | 'blocker' | 'nextAction' | 'lastVerification'

function latestVerification(detail: ProjectDetail) {
  return selectLatestDigestExcerpt(loadedSessionDigestSummaries(detail), 'latestVerification')?.value ?? ''
}

function derivedWorkstreamState(detail: ProjectDetail): Record<WorkstreamStateField, string> {
  const latest = latestDigestAction(detail)
  const waiting = currentWorkstreamTerminals().find(terminalNeedsInput)
  return {
    goal: detail.project.name,
    currentState: workstreamStatusNote(detail.project) || latest.value,
    blocker: waiting
      ? `${terminalLabel(waiting.record.kind)} is waiting for your input.`
      : '',
    nextAction: waiting
      ? `Review and answer the waiting ${terminalLabel(waiting.record.kind)} prompt.`
      : '',
    lastVerification: latestVerification(detail),
  }
}

function effectiveWorkstreamState(detail: ProjectDetail) {
  const derived = derivedWorkstreamState(detail)
  const stored = detail.project.state
  const legacyCurrentState = statusNotesByWorkstream.get(detail.project.id)?.trim()
  const value = (field: WorkstreamStateField) => {
    const saved = stored?.[field]?.trim()
    if (saved) return { value: saved, derived: false }
    if (field === 'currentState' && legacyCurrentState) return { value: legacyCurrentState, derived: true }
    return { value: derived[field], derived: true }
  }
  return {
    goal: value('goal'),
    currentState: value('currentState'),
    blocker: value('blocker'),
    nextAction: value('nextAction'),
    lastVerification: value('lastVerification'),
  }
}

function renderWorkstreamState(detail: ProjectDetail) {
  if (stateEditing) return
  const saved = detail.project.state
  const rows = [
    ['Goal', saved?.goal],
    ['Current status', saved?.currentState],
    ['Blocker or question', saved?.blocker],
    ['Next action', saved?.nextAction],
    ['Last verification', saved?.lastVerification],
  ].filter((row): row is [string, string] => Boolean(row[1]?.trim()))
  const hasSavedHandoff = rows.length > 0
  const newActivityAfterSave = saved?.updatedAt
    ? Date.parse(detail.project.lastUpdatedAt) > Date.parse(saved.updatedAt) + 60_000
    : false
  workstreamStateFreshness.textContent = hasSavedHandoff
    ? `Saved ${saved?.updatedAt ? fmtRelative(saved.updatedAt) : 'previously'}${newActivityAfterSave ? ' · New activity since these notes were saved' : ''}`
    : ''
  workstreamStateFreshness.classList.toggle('hidden', !hasSavedHandoff)
  workstreamStateFreshness.classList.toggle('stale', newActivityAfterSave)
  workstreamStateSummary.innerHTML = rows.length
    ? rows.map(([label, value]) => `
      <div class="workstream-state-row">
        <span class="workstream-state-label">${esc(label)}</span>
        <span class="workstream-state-value">${esc(value)}</span>
      </div>
    `).join('')
    : ''
}

function setStateEditing(editing: boolean) {
  stateEditing = editing
  workstreamStateSummary.classList.toggle('hidden', editing)
  workstreamStateForm.classList.toggle('hidden', !editing)
  stateEditButton.classList.toggle('hidden', editing)
  stateSaveButton.classList.toggle('hidden', !editing)
  stateCancelButton.classList.toggle('hidden', !editing)
}

function editWorkstreamState() {
  if (!currentDetail || isWorkstreamArchivePending(currentDetail.project.id)) return
  workstreamHandoff.open = true
  stateGoalInput.value = currentDetail.project.state?.goal ?? ''
  stateCurrentInput.value = currentDetail.project.state?.currentState ?? ''
  stateBlockerInput.value = currentDetail.project.state?.blocker ?? ''
  stateNextInput.value = currentDetail.project.state?.nextAction ?? ''
  stateVerificationInput.value = currentDetail.project.state?.lastVerification ?? ''
  workstreamStateStatus.textContent = ''
  setStateEditing(true)
  stateGoalInput.focus()
}

function cancelWorkstreamStateEdit() {
  setStateEditing(false)
  workstreamStateStatus.textContent = ''
  if (currentDetail) renderWorkstreamState(currentDetail)
}

async function saveWorkstreamState() {
  if (!currentDetail) return
  const projectId = currentDetail.project.id
  stateSaveButton.disabled = true
  stateCancelButton.disabled = true
  workstreamStateStatus.textContent = 'Saving handoff…'
  try {
    const response = await window.gogoagent.workstreams.updateState(projectId, {
      goal: stateGoalInput.value,
      currentState: stateCurrentInput.value,
      blocker: stateBlockerInput.value,
      nextAction: stateNextInput.value,
      lastVerification: stateVerificationInput.value,
    })
    projects = projects.map((project) => project.id === projectId ? response.project : project)
    const cached = projectDetailCache.get(projectId)?.value
    if (cached) {
      setCachedValue(projectDetailCache, projectId, { ...cached, project: response.project })
    }
    if (statusNotesByWorkstream.delete(projectId)) {
      saveStringRecord(STATUS_NOTES_STORAGE_KEY, statusNotesByWorkstream)
      void pushWorkspaceUiPatch({ statusNote: { workstreamId: projectId, note: '' } })
    }
    renderProjectsList()
    if (currentDetail?.project.id === projectId) {
      currentDetail = { ...currentDetail, project: response.project }
      setCachedValue(projectDetailCache, projectId, currentDetail)
      setStateEditing(false)
      renderWorkstreamDigest(currentDetail)
      workstreamStateStatus.textContent = ''
    }
  } catch (error) {
    if (currentDetail?.project.id === projectId) {
      workstreamStateStatus.textContent = `Save failed: ${(error as Error).message}`
    }
  } finally {
    stateSaveButton.disabled = false
    stateCancelButton.disabled = false
  }
}

function terminalLabel(kind: TerminalKind) {
  if (kind === 'claude') return 'Claude'
  if (kind === 'codex') return 'Codex'
  if (kind === 'agy') return 'Antigravity'
  return 'Shell'
}

function terminalChoices() {
  // Number repeated names in launch order before the picker sorts by activity.
  const counts = new Map<string, number>()
  return currentWorkstreamTerminals().map(view => {
    const { record } = view
    const readOnly = record.title.endsWith(' · Verify (read-only)')
    const name = terminalLabel(record.kind) + (readOnly ? ' (read-only)' : '')
    const count = (counts.get(name) ?? 0) + 1
    counts.set(name, count)
    const title = count === 1 ? name : `${name} ${count}`
    const status = record.status === 'exited'
      ? `exited${record.exitCode !== undefined ? ` ${record.exitCode}` : ''}`
      : terminalNeedsInput(view) ? 'needs input' : ''
    return { view, title, status }
  })
}

function sessionAgentKind(session: SessionRecord): AgentTerminalKind | null {
  if (session.agentKind === 'claude' || session.agentKind === 'codex' || session.agentKind === 'agy') return session.agentKind
  const title = session.title.toLowerCase()
  const transcriptPath = session.transcriptPath.toLowerCase()

  if (title.startsWith('claude terminal')) return 'claude'
  if (title.startsWith('codex terminal')) return 'codex'
  if (title.startsWith('antigravity terminal')) return 'agy'
  if (transcriptPath.includes('/.claude/') || transcriptPath.includes('\\.claude\\')) return 'claude'

  return null
}

function sessionContextKind(session: SessionRecord): AgentTerminalKind | 'shell' | 'unknown' {
  const agent = sessionAgentKind(session)
  if (agent) return agent
  if (session.title.toLowerCase().startsWith('shell terminal')) return 'shell'
  return 'unknown'
}

function sessionAllowedForBridgeTarget(session: SessionRecord, targetKind: AgentTerminalKind) {
  const source = sessionContextKind(session)
  if (targetKind === 'codex') return source === 'claude' && contextSharingSettings.claudeToCodex
  if (targetKind === 'claude') return source === 'codex' && contextSharingSettings.codexToClaude
  return false
}

function sessionsForBridgeTarget(detail: ProjectDetail, targetKind: AgentTerminalKind) {
  return detail.sessions.filter((session) => sessionAllowedForBridgeTarget(session, targetKind))
}

function hasAllowedCrossAgentContext(detail: ProjectDetail, targetKind: AgentTerminalKind) {
  return sessionsForBridgeTarget(detail, targetKind).length > 0
}

function nativeResumeKind(session: SessionRecord): AgentTerminalKind | null {
  if (!session.id || session.id.startsWith('terminal-') || session.agentKind === 'shell') return null
  if (session.agentKind === 'agy' || session.agentKind === 'codex') return session.agentKind
  const transcriptPath = session.transcriptPath.toLowerCase()
  return transcriptPath.includes('/.claude/projects/') || transcriptPath.includes('\\.claude\\projects\\') ? 'claude' : null
}

type ResumeChoice = { kind: AgentTerminalKind; session: SessionRecord }

function savedConversations(detail: ProjectDetail) {
  const choices: ResumeChoice[] = []
  for (const session of detail.sessions) {
    const kind = nativeResumeKind(session)
    if (kind) choices.push({ kind, session })
  }
  return choices.sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt))
}

function resumeAttributes(kind: AgentTerminalKind, hint: string) {
  return canLaunch(kind) ? `title="${esc(hint)}"` : `disabled title="${esc(missingCommandHint(kind))}"`
}

function resumeRow({ kind, session }: ResumeChoice, compact = false) {
  const title = session.title.trim() || compactPath(session.cwd)
  const hint = [title, compactPath(session.cwd), new Date(session.updatedAt).toLocaleString()].join(' · ')
  const label = 'Resume ' + terminalLabel(kind)
  const content = compact ? label : `<span class="resume-description"><span>${label}</span><small>${esc(title)}</small></span>
    <time datetime="${esc(session.updatedAt)}">${fmtRelative(session.updatedAt)}</time>${iconMarkup('chevron-right')}`
  return `<button type="button" class="secondary-button resume-conversation" data-agent-kind="${kind}" data-session-id="${esc(session.id)}" ${resumeAttributes(kind, hint)}>
    ${iconMarkup(terminalKindIcon(kind))}${content}</button>`
}

let resumeListKey = ''

function normalizeTerminalCwd(cwd: string) {
  return cwd.replace(/[\\/]+$/, '') || '/'
}

function runningConversationSessionIds(choices: ResumeChoice[], running: TerminalView[]) {
  const activeIds = new Set<string>()
  const fresh: TerminalView[] = []
  for (const view of running) {
    if (view.record.resumeSessionId) activeIds.add(view.record.resumeSessionId)
    else fresh.push(view)
  }
  // Match each fresh running terminal 1-to-1 to its earliest unowned session in
  // the same directory so an exited sibling conversation stays resumable.
  const chronological = [...choices].sort((a, b) => a.session.startedAt.localeCompare(b.session.startedAt))
  fresh.sort((a, b) => a.record.startedAt.localeCompare(b.record.startedAt))
  for (const { record } of fresh) {
    const recordCwd = normalizeTerminalCwd(record.cwd)
    const match = chronological.find(({ kind, session }) => (
      kind === record.kind
      && !activeIds.has(session.id)
      && normalizeTerminalCwd(session.cwd) === recordCwd
      && session.startedAt >= record.startedAt
    ))
    if (match) activeIds.add(match.session.id)
  }
  return activeIds
}

function renderTerminalConversations(detail: ProjectDetail | null, choices: ResumeChoice[]) {
  const inline = !terminalEmpty.classList.contains('hidden')
  const running = inline ? [] : currentWorkstreamTerminals().filter(view => view.record.status === 'running')
  const runningSessionIds = running.length ? runningConversationSessionIds(choices, running) : null
  const available = runningSessionIds
    ? choices.filter(({ session }) => !runningSessionIds.has(session.id))
    : choices
  const emptyMessage = terminalEmpty.querySelector('p')!
  emptyMessage.classList.toggle('hidden', available.length > 0 || (!detail && !!selectedProjectId))
  if (inline && !available.length) {
    const lastLog = detail?.sessions
      .filter(s => s.id.startsWith('terminal-') && sessionAgentKind(s))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
    const agent = lastLog && sessionAgentKind(lastLog)
    const previous = agent ? `Last used ${terminalLabel(agent)} · ${fmtRelative(lastLog.updatedAt)}. ` : ''
    emptyMessage.textContent = detail ? previous + 'No saved conversation to resume.' : 'No terminal running.'
  }
  // Preserve keyboard focus and the disclosure across background refreshes.
  const key = JSON.stringify([detail?.project.id, inline, available.map(({ kind, session: s }) =>
    [kind, s.id, s.title, s.updatedAt, s.cwd])])
  if (key === resumeListKey) {
    for (const el of terminalResumeMenu.querySelectorAll<HTMLTimeElement>('time[datetime]')) {
      const rel = fmtRelative(el.dateTime)
      if (el.textContent !== rel) el.textContent = rel
    }
    return
  }
  const workstreamId = detail?.project.id ?? ''
  const preserveOpen = terminalResumeMenu.dataset.workstreamId === workstreamId && Boolean(terminalResumeMenu.querySelector('details')?.open)
  resumeListKey = key
  terminalConversations.dataset.workstreamId = workstreamId
  terminalResumeMenu.dataset.workstreamId = workstreamId
  const seen = new Set<AgentTerminalKind>()
  const recent: ResumeChoice[] = []
  const earlier: ResumeChoice[] = []
  for (const choice of available) {
    if (seen.has(choice.kind)) earlier.push(choice)
    else recent.push(choice)
    seen.add(choice.kind)
  }
  // With no tabs the latest conversation for each agent fits beside + Terminal.
  // Once tabs need that space, the same choices move into the Resume menu.
  const showMenu = inline ? earlier.length > 0 : available.length > 0
  terminalResume.classList.toggle('hidden', !showMenu)
  setButtonLabel(terminalResume, inline ? 'Earlier' : 'Resume')
  terminalResume.title = inline ? 'Earlier conversations' : 'Resume a saved conversation in this workstream'
  if (!showMenu) terminalResumeMenu.hidePopover()
  terminalConversations.innerHTML = inline ? recent.map(choice => resumeRow(choice, true)).join('') : ''
  const earlierRows = () => earlier.map(choice => resumeRow(choice)).join('')
  terminalResumeMenu.onbeforetoggle = null
  if (inline) {
    terminalResumeMenu.innerHTML = terminalResumeMenu.matches(':popover-open') ? earlierRows() : ''
    terminalResumeMenu.onbeforetoggle = event => {
      if (event.newState === 'open') terminalResumeMenu.innerHTML = earlierRows()
    }
    return
  }
  terminalResumeMenu.innerHTML = recent.map(choice => resumeRow(choice)).join('') + (earlier.length
    ? `<details${preserveOpen ? ' open' : ''}><summary>Earlier conversations (${earlier.length})</summary>${preserveOpen ? earlierRows() : ''}</details>`
    : '')
  const disclosure = terminalResumeMenu.querySelector('details')
  disclosure?.addEventListener('toggle', () => {
    if (disclosure.open && !disclosure.querySelector('button')) {
      disclosure.insertAdjacentHTML('beforeend', earlierRows())
    }
  })
}

function primaryWorkstreamAgent(detail: ProjectDetail): AgentTerminalKind | null {
  const sessions = [...detail.sessions].sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  for (const session of sessions) {
    const agent = sessionAgentKind(session)
    if (agent) return agent
  }
  return null
}

function setButtonLabel(button: HTMLButtonElement, label: string) {
  const labelElement = button.querySelector<HTMLElement>('.button-label')
  if (labelElement) {
    labelElement.textContent = label
    return
  }
  button.textContent = label
}

function runningWorkstreamAgentTerminal(kind: AgentTerminalKind) {
  return currentWorkstreamTerminals().find((view) => (
    view.record.kind === kind && view.record.status === 'running'
  ))
}

// The Terminal view already has a tab for each open agent and a launch menu.
function placeLaunchButtons(primary?: AgentTerminalKind) {
  const buttons = [newClaudeButton, newCodexButton, newAgyButton, newShellButton]
  const quick = currentWorkstreamView !== 'terminal' && primary &&
    { claude: newClaudeButton, codex: newCodexButton, agy: newAgyButton }[primary]
  if (buttons.every(button => button.parentElement === (button === quick ? workstreamActions : terminalLaunchControls))) return
  terminalLaunchControls.replaceChildren(...buttons.filter(button => button !== quick))
  if (quick) workstreamActions.prepend(quick)
}

function updateLaunchButton(button: HTMLButtonElement, kind: AgentTerminalKind, running = false) {
  button.disabled = !running && !canLaunch(kind)
  if (button.disabled) button.title = missingCommandHint(kind)
}

function renderWorkstreamLaunchLabels(detail: ProjectDetail | null) {
  renderTerminalHudToggle()
  const choices = detail ? savedConversations(detail) : []
  renderTerminalConversations(detail, choices)
  if (!detail) {
    placeLaunchButtons()
    setButtonLabel(newClaudeButton, 'Claude')
    setButtonLabel(newCodexButton, 'Codex')
    setButtonLabel(newAgyButton, 'Antigravity')
    newClaudeButton.classList.remove('active-toggle')
    newCodexButton.classList.remove('active-toggle')
    newAgyButton.classList.remove('active-toggle')
    newClaudeButton.classList.remove('quick-continue')
    newCodexButton.classList.remove('quick-continue')
    newAgyButton.classList.remove('quick-continue')
    newClaudeButton.setAttribute('aria-pressed', 'false')
    newCodexButton.setAttribute('aria-pressed', 'false')
    newAgyButton.setAttribute('aria-pressed', 'false')
    newClaudeButton.title = 'Start Claude Code from this directory.'
    newCodexButton.title = 'Start Codex from this directory.'
    newAgyButton.title = 'Start Antigravity CLI from this directory.'
    updateLaunchButton(newClaudeButton, 'claude')
    updateLaunchButton(newCodexButton, 'codex')
    updateLaunchButton(newAgyButton, 'agy')
    return
  }

  const primaryAgent = primaryWorkstreamAgent(detail)
  const runningClaude = runningWorkstreamAgentTerminal('claude')
  const runningCodex = runningWorkstreamAgentTerminal('codex')
  const runningAgy = runningWorkstreamAgentTerminal('agy')
  const claudeResumeSession = choices.find(c => c.kind === 'claude')?.session
  const codexResumeSession = choices.find(c => c.kind === 'codex')?.session
  const agyResumeSession = choices.find(c => c.kind === 'agy')?.session
  const quickRunning = [runningClaude, runningCodex, runningAgy]
    .filter((view): view is TerminalView => Boolean(view))
    .sort((a, b) => Number(terminalNeedsInput(b)) - Number(terminalNeedsInput(a))
      || (b.record.lastActivityAt ?? '').localeCompare(a.record.lastActivityAt ?? ''))[0]
  const quickKind = quickRunning?.record.kind ?? choices.find(choice => canLaunch(choice.kind))?.kind
  placeLaunchButtons(quickKind === 'shell' ? undefined : quickKind)
  const claudeVerb = runningClaude ? 'Show' : claudeResumeSession ? 'Resume' : 'Start'
  const codexVerb = runningCodex ? 'Show' : codexResumeSession ? 'Resume' : 'Start'

  setButtonLabel(newClaudeButton, `${claudeVerb} Claude`)
  setButtonLabel(newCodexButton, `${codexVerb} Codex`)
  setButtonLabel(newAgyButton, runningAgy ? 'Show Antigravity' : agyResumeSession ? 'Resume Antigravity' : 'Start Antigravity')
  newClaudeButton.classList.toggle('quick-continue', quickKind === 'claude')
  newCodexButton.classList.toggle('quick-continue', quickKind === 'codex')
  newAgyButton.classList.toggle('quick-continue', quickKind === 'agy')
  newClaudeButton.classList.toggle('active-toggle', Boolean(runningClaude))
  newCodexButton.classList.toggle('active-toggle', Boolean(runningCodex))
  newAgyButton.classList.toggle('active-toggle', Boolean(runningAgy))
  newClaudeButton.setAttribute('aria-pressed', runningClaude ? 'true' : 'false')
  newCodexButton.setAttribute('aria-pressed', runningCodex ? 'true' : 'false')
  newAgyButton.setAttribute('aria-pressed', runningAgy ? 'true' : 'false')
  const claudeCodexBridge = hasAllowedCrossAgentContext(detail, 'claude')
    ? ' A compact Codex memory bridge will be pasted for review.'
    : ''
  newClaudeButton.title = runningClaude
    ? 'Show the running Claude terminal attached to this workstream.'
    : claudeResumeSession
    ? 'Resume the latest Claude Code conversation with native claude --resume and attach the terminal here.'
    : 'No native Claude conversation is available to resume. Start Claude Code in this workstream and review the prepared context when available.'
  if (!runningClaude && !claudeResumeSession) newClaudeButton.title += claudeCodexBridge
  newCodexButton.title = runningCodex
    ? 'Show the running Codex terminal attached to this workstream.'
    : codexResumeSession
    ? 'Resume the latest Codex conversation with native codex resume and attach the terminal here.'
    : primaryAgent === 'codex'
    ? 'Start Codex and paste workstream resume context for review.'
    : hasAllowedCrossAgentContext(detail, 'codex')
      ? 'Start Codex from this workstream repo and paste a compact Claude memory bridge for review.'
      : 'Start Codex from this workstream repo.'
  newAgyButton.title = runningAgy
    ? 'Show the running Antigravity CLI terminal attached to this workstream.'
    : agyResumeSession
      ? 'Resume the latest discovered Antigravity CLI conversation with agy --conversation.'
      : 'Start Antigravity CLI from this workstream repo. App conversations can be imported from its /resume picker.'
  updateLaunchButton(newClaudeButton, 'claude', !!runningClaude)
  updateLaunchButton(newCodexButton, 'codex', !!runningCodex)
  updateLaunchButton(newAgyButton, 'agy', !!runningAgy)
}

function showLaunchFolderName() {
  if (document.activeElement !== globalCwdInput) globalCwdInput.scrollLeft = globalCwdInput.scrollWidth
}

function refreshLaunchPreview(delay = 0) {
  const request = ++previewRequest
  window.clearTimeout(previewTimer)
  launchLocation.title = launchLocation.textContent = launchWarning.textContent = ''
  launchFindings.classList.add('hidden')
  if (globalLaunchPanel.classList.contains('hidden')) return
  showLaunchFolderName()
  previewTimer = window.setTimeout(async () => {
    try {
      const context = await readDirectoryContext(globalCwdInput.value)
      if (request !== previewRequest) return
      if (!context) {
        launchWarning.textContent = 'This sidecar supports blank launches only. Update it for tasks, handoffs and shared findings.'
        return
      }
      const { remote, homeDirectory } = window.gogoagent.system
      const entered = globalCwdInput.value.trim().replace(/^~(?=$|[\\/])/, () => homeDirectory)
      const location = `${remote ? 'Remote' : 'Local'} · ${context.host}`
      launchLocation.textContent = entered === context.directory ? location : `${location} · ${context.directory}`
      launchLocation.title = context.directory
      const n = context.runningAgents
      if (n) launchWarning.textContent = `${n} agent${n === 1 ? ' is' : 's are'} running here. Edits affect the same files.`
      const count = context.findings.length
      if (count && selectedGlobalLaunchKind() !== 'shell') {
        launchFindings.querySelector('summary')!.textContent = `${count} shared finding${count === 1 ? '' : 's'} included`
        launchFindings.querySelector('div')!.textContent = context.prompt
        launchFindings.classList.remove('hidden')
      }
    } catch (error) {
      if (request === previewRequest) launchWarning.textContent = 'Could not check this directory. ' + (error as Error).message
    }
  }, delay)
}

function launchHere(directory: string, parent?: Project) {
  if (globalLaunchInFlight) return
  clearDirectorySuggestions()
  globalCwdInput.value = directory
  globalCwdInput.setAttribute('aria-invalid', 'false')
  globalTask.value = ''
  globalLaunchStatus.textContent = ''
  branchParent = parent
  const state = parent?.state
  launchHandoff.value = parent
    ? ['From ' + parent.name, state?.goal, state?.currentState, state?.lastVerification, state?.nextAction].filter(Boolean).join('\n').slice(0, 1200)
    : ''
  if (selectedGlobalLaunchKind() === 'shell') setGlobalLaunchKind(firstAvailableAgent() ?? 'shell')
  setLauncherOpen(true)
  sidebar.scrollTop = 0
  globalTask.focus({ preventScroll: true })
}

function setLauncherOpen(open: boolean) {
  globalLaunchPanel.classList.toggle('hidden', !open)
  globalLaunchToggle.setAttribute('aria-expanded', String(open))
  if (!open) {
    clearDirectorySuggestions()
    branchParent = undefined
    globalTask.value = launchHandoff.value = ''
  }
  document.getElementById('global-launch-label')!.textContent = branchParent ? 'Handoff from ' + branchParent.name : 'Start a workstream'
  launchHandoff.parentElement!.classList.toggle('hidden', !branchParent)
  globalTask.placeholder = branchParent ? 'New task to send on start' : 'Optional task to send on start'
  globalLaunchKindInputs.find(input => input.value === 'shell')!.parentElement!.classList.toggle('hidden', !!branchParent)
  launchFindings.open = false
  updateGlobalLaunchControls()
  refreshLaunchPreview()
}

function updateGlobalLaunchControls() {
  globalLaunchToggle.disabled = globalLaunchInFlight
  globalCwdInput.disabled = globalLaunchInFlight || !!branchParent
  globalTask.disabled = launchHandoff.disabled = globalLaunchInFlight
  globalBrowseButton.disabled = globalLaunchInFlight || !!branchParent || window.gogoagent.system.remote
  globalUseCurrentButton.disabled = globalLaunchInFlight || !!branchParent || !currentDetail
  const kind = selectedGlobalLaunchKind()
  newWorkstreamButton.disabled = globalLaunchInFlight || !canLaunch(kind) ||
    (!!branchParent && (kind === 'shell' || !globalTask.value.trim()))
  const sending = kind !== 'shell' && !!globalTask.value.trim()
  newWorkstreamButton.querySelector('.button-label')!.textContent = `Start ${terminalLabel(kind)}${sending ? ' and send task' : ''}`
  for (const input of globalLaunchKindInputs) {
    const tool = input.value as TerminalKind
    input.disabled = globalLaunchInFlight || !canLaunch(tool)
    const label = input.nextElementSibling as HTMLElement
    label.title = !canLaunch(tool) ? missingCommandHint(tool) : tool === 'agy' ? 'Antigravity CLI' : ''
  }
}

function renderLabelControls() {
  labelWorkstreamsButton.disabled = labelJobInFlight
  labelWorkstreamsRetryButton.disabled = labelJobInFlight
  labelWorkstreamsRetryButton.classList.toggle('hidden', failedLabelProjectIds.length === 0)
}

function pathBasename(value: string) {
  const normalized = value.replace(/\/+$/, '')
  const parts = normalized.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? value
}

function writeTerminalData(view: TerminalView, data: string, logBytes?: number) {
  if (logBytes !== undefined) view.record.logBytes = logBytes
  if (!data) return false
  trackBracketedPasteMode(view.record, data)
  if (view.awaitingRedraw) {
    view.awaitingRedraw = false
    if (view.record.id === activeTerminalId) renderTerminalStatus()
  }
  const needsInputSuppressionChanged = updateTerminalNeedsInputSuppression(view, data)
  if (view.logRestored) {
    // Cursor-addressed output redraws in place. Forced scrolling on each
    // animation frame makes the visible screen jump while AGY is thinking.
    queueTerminalWrite(view, data, { scroll: view.record.kind !== 'agy' })
    return needsInputSuppressionChanged
  }
  // Keep a bounded tail before replay: the sidecar log may still be flushing
  // its newest output when the renderer asks to read it.
  view.pendingData.push({ data, logBytes })
  view.pendingDataChars += data.length
  while ((view.pendingDataChars > 1024 * 1024 || view.pendingData.length > 512) && view.pendingData.length > 1) {
    view.pendingDataChars -= view.pendingData.shift()!.data.length
  }
  return needsInputSuppressionChanged
}

function createTerminalFitAddon(terminal: InstanceType<typeof window.Terminal>) {
  const FitAddon = window.FitAddon?.FitAddon
  if (!FitAddon || !terminal.loadAddon) return undefined
  const addon = new FitAddon()
  terminal.loadAddon(addon)
  return addon
}

function createTerminalUnicode11Addon(terminal: InstanceType<typeof window.Terminal>) {
  const Unicode11Addon = window.Unicode11Addon?.Unicode11Addon
  if (!Unicode11Addon || !terminal.loadAddon) return undefined
  try {
    const addon = new Unicode11Addon()
    terminal.loadAddon(addon)
    if (terminal.unicode) terminal.unicode.activeVersion = '11'
    return addon
  } catch {
    return undefined
  }
}

function detachTerminalWebglAddon(view: TerminalView, disable = false) {
  if (disable) view.webglDisabled = true
  try {
    view.webglContextLossDisposable?.dispose()
  } catch {
    // Ignore context-loss listener cleanup errors.
  }
  view.webglContextLossDisposable = undefined
  if (view.webglAddon) {
    try {
      view.webglAddon.dispose()
    } catch {
      // Ignore already-disposed WebGL addon errors.
    }
    view.webglAddon = undefined
  }
}

function syncActiveTerminalWebgl(activeView?: TerminalView) {
  // Keep at most one active WebGL context in the window so many open workstream
  // terminals never exhaust Chromium's WebGL context limit.
  const target = activeView
    && !activeView.element.classList.contains('hidden')
    && !terminalHost.classList.contains('hidden')
    && activeView.element.clientWidth >= 120
    && activeView.element.clientHeight >= 120
    ? activeView
    : undefined

  for (const view of terminalViews.values()) {
    if (view !== target && view.webglAddon) {
      detachTerminalWebglAddon(view, false)
    }
  }

  if (!target || target.webglDisabled || target.webglAddon) return
  const WebglAddon = window.WebglAddon?.WebglAddon
  if (!WebglAddon || !target.terminal.loadAddon) return
  try {
    const addon = new WebglAddon()
    target.webglAddon = addon
    target.webglContextLossDisposable = addon.onContextLoss(() => {
      detachTerminalWebglAddon(target, true)
      target.terminal.refresh?.(0, Math.max(0, target.terminal.rows - 1))
    })
    target.terminal.loadAddon(addon)
    target.terminal.refresh?.(0, Math.max(0, target.terminal.rows - 1))
  } catch {
    detachTerminalWebglAddon(target, true)
  }
}

function isTerminalNearBottom(view: TerminalView) {
  // Hidden tabs have a zero-height DOM viewport, but xterm keeps the real position.
  const buffer = view.terminal.buffer?.active
  if (buffer) return buffer.baseY - buffer.viewportY <= 1
  const viewport = view.element.querySelector<HTMLElement>('.xterm-viewport')
  if (!viewport) return true
  return (viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop) <= 24
}

function queueTerminalWrite(view: TerminalView, data: string, options: { scroll?: boolean } = {}) {
  if (!data) return
  view.pendingWrites.push(data)
  view.scrollAfterWrite = view.scrollAfterWrite || options.scroll
  if (view.writeFrame !== null) return
  view.writeFrame = window.requestAnimationFrame(() => {
    view.writeFrame = null
    if (terminalViews.get(view.record.id) !== view) return
    const chunk = view.pendingWrites.join('')
    view.pendingWrites = []
    if (!chunk) return
    const shouldScroll = Boolean(view.scrollAfterWrite) && isTerminalNearBottom(view)
    view.scrollAfterWrite = false
    view.terminal.write(chunk)
    if (shouldScroll) {
      scrollTerminalToBottom(view)
    }
  })
}

function scrollTerminalViewportToBottom(view: TerminalView) {
  view.terminal.scrollToBottom?.()
  const viewport = view.element.querySelector<HTMLElement>('.xterm-viewport')
  if (viewport) viewport.scrollTop = viewport.scrollHeight
}

function scrollTerminalToBottom(view: TerminalView, options: { settle?: boolean } = {}) {
  const generation = ++view.scrollGeneration
  const delays = options.settle ? TERMINAL_SCROLL_SETTLE_DELAYS_MS : [0]
  for (const delay of delays) {
    const scroll = () => window.requestAnimationFrame(() => {
      if (terminalViews.get(view.record.id) !== view) return
      if (view.scrollGeneration !== generation) return
      scrollTerminalViewportToBottom(view)
    })
    if (delay > 0) window.setTimeout(scroll, delay)
    else scroll()
  }
  return generation
}

function releaseHudIframeFocus() {
  if (document.activeElement === terminalHudFrame) {
    terminalHudFrame.blur()
    window.focus()
  }
}

function focusTerminalWithoutPageScroll(view: TerminalView) {
  releaseHudIframeFocus()
  const input = view.element.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')
  if (input) {
    input.focus({ preventScroll: true })
    return
  }
  const previousScrollTop = contentRoot.scrollTop
  view.terminal.focus()
  contentRoot.scrollTop = previousScrollTop
}

function revealTerminalBottom(view: TerminalView) {
  const scrollTarget = terminalStatus.getClientRects().length ? terminalStatus : view.element
  const targetRect = scrollTarget.getBoundingClientRect()
  const contentRect = contentRoot.getBoundingClientRect()
  const overflow = targetRect.bottom - contentRect.bottom + TERMINAL_BOTTOM_GUTTER_PX
  if (overflow > 0) contentRoot.scrollTop += overflow
}

function settleTerminalAtBottom(
  view: TerminalView | undefined,
  options: { reveal?: boolean; focus?: boolean } = {},
) {
  if (!view) return
  const generation = scrollTerminalToBottom(view, { settle: true })
  const isActiveVisibleTerminal = () =>
    terminalViews.get(view.record.id) === view &&
    view.record.id === activeTerminalId &&
    currentWorkstreamView === 'terminal' &&
    !view.element.classList.contains('hidden') &&
    !document.querySelector('dialog[open]')
  const isCurrentScroll = () => isActiveVisibleTerminal() && view.scrollGeneration === generation
  if (options.focus && isActiveVisibleTerminal()) {
    focusTerminalWithoutPageScroll(view)
  }
  window.requestAnimationFrame(() => {
    if (options.focus && isActiveVisibleTerminal()) {
      focusTerminalWithoutPageScroll(view)
    }
    if (options.reveal && isCurrentScroll()) {
      revealTerminalBottom(view)
    }
  })
  if (options.reveal) {
    window.setTimeout(() => {
      if (!isCurrentScroll()) return
      revealTerminalBottom(view)
    }, TERMINAL_SCROLL_SETTLE_DELAYS_MS[TERMINAL_SCROLL_SETTLE_DELAYS_MS.length - 1])
  }
}

function measureTerminalCell(view?: TerminalView) {
  const renderedRow = view?.element.querySelector<HTMLElement>('.xterm-rows > div')
  const renderedRowRect = renderedRow?.getBoundingClientRect()
  const probe = document.createElement('span')
  probe.textContent = '0123456789'
  probe.style.position = 'absolute'
  probe.style.visibility = 'hidden'
  probe.style.whiteSpace = 'pre'
  probe.style.fontFamily = TERMINAL_FONT_FAMILY
  probe.style.fontSize = `${TERMINAL_FONT_SIZE}px`
  probe.style.lineHeight = String(TERMINAL_LINE_HEIGHT)
  terminalCard.appendChild(probe)
  const rect = probe.getBoundingClientRect()
  probe.remove()
  return {
    width: rect.width > 0 ? rect.width / 10 : 8,
    height: renderedRowRect && renderedRowRect.height > 0
      ? renderedRowRect.height
      : rect.height > 0 ? rect.height : TERMINAL_FONT_SIZE * TERMINAL_LINE_HEIGHT,
  }
}

function preferredTerminalSize(view?: TerminalView) {
  const pane = view?.element
    ?? (activeTerminalId ? terminalViews.get(activeTerminalId)?.element : terminalHost.querySelector<HTMLElement>('.terminal-pane'))
  const paneStyle = pane ? getComputedStyle(pane) : null
  const fallbackPanePadding = parseFloat(getComputedStyle(document.documentElement).fontSize || '16')
  const paddingX = paneStyle
    ? parseFloat(paneStyle.paddingLeft || '0') + parseFloat(paneStyle.paddingRight || '0')
    : fallbackPanePadding * 2
  const paddingY = paneStyle
    ? parseFloat(paneStyle.paddingTop || '0') + parseFloat(paneStyle.paddingBottom || '0')
    : fallbackPanePadding * 2

  const hostRect = terminalHost.getBoundingClientRect()
  let width = pane && pane.clientWidth > 0 ? pane.clientWidth - paddingX : hostRect.width - paddingX
  let height = pane && pane.clientHeight > 0 ? pane.clientHeight - paddingY : hostRect.height - paddingY

  if (width < 120) {
    const cardStyle = getComputedStyle(terminalCard)
    const hudReserved = hudOpen && !terminalHudPane.classList.contains('hidden')
      ? (terminalHudPane.getBoundingClientRect().width || 372) + 10
      : 0
    width = terminalCard.clientWidth
      - parseFloat(cardStyle.paddingLeft || '0')
      - parseFloat(cardStyle.paddingRight || '0')
      - hudReserved
  }
  if (width < 120) {
    const contentStyle = getComputedStyle(contentRoot)
    width = contentRoot.clientWidth
      - parseFloat(contentStyle.paddingLeft || '0')
      - parseFloat(contentStyle.paddingRight || '0')
  }
  if (width < 120) width = Math.max(480, window.innerWidth - 460)
  if (height < 120) height = 520

  const cell = measureTerminalCell(view)
  const availableWidth = Math.max(0, width - TERMINAL_SCROLLBAR_GUTTER_PX)
  const availableRows = Math.floor(Math.max(0, height - TERMINAL_BOTTOM_GUTTER_PX) / cell.height)

  return {
    cols: Math.max(40, Math.floor(availableWidth / cell.width)),
    rows: Math.max(12, availableRows - TERMINAL_BOTTOM_RESERVE_ROWS),
  }
}

function terminalScreenOverflowRows(view: TerminalView) {
  const xterm = view.element.querySelector<HTMLElement>('.xterm')
  const screen = view.element.querySelector<HTMLElement>('.xterm-screen')
  if (!xterm || !screen) return 0
  const visibleHeight = xterm.clientHeight
  const screenHeight = screen.getBoundingClientRect().height
  if (visibleHeight <= 0 || screenHeight <= 0) return 0
  const overflowPx = screenHeight + TERMINAL_BOTTOM_GUTTER_PX - visibleHeight
  if (overflowPx <= 1) return 0
  return Math.ceil(overflowPx / Math.max(1, measureTerminalCell(view).height))
}

function terminalScreenOverflowCols(view: TerminalView) {
  const xterm = view.element.querySelector<HTMLElement>('.xterm')
  const screen = view.element.querySelector<HTMLElement>('.xterm-screen')
  if (!xterm || !screen) return 0
  const visibleWidth = xterm.clientWidth - TERMINAL_SCROLLBAR_GUTTER_PX
  const screenWidth = screen.getBoundingClientRect().width
  if (visibleWidth <= 0 || screenWidth <= 0) return 0
  const overflowPx = screenWidth - visibleWidth
  if (overflowPx <= 1) return 0
  const cellWidth = screenWidth / Math.max(1, view.terminal.cols)
  return Math.ceil(overflowPx / Math.max(1, cellWidth))
}

function resizeTerminalToFit(view: TerminalView, cols: number, initialRows: number) {
  let rows = initialRows
  let fittedCols = cols
  for (let pass = 0; pass < TERMINAL_FIT_MAX_TRIM_PASSES; pass += 1) {
    if (view.terminal.cols !== fittedCols || view.terminal.rows !== rows) {
      view.terminal.resize(fittedCols, rows)
    }
    const overflowCols = terminalScreenOverflowCols(view)
    const overflowRows = terminalScreenOverflowRows(view)
    if (overflowCols <= 0 && overflowRows <= 0) return { cols: fittedCols, rows }
    const nextCols = Math.max(40, fittedCols - overflowCols)
    const nextRows = overflowRows > 0 ? Math.max(12, rows - overflowRows - 1) : rows
    if (nextCols === fittedCols && nextRows === rows) return { cols: fittedCols, rows }
    fittedCols = nextCols
    rows = nextRows
  }
  return { cols: fittedCols, rows }
}

function fitTerminalWithAddon(view: TerminalView) {
  if (!view.fitAddon) return undefined
  try {
    const proposed = view.fitAddon.proposeDimensions()
    if (!proposed) return undefined
    // The addon fit() resizes immediately. Keep its measured size within our
    // reserved viewport space before applying it, so a redraw does not see a
    // temporary oversized terminal on every fit pass.
    const safe = preferredTerminalSize(view)
    return resizeTerminalToFit(view, Math.min(proposed.cols, safe.cols), Math.min(proposed.rows, safe.rows))
  } catch {
    return undefined
  }
}

function fitTerminalView(view: TerminalView | undefined) {
  if (!view) return
  if (view.element.classList.contains('hidden') || terminalHost.classList.contains('hidden')) return
  if (!view.element.getClientRects().length || view.element.clientWidth < 120 || view.element.clientHeight < 120) return
  const wasNearBottom = isTerminalNearBottom(view)
  syncActiveTerminalWebgl(view)
  let fitted = fitTerminalWithAddon(view)
  if (!fitted) {
    const fallback = preferredTerminalSize(view)
    fitted = resizeTerminalToFit(view, fallback.cols, fallback.rows)
  }
  const sizeChanged = view.lastPtySize?.cols !== fitted.cols || view.lastPtySize?.rows !== fitted.rows
  if (wasNearBottom && (view.record.kind !== 'agy' || sizeChanged)) scrollTerminalToBottom(view)
  let forceAgyRedraw = false
  if (!view.logRestoreStarted && view.record.kind === 'agy' && view.record.status === 'running') {
    view.logRestoreStarted = true
    view.logRestored = true
    if (view.freshlyCreated) {
      // Fresh AGY launch in this window: flush its startup ANSI modes (such as
      // alt-screen & bracketed paste) and initial frame rather than dropping them.
      const pending = view.pendingData.splice(0)
      view.pendingDataChars = 0
      for (const chunk of pending) {
        trackBracketedPasteMode(view.record, chunk.data)
        view.terminal.write(chunk.data)
      }
      if (pending.length === 0) {
        syncXtermAltScreenMode(view)
        syncXtermBracketedPasteMode(view)
      }
    } else {
      // Re-attaching to an already-running AGY PTY (e.g. after frontend reload):
      // restore alt-screen & paste modes and force a SIGWINCH repaint so AGY
      // redraws cleanly at the visible dimensions even when cols/rows match.
      for (const chunk of view.pendingData) trackBracketedPasteMode(view.record, chunk.data)
      view.awaitingRedraw = true
      view.pendingData = []
      view.pendingDataChars = 0
      syncXtermAltScreenMode(view)
      syncXtermBracketedPasteMode(view)
      forceAgyRedraw = true
    }
    renderTerminalStatus()
  }
  if (view.record.status === 'running' && (sizeChanged || forceAgyRedraw)) {
    const sentSize = { ...fitted }
    view.lastPtySize = sentSize
    void window.gogoagent.terminals.resize(
      view.record.id,
      fitted.cols,
      fitted.rows,
      forceAgyRedraw ? { forceRedraw: true } : undefined,
    ).catch(() => {
      if (view.lastPtySize === sentSize) view.lastPtySize = undefined
    })
  }
  // Cursor-addressed agents such as AGY must be replayed at the visible size.
  // xterm cannot reliably reflow a full-screen transcript written at 80x24
  // while its pane was hidden.
  if (!view.logRestoreStarted) {
    view.logRestoreStarted = true
    void restoreTerminalLog(view)
  }
}

function scheduleTerminalFit(view?: TerminalView) {
  const generation = ++terminalFitGeneration
  if (terminalFitFrame !== null) window.cancelAnimationFrame(terminalFitFrame)
  terminalFitFrame = window.requestAnimationFrame(() => {
    if (generation !== terminalFitGeneration) return
    terminalFitFrame = null
    const target = view ?? (activeTerminalId ? terminalViews.get(activeTerminalId) : undefined)
    fitTerminalView(target)
    if (target) {
      for (const delay of TERMINAL_REFIT_DELAYS_MS) {
        window.setTimeout(() => {
          if (generation !== terminalFitGeneration) return
          if (terminalViews.get(target.record.id) !== target || target.record.id !== activeTerminalId) return
          fitTerminalView(target)
        }, delay)
      }
    }
  })
}

async function restoreTerminalLog(view: TerminalView) {
  let replayBytes = 0
  try {
    const replay = await window.gogoagent.terminals.readLog(view.record.id)
    if (terminalViews.get(view.record.id) !== view) return
    replayBytes = replay.bytes
    view.record.logBytes = replay.bytes
    if (replay.logPath) view.record.logPath = replay.logPath
    if (replay.truncated) {
      view.terminal.write('\x1b[90m[older terminal log omitted from replay]\x1b[0m\r\n')
      syncXtermBracketedPasteMode(view)
    }
    if (replay.data) {
      trackBracketedPasteMode(view.record, replay.data)
      view.terminal.write(replay.data)
      if (updateTerminalNeedsInputSuppression(view, replay.data)) {
        projects = sortProjectsByActivity(projects)
        renderProjectsList()
      }
    } else {
      view.terminal.write(`\x1b[90mgogoagent terminal · ${view.record.cwd}\x1b[0m\r\n`)
    }
  } catch (error) {
    if (terminalViews.get(view.record.id) !== view) return
    view.record.logError = (error as Error).message
    view.terminal.write(`\x1b[90mgogoagent terminal · ${view.record.cwd}\x1b[0m\r\n`)
    view.terminal.write(`\x1b[90m[terminal log replay failed: ${(error as Error).message}]\x1b[0m\r\n`)
    syncXtermBracketedPasteMode(view)
  } finally {
    if (terminalViews.get(view.record.id) !== view) return
    view.logRestored = true
    const pending = view.pendingData.splice(0)
    view.pendingDataChars = 0
    for (const entry of pending) {
      if (entry.logBytes === undefined || entry.logBytes > replayBytes) {
        trackBracketedPasteMode(view.record, entry.data)
        view.terminal.write(entry.data)
      }
    }
    scrollTerminalToBottom(view, { settle: true })
    renderTerminalTabs()
  }
}

function ensureTerminalView(record: TerminalSessionRecord, options: { freshlyCreated?: boolean } = {}) {
  const existing = terminalViews.get(record.id)
  if (existing) {
    existing.record = record
    if (options.freshlyCreated && !existing.logRestoreStarted) existing.freshlyCreated = true
    renderTerminalTabs()
    return existing
  }

  const terminal = new window.Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    convertEol: false,
    fontFamily: TERMINAL_FONT_FAMILY,
    fontSize: TERMINAL_FONT_SIZE,
    lineHeight: TERMINAL_LINE_HEIGHT,
    scrollback: 5000,
    theme: {
      background: getComputedStyle(terminalHost).backgroundColor,
      foreground: '#dbe0ea',
      cursor: '#77a1ff',
      selectionBackground: '#2d406f',
      scrollbarSliderBackground: 'rgba(152,166,195,0.62)',
      scrollbarSliderHoverBackground: 'rgba(201,209,222,0.78)',
      scrollbarSliderActiveBackground: 'rgba(201,209,222,0.92)',
    },
  })
  const element = document.createElement('div')
  element.className = 'terminal-pane hidden'
  element.dataset.terminalId = record.id
  terminalHost.appendChild(element)
  const fitAddon = createTerminalFitAddon(terminal)
  const unicode11Addon = createTerminalUnicode11Addon(terminal)
  terminal.open(element)
  const onDataDisposable = terminal.onData((data) => {
    const view = terminalViews.get(record.id)
    if (view) recordTerminalInput(view, data)
  })
  const linkProviderDisposable = registerTerminalFileLinkProvider(terminal, record.id)
  const isMac = /mac/i.test(navigator.platform || navigator.userAgent)
  terminal.attachCustomKeyEventHandler?.((event) => {
    if (event.type !== 'keydown') return true
    if (event.altKey) return true
    const key = event.key.toLowerCase()
    const modifier = event.ctrlKey || event.metaKey
    const view = terminalViews.get(record.id)
    if (!modifier || !view) return true
    if (event.shiftKey && (key === 'n' || key === 'p' || key === 'l' || key === 'b' || key === 'j')) {
      return false
    }
    // Prevent accidental Ctrl+S (XOFF) from freezing PTY output via legacy flow control.
    if (event.ctrlKey && !event.metaKey && !event.shiftKey && key === 's') {
      event.preventDefault()
      return false
    }
    const copyPasteModifier = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
    if (copyPasteModifier && key === 'c' && copyTerminalSelection(view)) {
      event.preventDefault()
      return false
    }
    if (copyPasteModifier && key === 'v' && pasteClipboardIntoTerminal(view)) {
      event.preventDefault()
      return false
    }
    return true
  })

  const view: TerminalView = {
    record,
    terminal,
    fitAddon,
    unicode11Addon,
    onDataDisposable,
    linkProviderDisposable,
    element,
    freshlyCreated: options.freshlyCreated === true,
    logRestoreStarted: false,
    logRestored: false,
    pendingData: [],
    pendingDataChars: 0,
    pendingWrites: [],
    writeFrame: null,
    scrollGeneration: 0,
  }
  terminalViews.set(record.id, view)
  renderTerminalTabs()
  return view
}

function selectTerminal(id: string | null, options: { jumpToPrompt?: boolean } = {}) {
  if (id && currentDetail) setWorkstreamView('terminal')
  activeTerminalId = id
  const view = id ? terminalViews.get(id) : undefined
  const workstreamId = view?.record.workstreamId
  if (workstreamId && lastViewedTerminalIdsByWorkstream.get(workstreamId) !== view.record.id) {
    lastViewedTerminalIdsByWorkstream.set(workstreamId, view.record.id)
    saveStringRecord(LAST_VIEWED_TERMINALS_STORAGE_KEY, lastViewedTerminalIdsByWorkstream)
  }
  if (workstreamId && workstreamId === selectedProjectId) {
    markWorkstreamViewedIfNeeded(workstreamId, id)
  }
  for (const view of terminalViews.values()) {
    view.element.classList.toggle('hidden', view.record.id !== id)
  }
  renderTerminalTabs()
  if (view) {
    if (options.jumpToPrompt || isTerminalNearBottom(view)) settleTerminalAtBottom(view, { reveal: true, focus: true })
    else focusTerminalWithoutPageScroll(view)
  }
}

function renderTerminalTabs(options: { fit?: boolean } = {}) {
  const terminals = terminalChoices()
  terminalEmpty.classList.toggle('hidden', terminals.length > 0)
  terminalHost.classList.toggle('hidden', terminals.length === 0)

  if (!terminals.length) {
    terminalTabs.replaceChildren()
    activeTerminalId = null
    syncActiveTerminalWebgl(undefined)
    renderTerminalStatus()
    if (currentDetail) renderWorkstreamDigest(currentDetail)
    renderWorkstreamLaunchLabels(currentDetail)
    return
  }

  const rememberedTerminalId = selectedProjectId
    ? lastViewedTerminalIdsByWorkstream.get(selectedProjectId)
    : undefined
  const rememberedTerminal = rememberedTerminalId
    ? terminals.find(({ view }) => view.record.id === rememberedTerminalId)
    : undefined
  if (rememberedTerminal) {
    activeTerminalId = rememberedTerminal.view.record.id
  } else if (!activeTerminalId || !terminals.some(({ view }) => view.record.id === activeTerminalId)) {
    activeTerminalId = (terminals.find(({ view }) => terminalNeedsInput(view)) ?? terminals[terminals.length - 1]).view.record.id
  }

  // Keep the menu trigger and keyboard focus in place during live status updates.
  const buttons = terminalTabs.querySelectorAll<HTMLButtonElement>('.terminal-tab')
  const changed = terminalToolsToggle.dataset.forTerminal !== activeTerminalId
  if (changed) terminalTools.hidePopover()
  terminals.forEach(({ view, title, status }, index) => {
    const id = view.record.id
    const selected = id === activeTerminalId
    let button = buttons[index]
    if (!button) {
      button = document.createElement('button')
      button.type = 'button'
      button.className = 'terminal-tab'
      button.addEventListener('click', () => selectTerminal(button.dataset.terminalId ?? null))
      terminalTabs.append(button)
    }
    button.dataset.terminalId = id
    button.classList.toggle('selected', selected)
    button.setAttribute('aria-pressed', String(selected))
    button.title = [view.record.title, status].filter(Boolean).join(' · ')
    const icon = terminalNeedsInput(view)
      ? '<span class="inline-icon terminal-waiting"><small>needs input</small></span>'
      : iconMarkup(terminalKindIcon(view.record.kind), 'inline-icon')
    button.innerHTML = icon + `<span class="terminal-tab-title">${esc(title)}</span>`
      + (view.record.status === 'exited' ? `<small>${esc(status)}</small>` : '')
    if (selected) {
      terminalToolsToggle.dataset.forTerminal = id
      terminalToolsToggle.setAttribute('aria-label', `Actions for ${title}`)
      if (button.nextElementSibling !== terminalToolsToggle) button.after(terminalToolsToggle)
    }
  })
  for (let i = terminals.length; i < buttons.length; i++) buttons[i].remove()
  if (changed && terminals.length > 1) terminalToolsToggle.scrollIntoView({ block: 'nearest', inline: 'nearest' })

  for (const view of terminalViews.values()) {
    view.element.classList.toggle('hidden', view.record.id !== activeTerminalId)
  }
  if (activeTerminalId && options.fit !== false) {
    const view = terminalViews.get(activeTerminalId)
    scheduleTerminalFit(view)
    if (view && isTerminalNearBottom(view)) settleTerminalAtBottom(view)
  }
  renderTerminalStatus()
  if (currentDetail) renderWorkstreamDigest(currentDetail)
  renderWorkstreamLaunchLabels(currentDetail)
}

function renderTerminalLogStatus(view: TerminalView) {
  const { cwd, contextStatus, logError, logPath, logBytes } = view.record
  const root = currentDetail?.project.repoRoot ?? terminalOnlyCwd
  const status = [
    logError && `Log error: ${logError}`,
    view.awaitingRedraw && 'Waiting for Antigravity to redraw',
    contextStatus === 'waiting' && 'Waiting for a prompt to paste context',
    contextStatus === 'pasted' && 'Context pasted for review',
    contextStatus === 'sent' && 'Task includes shared findings',
    contextStatus === 'skipped' && 'Context not pasted',
    root && cwd !== root && compactPath(cwd),
  ].filter(Boolean).join(' · ')
  if (terminalStatus.textContent !== status) terminalStatus.textContent = status
  const noLog = !logPath || !logBytes
  terminalCopyLogButton.classList.toggle('hidden', noLog)
  const canPaste = currentDetail && view.record.status === 'running' && view.record.kind !== 'shell' &&
    !view.record.needsInput && view.record.bracketedPasteMode !== false
  terminalPasteContextButton.classList.toggle('hidden', !canPaste)
}

let terminalLogFrame: number | undefined
function scheduleTerminalLogStatus(view: TerminalView) {
  if (view.record.id !== activeTerminalId || terminalLogFrame !== undefined) return
  terminalLogFrame = requestAnimationFrame(() => {
    terminalLogFrame = undefined
    const active = activeTerminalId ? terminalViews.get(activeTerminalId) : undefined
    if (active) renderTerminalLogStatus(active)
  })
}

let terminalEndArmedId: string | null = null
let terminalEndArmedTimer: number | null = null

function clearTerminalEndArm() {
  terminalEndArmedId = null
  if (terminalEndArmedTimer !== null) {
    window.clearTimeout(terminalEndArmedTimer)
    terminalEndArmedTimer = null
  }
}

function renderTerminalStatus() {
  const view = activeTerminalId ? terminalViews.get(activeTerminalId) : undefined
  if (!view || view.record.id !== terminalEndArmedId || view.record.status !== 'running') {
    clearTerminalEndArm()
  }
  terminalCloseButton.classList.toggle('hidden', !view)
  if (!view) {
    terminalTools.hidePopover()
    delete terminalToolsToggle.dataset.forTerminal
    terminalStatus.textContent = ''
    terminalCloseButton.disabled = true
    terminalCloseButton.classList.remove('danger-button', 'confirming')
    terminalCloseButton.innerHTML = buttonContent('x', 'Close')
    return
  }

  renderTerminalLogStatus(view)
  const isRunning = view.record.status === 'running'
  const isArmed = isRunning && terminalEndArmedId === view.record.id
  terminalCloseButton.disabled = false
  terminalCloseButton.classList.toggle('danger-button', isRunning)
  terminalCloseButton.classList.toggle('confirming', isArmed)
  terminalCloseButton.innerHTML = buttonContent(
    isRunning ? 'square' : 'x',
    isArmed ? 'Confirm end?' : isRunning ? 'End terminal' : 'Close tab',
  )
  terminalCloseButton.title = isRunning
    ? isArmed
      ? `Click again to terminate the running ${terminalLabel(view.record.kind)} process and close this tab.`
      : view.record.kind === 'shell'
        ? 'Terminate this shell process and close the terminal tab (requires confirmation).'
        : `Terminate the running ${terminalLabel(view.record.kind)} process and close the terminal tab (requires confirmation).`
    : view.record.userInteracted
      ? 'Close this terminal tab after saving its log metadata.'
      : 'Close this draft terminal tab. It will not be indexed unless it had user input.'
}

async function openTerminalWorkstream(record: TerminalSessionRecord) {
  const view = ensureTerminalView(record)
  if (!record.workstreamId) {
    showDraftWorkstream(view)
    selectTerminal(record.id)
    return
  }

  if (currentDetail?.project.id === record.workstreamId) {
    selectTerminal(record.id)
    return
  }
  const version = projectSelectionVersion
  if (!projects.some((project) => project.id === record.workstreamId)) await loadAllProjects({ preserveActiveDetail: true })
  if (version !== projectSelectionVersion) return
  if (projects.some((project) => project.id === record.workstreamId)) {
    await selectProject(record.workstreamId, 'terminal')
    if (selectedProjectId !== record.workstreamId) return
  } else {
    showDraftWorkstream(view)
  }
  selectTerminal(record.id)
}

async function activateOrCreateAgentTerminal(kind: AgentTerminalKind) {
  const running = currentDetail ? runningWorkstreamAgentTerminal(kind) : undefined
  if (running) {
    selectTerminal(running.record.id)
    return
  }
  await createTerminal(kind)
}

function continuationRepositoryMessage(review: ContinuationReview) {
  const { repository, detail } = review
  if (!repository.isRepository) {
    return { warning: false, text: '' }
  }
  const warnings: string[] = []
  if (detail.project.branch && repository.branch && detail.project.branch !== repository.branch) {
    warnings.push(`workstream branch is ${detail.project.branch}, but the repo is on ${repository.branch}`)
  }
  if (repository.changedFileCount > 0) {
    warnings.push(`${repository.changedFileCount} uncommitted file${repository.changedFileCount === 1 ? '' : 's'}`)
  }
  const previousFingerprint = lastContinuationRepositories.get(detail.project.id)
  if (previousFingerprint && repository.fingerprint && previousFingerprint !== repository.fingerprint) {
    warnings.push('repo state changed since gogoagent last prepared a continuation on this device')
  }
  return {
    warning: warnings.length > 0,
    text: warnings.length ? `${repository.summary}. Check before continuing: ${warnings.join('; ')}.` : `Repository ready: ${repository.summary}.`,
  }
}

function rememberContinuationRepository(detail: ProjectDetail, repository: RepositoryState) {
  if (!repository.fingerprint) return
  lastContinuationRepositories.set(detail.project.id, repository.fingerprint)
  saveStringRecord(LAST_CONTINUATION_REPOSITORIES_STORAGE_KEY, lastContinuationRepositories)
}

function reviewContinuation(
  review: ContinuationReview,
  mode: 'launch' | 'paste' = 'launch',
): Promise<ContinuationResult> {
  if (continuationDialog.open) {
    return Promise.resolve({ decision: 'cancel' })
  }
  const label = terminalLabel(review.targetKind)
  const repositoryMessage = continuationRepositoryMessage(review)
  continuationTitle.textContent = mode === 'paste' ? `Review context for ${label}` : `Start ${label}`
  continuationMeta.textContent = [
    review.detail.project.name,
    compactPath(review.cwd),
  ].filter(Boolean).join(' · ')
  continuationRepositoryState.textContent = repositoryMessage.text
  continuationRepositoryState.classList.toggle('hidden', !repositoryMessage.text)
  continuationRepositoryState.classList.toggle('warning', repositoryMessage.warning)
  continuationContext.value = review.context ?? ''
  continuationContextLabel.classList.toggle('hidden', !review.context)
  continuationSecondaryButton.classList.toggle('hidden', !review.context || (mode === 'paste' && !review.supportsDraft))
  continuationSecondaryButton.textContent = mode === 'paste' ? 'Copy instead' : 'Start without context'
  continuationPrimaryButton.textContent = mode === 'paste'
    ? `Paste into ${label}`
    : review.context ? `Start ${label} and paste context` : `Start ${label}`
  if (review.context && !review.supportsDraft) {
    continuationPrimaryButton.textContent = mode === 'paste' ? 'Copy context' : `Copy context and start ${label}`
  }

  return new Promise((resolve) => {
    let settled = false
    const finish = (decision: ContinuationDecision) => {
      if (settled) return
      settled = true
      continuationCancelButton.onclick = null
      continuationSecondaryButton.onclick = null
      continuationPrimaryButton.onclick = null
      continuationDialog.removeEventListener('close', closed)
      if (continuationDialog.open) continuationDialog.close()
      resolve({ decision, context: continuationContext.value.trim() || undefined })
    }
    const closed = () => finish('cancel')
    continuationCancelButton.onclick = () => finish('cancel')
    continuationSecondaryButton.onclick = () => finish(mode === 'paste' ? 'copy' : 'without-context')
    continuationPrimaryButton.onclick = () => finish(review.supportsDraft ? 'with-context' : 'copy')
    continuationDialog.addEventListener('close', closed)
    if (!continuationDialog.open) continuationDialog.showModal()
    window.setTimeout(() => (review.context ? continuationContext : continuationPrimaryButton).focus(), 0)
  })
}

async function prepareContinuation(
  detail: ProjectDetail,
  targetKind: AgentTerminalKind,
  contextKind: 'resume' | 'bridge' | null,
  cwd = detail.project.repoRoot,
) {
  const scoped = cwd === detail.project.repoRoot && detail.sessions.every(session => session.cwd === cwd)
    ? detail : { ...detail, project: { ...detail.project, repoRoot: cwd }, sessions: detail.sessions.filter(session => session.cwd === cwd) }
  const [repository, directory, workstreamContext] = await Promise.all([
    window.gogoagent.files.inspectRepository(cwd),
    readDirectoryContext(cwd),
    contextKind === 'bridge'
      ? buildBridgeContext(scoped, targetKind)
      : contextKind === 'resume'
        ? buildResumeContext(scoped)
        : Promise.resolve(undefined),
  ])
  const context = [directory?.prompt, workstreamContext].filter(Boolean).join('\n\n') || undefined
  return { detail, targetKind, context, repository, cwd, supportsDraft: !!directory } satisfies ContinuationReview
}

const pendingNativeResumes = new Set<string>()

async function createTerminal(kind: TerminalKind, selectedNativeSessionId?: string) {
  if (!canLaunch(kind)) return null
  const label = terminalLabel(kind)
  if (selectedNativeSessionId && !currentDetail) return null
  if (!currentDetail) {
    const activeView = activeTerminalId ? terminalViews.get(activeTerminalId) : undefined
    const cwd = activeView?.record.cwd ?? terminalOnlyCwd ?? globalCwdInput.value.trim()
    try {
      terminalStatus.textContent = `Starting ${label}...`
      const size = preferredTerminalSize()
      const record = await window.gogoagent.terminals.create({
        kind,
        cwd: cwd || undefined,
        title: `${label} · ${cwd ? pathBasename(cwd) : 'Home'}`,
        cols: size.cols,
        rows: size.rows,
      })
      await openTerminalWorkstream(record)
      globalLaunchStatus.textContent = `Started ${label} in ${record.cwd}.`
      return record
    } catch (error) {
      terminalStatus.textContent = `Launch failed: ${(error as Error).message}`
      globalLaunchStatus.textContent = `Launch failed: ${(error as Error).message}`
      return null
    }
  }

  let pendingResumeId: string | undefined
  try {
    const detailAtLaunch = currentDetail
    const resumeSession = kind === 'shell' ? undefined : selectedNativeSessionId
      ? detailAtLaunch.sessions.find(session => session.id === selectedNativeSessionId && nativeResumeKind(session) === kind)
      : savedConversations(detailAtLaunch).find(c => c.kind === kind)?.session
    if (selectedNativeSessionId && !resumeSession) {
      terminalStatus.textContent = 'That session is no longer in this workstream. Refresh and try again.'
      return null
    }
    const resumeSessionId = resumeSession?.id
    const alreadyRunning = resumeSessionId
      ? [...terminalViews.values()].find((view) => (
        view.record.kind === kind && view.record.resumeSessionId === resumeSessionId && view.record.status === 'running'
      ))
      : undefined
    if (alreadyRunning) {
      await openTerminalWorkstream(alreadyRunning.record)
      return alreadyRunning.record
    }
    let reviewedContext: string | undefined
    let repository: RepositoryState | undefined
    if (resumeSessionId) {
      // Native resume restores its own history. Extra context is opt-in via Paste context.
      if (pendingNativeResumes.has(resumeSessionId)) return null
      pendingNativeResumes.add(resumeSessionId)
      pendingResumeId = resumeSessionId
    } else if (kind !== 'shell') {
      const launchContextKind = kind !== 'agy' && primaryWorkstreamAgent(detailAtLaunch) === kind
        ? 'resume'
        : hasAllowedCrossAgentContext(detailAtLaunch, kind) ? 'bridge' : null
      terminalStatus.textContent = 'Preparing continuation review...'
      const review = await prepareContinuation(detailAtLaunch, kind, launchContextKind)
      if (selectedProjectId !== detailAtLaunch.project.id) return null
      repository = review.repository
      if (review.repository.isRepository || review.context) {
        const result = await reviewContinuation(review)
        if (result.decision === 'cancel') {
          terminalStatus.textContent = 'Continuation canceled.'
          return null
        }
        if (result.decision === 'with-context') reviewedContext = result.context
        if (result.decision === 'copy' && result.context) await copyText(result.context)
      }
    }
    terminalStatus.textContent = `${resumeSessionId ? 'Resuming' : 'Starting'} ${label}...`
    const size = preferredTerminalSize()
    const record = await window.gogoagent.terminals.create({
      kind,
      cwd: resumeSession?.cwd ?? detailAtLaunch.project.repoRoot,
      workstreamId: detailAtLaunch.project.id,
      gitBranch: detailAtLaunch.project.branch,
      directoryContextReviewed: true,
      reviewedContext,
      resumeSessionId,
      title: `${label} · ${detailAtLaunch.project.name}`,
      cols: size.cols,
      rows: size.rows,
    })
    ensureTerminalView(record, { freshlyCreated: true })
    if (selectedProjectId === detailAtLaunch.project.id) selectTerminal(record.id)
    if (repository) rememberContinuationRepository(detailAtLaunch, repository)
    if (reviewedContext && !record.contextStatus) {
      setAppNotice('The connected sidecar did not queue the context. Use Paste context when the agent is ready.', { tone: 'info' })
    }
    return record
  } catch (error) {
    terminalStatus.textContent = `Launch failed: ${(error as Error).message}`
    return null
  } finally {
    if (pendingResumeId) pendingNativeResumes.delete(pendingResumeId)
  }
}

function showDraftWorkstream(view?: TerminalView) {
  closeTerminalMenus()
  rememberViewScroll()
  projectSelectionVersion++
  detailRoot.classList.remove('awaiting-detail')
  appShell.classList.add('detail-selected')
  appShell.classList.remove('sidebar-open', 'terminal-focused')
  setKnowledgeOpen(false)
  const cwd = view?.record.cwd ?? globalCwdInput.value.trim()
  if (view) terminalOnlyCwd = view.record.cwd
  else terminalOnlyCwd = null
  selectedProjectId = null
  currentDetail = null
  changeVisit = null
  changeSessionDigest = { hasMessages: false }
  changeSessionCount = 0
  resetReaderViewState()
  renderReadingList()
  renderReaderNotes()
  renderRecentReadableFiles()
  activeTerminalId = view?.record.id ?? null
  setRenameEditing(false)
  renameStatus.textContent = ''
  renderProjectsList()
  detailEmpty.classList.add('hidden')
  detailRoot.classList.remove('hidden')
  detailRoot.classList.add('terminal-only')
  detailRoot.dataset.view = 'terminal'
  detailRoot.classList.remove('terminal-focus')
  detailSubtitle.textContent = 'Draft workstream'
  detailTitle.toggleAttribute('disabled', true)
  detailTitle.textContent = view?.record.title ?? (cwd ? pathBasename(cwd) || cwd : 'New workstream')
  detailMeta.textContent = view
    ? `${compactPath(view.record.cwd)} · not saved yet`
    : `${cwd ? compactPath(cwd) : 'Default directory'} · not saved yet`
  detailMeta.title = view?.record.cwd ?? cwd
  hudController?.updateState(null)
  updateTerminalEditorVisibility(null)
  renderWorkstreamLaunchLabels(null)
  renderTerminalFocusButton(null)
  refineStatus.textContent = ''
  renderTerminalTabs()
  if (view) scheduleTerminalFit(view)
  updateTimelineControls()
  updateGlobalLaunchControls()
}

function clearDirectorySuggestions() {
  cwdCompletionRequest += 1
  if (cwdCompletionTimer !== null) {
    window.clearTimeout(cwdCompletionTimer)
    cwdCompletionTimer = null
  }
  cwdCompletionState = null
  globalCwdSuggestions.innerHTML = ''
  globalCwdSuggestions.classList.add('hidden')
  globalCwdInput.setAttribute('aria-expanded', 'false')
  globalCwdInput.removeAttribute('aria-activedescendant')
}

function renderDirectorySuggestions() {
  const state = cwdCompletionState
  if (!state?.completions.length) {
    clearDirectorySuggestions()
    return
  }

  const heading = state.kind === 'recent' ? 'Recent directories' : 'Matching directories'
  globalCwdSuggestions.innerHTML = [
    `<div class="directory-suggestion-heading" role="presentation">${heading}</div>`,
    ...state.completions.map((completion, index) => `
      <button
        id="global-cwd-suggestion-${index}"
        class="directory-suggestion${index === state.index ? ' active' : ''}"
        type="button"
        role="option"
        aria-selected="${index === state.index ? 'true' : 'false'}"
        data-directory-index="${index}"
        title="${esc(completion)}"
      >${esc(compactPath(completion))}</button>
    `),
  ].join('')
  globalCwdSuggestions.classList.remove('hidden')
  globalCwdInput.setAttribute('aria-expanded', 'true')
  if (state.index >= 0) {
    globalCwdInput.setAttribute('aria-activedescendant', `global-cwd-suggestion-${state.index}`)
  } else {
    globalCwdInput.removeAttribute('aria-activedescendant')
  }

  globalCwdSuggestions.querySelectorAll<HTMLButtonElement>('.directory-suggestion').forEach((button) => {
    button.addEventListener('pointerdown', (event) => event.preventDefault())
    button.addEventListener('click', () => acceptDirectorySuggestion(Number(button.dataset.directoryIndex)))
  })
}

function showRecentDirectorySuggestions() {
  const completions = readRecentDirectories()
  if (!completions.length) {
    clearDirectorySuggestions()
    return
  }
  cwdCompletionState = {
    completions,
    index: -1,
    kind: 'recent',
  }
  renderDirectorySuggestions()
}

async function refreshDirectorySuggestions() {
  const source = globalCwdInput.value
  if (!source.trim()) {
    showRecentDirectorySuggestions()
    return
  }

  const requestId = ++cwdCompletionRequest
  try {
    const response = await window.gogoagent.files.completeDirectory(source)
    if (requestId !== cwdCompletionRequest || globalCwdInput.value !== source) return
    const completions = [...new Set(response.completions)].filter(Boolean).slice(0, 12)
    if (!completions.length) {
      clearDirectorySuggestions()
      return
    }
    cwdCompletionState = { completions, index: -1, kind: 'matches' }
    renderDirectorySuggestions()
  } catch {
    if (requestId === cwdCompletionRequest) clearDirectorySuggestions()
  }
}

function scheduleDirectorySuggestions() {
  if (cwdCompletionTimer !== null) window.clearTimeout(cwdCompletionTimer)
  cwdCompletionTimer = window.setTimeout(() => {
    cwdCompletionTimer = null
    void refreshDirectorySuggestions()
  }, 140)
}

function moveDirectorySuggestion(delta: number) {
  const state = cwdCompletionState
  if (!state?.completions.length) return false
  state.index = state.index < 0
    ? delta > 0 ? 0 : state.completions.length - 1
    : (state.index + delta + state.completions.length) % state.completions.length
  renderDirectorySuggestions()
  globalCwdSuggestions.querySelector<HTMLElement>(`#global-cwd-suggestion-${state.index}`)?.scrollIntoView({ block: 'nearest' })
  return true
}

function acceptDirectorySuggestion(index = cwdCompletionState?.index ?? -1) {
  const state = cwdCompletionState
  if (!state?.completions.length) return false
  const selectedIndex = index >= 0 ? index : 0
  const completion = state.completions[selectedIndex]
  if (!completion) return false
  globalCwdInput.value = completion
  refreshLaunchPreview()
  globalCwdInput.setAttribute('aria-invalid', 'false')
  clearDirectorySuggestions()
  globalLaunchStatus.textContent = 'Directory selected. Choose a tool, then start.'
  return true
}

function useCurrentProjectForGlobalLaunch() {
  if (!currentDetail) return
  globalCwdInput.value = currentDetail.project.repoRoot
  refreshLaunchPreview()
  localStorage.setItem(GLOBAL_CWD_STORAGE_KEY, currentDetail.project.repoRoot)
  globalCwdInput.setAttribute('aria-invalid', 'false')
  clearDirectorySuggestions()
  globalLaunchStatus.textContent = 'Using the selected workstream repo. Choose a tool, then start.'
}

async function browseForGlobalDirectory() {
  try {
    let defaultPath: string | undefined
    const input = globalCwdInput.value.trim()
    if (input) {
      const inspected = await window.gogoagent.files.inspectDirectory(input)
      if (inspected.exists && inspected.isDirectory) defaultPath = inspected.path
    }
    defaultPath ??= currentDetail?.project.repoRoot

    const selected = await window.gogoagent.files.selectDirectory(defaultPath)
    if (!selected) return
    globalCwdInput.value = selected
    refreshLaunchPreview()
    globalCwdInput.setAttribute('aria-invalid', 'false')
    localStorage.setItem(GLOBAL_CWD_STORAGE_KEY, selected)
    clearDirectorySuggestions()
    globalLaunchStatus.textContent = 'Directory selected. Choose a tool, then start.'
  } catch (error) {
    globalLaunchStatus.textContent = `Could not open folder picker: ${(error as Error).message}`
  }
}

async function startGlobalWorkstream() {
  if (globalLaunchInFlight || newWorkstreamButton.disabled) return
  const kind = selectedGlobalLaunchKind()
  const label = terminalLabel(kind)
  globalLaunchInFlight = true
  updateGlobalLaunchControls()
  clearDirectorySuggestions()
  globalCwdInput.setAttribute('aria-invalid', 'false')
  globalLaunchStatus.textContent = 'Checking directory...'

  try {
    const inspected = await window.gogoagent.files.inspectDirectory(globalCwdInput.value)
    if (inspected.error) {
      globalCwdInput.setAttribute('aria-invalid', 'true')
      globalLaunchStatus.textContent = `Cannot use directory: ${inspected.error}`
      globalCwdInput.focus()
      return
    }
    if (!inspected.exists) {
      globalCwdInput.setAttribute('aria-invalid', 'true')
      globalLaunchStatus.textContent = `Directory not found: ${inspected.path}`
      globalCwdInput.focus()
      return
    }
    if (!inspected.isDirectory) {
      globalCwdInput.setAttribute('aria-invalid', 'true')
      globalLaunchStatus.textContent = `Not a directory: ${inspected.path}`
      globalCwdInput.focus()
      return
    }
    globalCwdInput.value = inspected.path
    if (kind !== 'shell' && globalTask.value.trim() && !await readDirectoryContext(inspected.path)) {
      globalLaunchStatus.textContent = 'Update the connected sidecar before sending a task, or start a blank agent.'
      return
    }
    localStorage.setItem(GLOBAL_CWD_STORAGE_KEY, inspected.path)
    globalLaunchStatus.textContent = `Starting ${label} in ${inspected.path}...`
    const record = await window.gogoagent.terminals.create({
      kind, cwd: inspected.path, ...preferredTerminalSize(),
      task: kind === 'shell' ? undefined : globalTask.value.trim(),
      branchFrom: branchParent?.id,
      handoff: branchParent ? launchHandoff.value.trim() : undefined,
      title: `${label} · ${pathBasename(inspected.path)}`,
    })
    rememberDirectory(record.cwd)
    setLauncherOpen(false)
    if (related && related.directory !== record.cwd) clearRelated()
    if (showArchivedWorkstreams) await toggleArchivedWorkstreams()
    await openTerminalWorkstream(record)
  } catch (error) {
    globalCwdInput.setAttribute('aria-invalid', 'true')
    globalLaunchStatus.textContent = `Could not start ${label}: ${(error as Error).message}`
  } finally {
    globalLaunchInFlight = false
    updateGlobalLaunchControls()
    if (globalCwdInput.getAttribute('aria-invalid') === 'true') globalCwdInput.focus()
  }
}

function disposeTerminalView(id: string) {
  const view = terminalViews.get(id)
  if (!view) return false
  const workstreamId = view.record.workstreamId
  if (view.writeFrame !== null) {
    window.cancelAnimationFrame(view.writeFrame)
    view.writeFrame = null
  }
  try {
    view.onDataDisposable?.dispose()
  } catch {
    // Ignore disposal errors from already-torn-down terminals.
  }
  try {
    view.linkProviderDisposable?.dispose()
  } catch {
    // Ignore disposal errors from already-torn-down link providers.
  }
  detachTerminalWebglAddon(view, false)
  try {
    view.unicode11Addon?.dispose()
  } catch {
    // Ignore disposal errors from already-torn-down unicode addons.
  }
  try {
    view.fitAddon?.dispose()
  } catch {
    // Ignore disposal errors from already-torn-down fit addons.
  }
  try {
    view.terminal.dispose?.()
  } catch {
    // Ignore disposal errors from already-torn-down terminals.
  }
  view.element.remove()
  terminalViews.delete(id)
  if (workstreamId && liveSince.has(workstreamId) && ![...terminalViews.values()].some(other =>
    other.record.workstreamId === workstreamId && other.record.status === 'running')) {
    liveSince.delete(workstreamId)
  }
  if (workstreamId && lastViewedTerminalIdsByWorkstream.get(workstreamId) === id) {
    lastViewedTerminalIdsByWorkstream.delete(workstreamId)
    saveStringRecord(LAST_VIEWED_TERMINALS_STORAGE_KEY, lastViewedTerminalIdsByWorkstream)
  }
  if (activeTerminalId === id) activeTerminalId = null
  return true
}

async function closeActiveTerminal() {
  const terminalId = activeTerminalId
  if (!terminalId) return
  const view = terminalViews.get(terminalId)
  if (view?.record.status === 'running' && terminalEndArmedId !== terminalId) {
    clearTerminalEndArm()
    terminalEndArmedId = terminalId
    terminalEndArmedTimer = window.setTimeout(() => {
      clearTerminalEndArm()
      renderTerminalStatus()
    }, 4000)
    renderTerminalStatus()
    return
  }
  clearTerminalEndArm()
  terminalTools.hidePopover()
  terminalCloseButton.disabled = true
  terminalStatus.textContent = view?.record.status === 'running'
    ? `Ending ${terminalLabel(view.record.kind)}...`
    : 'Closing terminal...'
  try {
    await window.gogoagent.terminals.close(terminalId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('404')) {
      disposeTerminalView(terminalId)
      renderTerminalTabs()
      renderProjectsList()
      return
    }
    renderTerminalStatus()
    terminalStatus.textContent = `Could not close terminal: ${message}`
  }
}

async function copyActiveTerminalLog() {
  if (!activeTerminalId) return
  try {
    const replay = await window.gogoagent.terminals.readLog(activeTerminalId)
    const body = stripAnsi(replay.data)
    const text = [
      replay.truncated ? `[Earlier terminal output omitted; copied tail of ${fmtBytes(replay.bytes)} terminal log.]` : undefined,
      body || '[Terminal log is empty.]',
    ].filter((line): line is string => line !== undefined).join('\n')
    await copyText(text)
    flashButton(terminalCopyLogButton, 'Copied')
  } catch (error) {
    terminalStatus.textContent = `Log copy failed: ${(error as Error).message}`
    flashButton(terminalCopyLogButton, 'Failed')
  }
}

function terminalPastePayload(text: string) {
  const sanitized = text.replace(/\x1b\[20[01]~/g, '')
  return `\x1b[200~${sanitized}\x1b[201~`
}

async function pasteResumeContextIntoActiveTerminal() {
  if (!currentDetail || !activeTerminalId) return
  const detail = currentDetail
  const terminalId = activeTerminalId
  const view = terminalViews.get(terminalId)
  if (!view || view.record.kind === 'shell') return
  const targetKind = view.record.kind
  try {
    const review = await prepareContinuation(detail, targetKind, 'resume', view.record.cwd)
    const result = await reviewContinuation(review, 'paste')
    if (result.decision === 'copy' && result.context) {
      rememberContinuationRepository(detail, review.repository)
      await copyText(result.context)
      flashButton(terminalPasteContextButton, 'Copied')
      return
    }
    if (result.decision !== 'with-context' || !result.context) return
    const currentView = terminalViews.get(terminalId)
    if (!currentView || currentView.record.status !== 'running') {
      terminalStatus.textContent = 'Terminal is no longer running.'
      return
    }
    rememberContinuationRepository(detail, review.repository)
    await window.gogoagent.terminals.pasteContext(terminalId, review.cwd, result.context)
    if (activeTerminalId === terminalId) focusTerminalWithoutPageScroll(currentView)
    flashButton(terminalPasteContextButton, 'Pasted')
  } catch (error) {
    terminalStatus.textContent = `Paste context failed: ${(error as Error).message}`
    flashButton(terminalPasteContextButton, 'Failed')
  }
}

async function loadExistingTerminals() {
  try {
    const records = await window.gogoagent.terminals.list()
    const liveIds = new Set(records.map((record) => record.id))
    for (const id of [...terminalViews.keys()]) {
      if (!liveIds.has(id)) disposeTerminalView(id)
    }
    for (const record of records) ensureTerminalView(record)
    projects = sortProjectsByActivity(projects)
    renderProjectsList()
    renderTerminalTabs()
  } catch {
    // Wait for health recovery / reload if sidecar is unavailable.
  }
}

function setupTerminalEvents() {
  window.gogoagent.terminals.onCreated((record) => {
    refreshLaunchPreview()
    ensureTerminalView(record, { freshlyCreated: true })
    if (record.workstreamId === selectedProjectId && currentWorkstreamView === 'terminal' && !activeTerminalId) {
      selectTerminal(record.id)
    }
    if (record.workstreamId && record.workstreamId === selectedProjectId) {
      scheduleHudRefresh(selectedProjectId, 300)
    }
    if (record.workstreamId && projects.some((p) => p.id === record.workstreamId)) {
      projects = sortProjectsByActivity(projects)
      renderProjectsList()
    }
    void refreshProjectsIfChanged()
    void refreshWaitingQuestions()
  })
  window.gogoagent.terminals.onData(({ id, data, logBytes, lastActivityAt, needsInput, needsInputChanged, contextStatus }) => {
    const view = terminalViews.get(id)
    if (!view) return
    if (contextStatus) view.record.contextStatus = contextStatus
    if (lastActivityAt) view.record.lastActivityAt = lastActivityAt
    bumpProjectActivity(view.record.workstreamId, lastActivityAt)
    if (needsInput !== undefined) {
      view.record.needsInput = needsInput
      // The sidecar sees a rolling output window and is authoritative. Clear
      // any renderer-only suppression when it recognizes an interactive prompt.
      if (needsInput) view.needsInputSuppressed = false
    }
    const needsInputSuppressionChanged = writeTerminalData(view, data, logBytes)
    scheduleTerminalLogStatus(view)
    if (view.record.workstreamId && view.record.workstreamId === selectedProjectId) {
      scheduleHudRefresh(selectedProjectId, needsInputChanged ? 150 : 1400)
    }
    if (needsInputChanged || needsInputSuppressionChanged) {
      if (terminalNeedsInput(view) && view.record.id === activeTerminalId && isTerminalNearBottom(view)) {
        settleTerminalAtBottom(view)
      }
      if (terminalNeedsInput(view) && view.record.workstreamId === selectedProjectId) {
        void loadWorkstreamReadableFiles(selectedProjectId)
      }
      renderTerminalTabs({ fit: false })
      renderProjectsList()
      void refreshProjectsIfChanged()
      void refreshWaitingQuestions()
    }
  })
  window.gogoagent.terminals.onExit(({ id, record }) => {
    refreshLaunchPreview()
    const view = terminalViews.get(id)
    if (!view) return
    view.record = record
    writeTerminalData(view, `\r\n\x1b[90m[process exited with code ${record.exitCode ?? 'unknown'}]\x1b[0m\r\n`, record.logBytes)
    renderTerminalTabs()
    projects = sortProjectsByActivity(projects)
    renderProjectsList()
    void refreshWaitingQuestions()
    if (record.workstreamId === selectedProjectId) {
      void loadWorkstreamReadableFiles(selectedProjectId)
      scheduleHudRefresh(selectedProjectId, 300)
      window.setTimeout(() => void loadAllProjects({ preserveActiveDetail: true }), 1500)
    } else {
      window.setTimeout(() => void refreshProjectsIfChanged(), 1500)
    }
  })
  window.gogoagent.terminals.onClosed(({ id }) => {
    refreshLaunchPreview()
    if (!disposeTerminalView(id)) return
    renderTerminalTabs()
    void loadAllProjects({ preserveActiveDetail: true })
  })
}

function delay(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

let lastProjectListFingerprint: string | null = null
let refreshProjectsInFlight: Promise<void> | null = null
let refreshProjectsQueued = false
const healthPollTracker = new HealthPollTracker()

function resolveWorkstreamTerminalId(projectId: string, terminalId?: string | null): string | undefined {
  if (!terminalId) return undefined
  const view = terminalViews.get(terminalId)
  return view?.record.workstreamId === projectId ? terminalId : undefined
}

function knownWorkstreamDocumentUpdatedAt(projectId: string, overrideDocUpdatedAt?: string): string | undefined {
  const candidates = [
    overrideDocUpdatedAt,
    currentWorkstreamDocument?.workstreamId === projectId ? currentWorkstreamDocument.updatedAt : undefined,
    getCachedValue(projectDocumentCache, projectId, PROJECT_DETAIL_CACHE_MS)?.updatedAt,
  ].filter((value): value is string => Boolean(value))
  if (!candidates.length) return undefined
  return candidates.sort().at(-1)
}

const workstreamViewWriter = new WorkstreamViewWriter({
  sendMarkViewed: (projectId, terminalId) => window.gogoagent.projects.markViewed(projectId, terminalId),
  getCheckInput: (projectId, terminalId, overrideProject, overrideDocUpdatedAt) => {
    const project = overrideProject
      ?? (currentDetail?.project.id === projectId ? currentDetail.project : projects.find((entry) => entry.id === projectId))
    const terminalActivityTimestamps: Array<string | undefined> = []
    for (const view of terminalViews.values()) {
      if (view.record.workstreamId !== projectId) continue
      terminalActivityTimestamps.push(view.record.lastActivityAt ?? view.record.endedAt ?? view.record.startedAt)
    }
    return {
      project,
      terminalId,
      terminalActivityTimestamps,
      documentUpdatedAt: knownWorkstreamDocumentUpdatedAt(projectId, overrideDocUpdatedAt),
    }
  },
  onApplied: (projectId, view, revision) => {
    healthPollTracker.noteSelfViewRevision(revision)
    const listed = projects.find((entry) => entry.id === projectId)
    if (listed) {
      listed.view = view
      listed.newSinceLastView = false
    }
    const cached = projectDetailCache.get(projectId)?.value
    if (cached) {
      cached.project.view = view
      cached.project.newSinceLastView = false
    }
    if (currentDetail?.project.id === projectId) {
      currentDetail.project.view = view
      currentDetail.project.newSinceLastView = false
    }
  },
})

function markWorkstreamViewedIfNeeded(
  projectId: string,
  rawTerminalId?: string | null,
  options: { project?: Project; documentUpdatedAt?: string; onMarked?: (view: NonNullable<Project['view']>) => void } = {},
) {
  const terminalId = resolveWorkstreamTerminalId(projectId, rawTerminalId)
  workstreamViewWriter.request(projectId, terminalId, options)
}

async function checkHealth() {
  try {
    const health = await window.gogoagent.getHealth()
    const { outcome, recovered } = healthPollTracker.onSuccess(health)
    if (recovered || appNoticeSource === 'health') {
      setAppNotice('')
    }
    const activity = health.lastActivity
    // Keep background results visible without echoing routine actions already shown in the view.
    const routine = /^(Scanned\b|Started \w+ terminal in |Saved terminal interaction\b|Updated working document for )/i
    footerActivity.textContent = activity && !routine.test(activity.label)
      ? `${activity.label} · ${fmtRelative(activity.at)}`
      : ''
    if (outcome === 'recover') {
      void refreshAgentAvailability()
      void loadExistingTerminals()
      void loadAllProjects({ preserveActiveDetail: true })
      return true
    }
    if (outcome === 'refresh_projects') {
      void refreshProjectsIfChanged()
    }
    return true
  } catch (error) {
    healthPollTracker.markUnreachable()
    setAppNotice(`Sidecar unreachable: ${(error as Error).message}`, { source: 'health', tone: 'error' })
    footerActivity.textContent = ''
    return false
  }
}

async function refreshProjectsIfChanged() {
  if (loadAllProjectsInFlight > 0) return
  if (refreshProjectsInFlight) {
    refreshProjectsQueued = true
    return refreshProjectsInFlight
  }
  const run = (async () => {
    const requestedArchived = showArchivedWorkstreams
    const version = ++projectsListVersion
    try {
      const listedProjects = await window.gogoagent.projects.list({ archived: requestedArchived })
      if (version !== projectsListVersion || requestedArchived !== showArchivedWorkstreams) return
      const fingerprint = `${requestedArchived ? 'archived' : 'active'}::` + listedProjects
        .map((p) => `${p.id}:${p.name}:${p.sessionCount}:${p.lastUpdatedAt}:${p.draft ? 'draft' : ''}:${p.activeTerminalIds?.join(',') ?? ''}:${p.needsInputTerminalIds?.join(',') ?? ''}:${p.archivedAt ?? ''}:${p.view?.viewedAt ?? ''}:${p.view?.terminalId ?? ''}:${p.newSinceLastView ? 'new' : ''}`)
        .join('|')
      if (fingerprint === lastProjectListFingerprint) return
      lastProjectListFingerprint = fingerprint
      projects = sortProjectsByActivity(listedProjects)
      renderProjectsList()
      if (selectedProjectId && projects.some((p) => p.id === selectedProjectId)) {
        const project = projects.find((p) => p.id === selectedProjectId)
        if (project) {
          if (currentDetail?.project.id === selectedProjectId) {
            currentDetail = { ...currentDetail, project }
            setCachedValue(projectDetailCache, selectedProjectId, currentDetail)
          }
          if (renameInput.classList.contains('hidden')) {
            detailTitle.textContent = project.name
            detailTitle.title = project.name + ' · Click to rename'
          }
        }
      } else if (selectedProjectId) {
        showEmptyDetail(showArchivedWorkstreams ? 'Select an archived workstream.' : 'Select a workstream.')
      }
    } catch {
      // Silent — footer already shows sidecar state.
    }
  })()
  refreshProjectsInFlight = run
  try {
    await run
  } finally {
    if (refreshProjectsInFlight === run) refreshProjectsInFlight = null
    if (refreshProjectsQueued) {
      refreshProjectsQueued = false
      if (loadAllProjectsInFlight === 0) void refreshProjectsIfChanged()
    }
  }
}

async function waitForSidecar(attempts = 40, delayMs = 250) {
  let lastError = 'not ready'
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await window.gogoagent.getHealth()
      setAppNotice('')
      return true
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      await delay(delayMs)
    }
  }
  setAppNotice(`Sidecar unreachable: ${lastError}`)
  return false
}

// ---------- Projects list ----------
function projectBelongsInCurrentList(project: Project) {
  return showArchivedWorkstreams ? Boolean(project.archivedAt) : !project.archivedAt
}

function isRunningAgent(id: string) {
  const record = terminalViews.get(id)?.record
  return record?.status === 'running' && record.kind !== 'shell'
}

function projectStatus(project: Project) {
  const waiting = projectNeedsInputTerminalIds(project)
  if (waiting.length) return waiting.some(isRunningAgent) ? 'Agent needs input' : 'Terminal needs input'
  const active = liveTerminalIds(project)
  if (!active.length) return ''
  return active.some(isRunningAgent) ? 'Agent running' : 'Terminal running'
}

// A second terminal, a prompt, or streaming output must not shift a live row.
// Keep its original start time until the last live terminal exits.
const liveSince = new Map<string, string>()
function sortProjectsByActivity(items: Project[]) {
  const pins = new Map([...pinnedWorkstreamIds].map((id, index) => [id, index]))
  const ranked = items.map(project => {
    const ids = liveTerminalIds(project)
    if (!ids.length) liveSince.delete(project.id)
    else if (!liveSince.has(project.id)) {
      const starts = ids.map(id => terminalViews.get(id)?.record.startedAt).filter(Boolean).sort()
      liveSince.set(project.id, starts[0] ?? project.lastUpdatedAt)
    }
    return {
      project, live: ids.length > 0, pin: pins.get(project.id) ?? pins.size,
      time: liveSince.get(project.id) ?? project.lastUpdatedAt,
    }
  })
  ranked.sort((a, b) => Number(b.live) - Number(a.live)
    || a.pin - b.pin || b.time.localeCompare(a.time) || a.project.id.localeCompare(b.project.id))
  return ranked.map(entry => entry.project)
}

function archivedViewEmptyMessage() {
  return showArchivedWorkstreams
    ? 'No archived workstreams.'
    : 'Choose New workstream to start in a directory, or reload after working with an agent.'
}

function togglePinnedWorkstream(projectId: string) {
  if (pinnedWorkstreamIds.has(projectId)) {
    pinnedWorkstreamIds.delete(projectId)
  } else {
    pinnedWorkstreamIds.add(projectId)
  }
  savePinnedWorkstreams()
}

function savePinnedWorkstreams() {
  saveStringSet(PINNED_WORKSTREAMS_STORAGE_KEY, pinnedWorkstreamIds)
  void pushWorkspaceUiPatch({ pinnedWorkstreamIds: [...pinnedWorkstreamIds] })
  projects = sortProjectsByActivity(projects)
  renderProjectsList()
}

function movePinnedWorkstream(projectId: string, destination: -1 | 1 | string, candidates?: string[]) {
  const order = [...pinnedWorkstreamIds]
  // Only shift visible peers. Hidden pins and the other activity group keep their slots.
  const slots = order.flatMap((id, index) => {
    const visible = candidates ? candidates.includes(id) : projectRows.has(`card:${id}`)
    return visible && liveSince.has(id) === liveSince.has(projectId) ? [index] : []
  })
  const peers = slots.map(index => order[index])
  const from = peers.indexOf(projectId)
  const to = typeof destination === 'string' ? peers.indexOf(destination) : from + destination
  if (from < 0 || to < 0 || to >= peers.length || from === to) return
  peers.splice(from, 1)
  peers.splice(to, 0, projectId)
  slots.forEach((slot, index) => { order[slot] = peers[index] })
  pinnedWorkstreamIds.clear()
  order.forEach((id) => pinnedWorkstreamIds.add(id))
  savePinnedWorkstreams()
  if (!candidates && typeof destination === 'number') projectRows.get(`card:${projectId}`)?.node.focus()
}

function renderArchivedToggle() {
  showArchivedButton.innerHTML = buttonContent(showArchivedWorkstreams ? 'archive-restore' : 'archive', showArchivedWorkstreams ? 'Active' : 'Archived')
  showArchivedButton.title = showArchivedWorkstreams ? 'Show active workstreams.' : 'Show archived workstreams.'
  showArchivedButton.setAttribute('aria-pressed', showArchivedWorkstreams ? 'true' : 'false')
}

function showRelated(project: Project) {
  if (project.archivedAt || projectMoves.label(project.id)) return
  if (related) {
    if (related.directory === project.repoRoot) {
      document.getElementById('clear-directory')!.focus()
      return
    }
    related = { ...related, directory: project.repoRoot }
  } else {
    related = {
      directory: project.repoRoot, query: projectsSearch.value, searchPages: sidebarPages.search,
      scroll: projectsList.scrollTop, sidebarScroll: sidebar.scrollTop,
    }
  }
  sidebarPages.directory = 1
  projectsSearch.value = ''
  const label = directoryFilter.querySelector('span')!
  label.textContent = pathBasename(project.repoRoot) + (window.gogoagent.system.remote ? ' · Remote' : ' · Local')
  label.title = project.repoRoot
  directoryFilter.classList.remove('hidden')
  renderProjectsList()
  projectsList.scrollTop = 0
  document.getElementById('clear-directory')!.focus()
}

function clearRelated() {
  if (!related) return
  const { query, searchPages, scroll, sidebarScroll } = related
  related = undefined
  directoryFilter.classList.add('hidden')
  projectsSearch.value = query
  sidebarPages.search = searchPages
  renderProjectsList()
  projectsList.scrollTop = scroll
  sidebar.scrollTop = sidebarScroll
}

document.getElementById('clear-directory')!.onclick = clearRelated
document.getElementById('new-in-directory')!.onclick = () => { if (related) launchHere(related.directory) }
projectsSearch.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !projectsSearch.value && related) {
    event.preventDefault()
    clearRelated()
  }
})

function filterProjects(): Project[] {
  const q = projectsSearch.value.trim().toLowerCase()
  if (!q && !related) return projects
  return projects.filter((p) => {
    if (related && (p.repoRoot !== related.directory || projectMoves.label(p.id))) return false
    if (!q) return true
    const state = p.state
    const haystack = `${p.name} ${p.repoRoot} ${p.branch ?? ''} ${workstreamStatusNote(p)} ${state?.goal ?? ''} ${state?.blocker ?? ''} ${state?.nextAction ?? ''}`.toLowerCase()
    return haystack.includes(q)
  })
}

// Keep the agent's question available on hover without a second list or
// a new line of text that moves every row underneath it.
async function refreshWaitingQuestions() {
  const version = ++attentionRequestVersion
  if (!projects.some(project => projectNeedsInputTerminalIds(project).length)) {
    waitingQuestions.clear()
    return
  }
  try {
    const items = await window.gogoagent.getAttention()
    if (version !== attentionRequestVersion) return
    waitingQuestions = new Map()
    for (const item of items) {
      if (item.kind === 'needs_input' && item.terminalId && item.question) waitingQuestions.set(item.terminalId, item.question)
    }
    for (const button of projectsList.querySelectorAll<HTMLButtonElement>('.project-input-indicator')) {
      button.title = waitingQuestions.get(button.dataset.inputTerminalId!) ?? 'Jump to waiting terminal'
    }
  } catch {
    // Terminal status and the jump action work even if the question is unavailable.
  }
}

function editingAnyProject(ids: string[]) {
  const activeEdit = Boolean(
    selectedProjectId
    && ids.includes(selectedProjectId)
    && (stateEditing || documentEditing || !renameInput.classList.contains('hidden')),
  )
  if (activeEdit) return true
  const hostKey = currentDraftHostKey()
  return ids.some((id) =>
    workstreamDrafts.hasDocumentDraft(hostKey, id)
    || workstreamDrafts.hasAskDraftText(hostKey, id),
  )
}

const projectMoves = setupProjectMoves({
  find: id => projects.find(project => project.id === id),
  launch: (project, branch) => launchHere(project.repoRoot, branch ? project : undefined),
  related: showRelated,
  canArchive: project => !liveTerminalIds(project).length && !pendingArchives.has(project.id),
  archive: project => void toggleWorkstreamArchive(project, 'sidebar'),
  openLocal: id => { void selectProject(id) },
  refresh: ids => {
    if (selectedProjectId && ids.includes(selectedProjectId) && !editingAnyProject(ids)) {
      showEmptyDetail('Project moved. Select a workstream to open it on the desktop.')
    } else {
      if (editingAnyProject(ids)) setAppNotice('Editing the local copy. Changes made here stay on this machine.', { tone: 'info' })
      renderProjectsList()
      updateTerminalEditorVisibility(currentDetail?.project ?? (selectedProjectId ? projects.find(p => p.id === selectedProjectId) ?? null : null))
    }
  },
  save: async ids => {
    if (editingAnyProject(ids)) {
      throw new Error('Save your edits before moving this project.')
    }
    ids.forEach(id => flushPendingScratchpadSync(id))
    await workspaceUiPatchQueue
  },
  notice: (message) => setAppNotice(message, { tone: /^Could not/i.test(message) ? 'error' : 'info' }),
  bytes: fmtBytes,
  compact: compactPath,
})

type LocalEditorName = Awaited<ReturnType<typeof window.gogoagent.projects.listEditors>>[number]['name']
const PREFERRED_EDITOR_STORAGE_KEY = 'gogoagent.preferredEditor.v1'
let editorMenuReady = false
let availableEditors: LocalEditorName[] = []
let preferredEditor: LocalEditorName | null = null

function readPreferredEditor(): LocalEditorName | null {
  try {
    const value = localStorage.getItem(PREFERRED_EDITOR_STORAGE_KEY)?.trim()
    return (value || null) as LocalEditorName | null
  } catch {
    return null
  }
}

function savePreferredEditor(editor: LocalEditorName | null) {
  try {
    if (editor) localStorage.setItem(PREFERRED_EDITOR_STORAGE_KEY, editor)
    else localStorage.removeItem(PREFERRED_EDITOR_STORAGE_KEY)
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

function updateTerminalEditorVisibility(project: Project | null) {
  const hidden = !editorMenuReady || !project || Boolean(projectMoves.label(project.id))
  terminalEditorGroup.classList.toggle('hidden', hidden)
  if (hidden) terminalEditorMenu.hidePopover()
}

function renderTerminalEditorControls() {
  const labelSpan = terminalEditor.querySelector<HTMLElement>('.button-label')
  const activePreferred = preferredEditor && availableEditors.includes(preferredEditor) ? preferredEditor : null
  if (preferredEditor && !activePreferred) {
    preferredEditor = null
    savePreferredEditor(null)
  }
  const directEditor = availableEditors.length === 1 ? availableEditors[0] : activePreferred
  terminalEditorSwitch.classList.toggle('hidden', !directEditor)
  if (directEditor) {
    terminalEditor.popoverTargetElement = null
    const label = `Open in ${directEditor}`
    terminalEditor.title = label
    terminalEditor.setAttribute('aria-label', label)
    if (labelSpan) labelSpan.textContent = availableEditors.length > 1 ? directEditor : 'IDE'
    terminalEditor.onclick = () => {
      if (selectedProjectId) void openProjectInEditor(selectedProjectId, directEditor)
    }
  } else {
    terminalEditor.popoverTargetElement = terminalEditorMenu
    terminalEditor.title = 'Open workstream folder in an IDE'
    terminalEditor.setAttribute('aria-label', 'Open in IDE')
    if (labelSpan) labelSpan.textContent = 'IDE'
    terminalEditor.onclick = null
  }
  for (const button of terminalEditorMenu.querySelectorAll<HTMLButtonElement>('button[data-editor]')) {
    if (button.dataset.editor === activePreferred) button.setAttribute('aria-current', 'true')
    else button.removeAttribute('aria-current')
  }
}

async function openProjectInEditor(id: string, editor: LocalEditorName) {
  if (window.gogoagent.system.remote || projectMoves.label(id) || !availableEditors.includes(editor)) return
  try {
    await window.gogoagent.projects.openInEditor(id, editor)
    preferredEditor = editor
    savePreferredEditor(editor)
    renderTerminalEditorControls()
  } catch (error) {
    setAppNotice(`Could not open in ${editor}. ${(error as Error).message}`)
  }
}

async function setupEditorActions() {
  if (window.gogoagent.system.remote) return
  const editors = await window.gogoagent.projects.listEditors()
  availableEditors = editors.filter(editor => editor.available).map(editor => editor.name)
  editorMenuReady = true
  preferredEditor = readPreferredEditor()
  terminalEditorMenu.replaceChildren()
  for (const { name: editor, available } of editors) {
    const contextButton = projectMoves.addEditorAction(`Open in ${editor}`, (id) => {
      void openProjectInEditor(id, editor)
    })
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.editor = editor
    button.textContent = editor
    button.onclick = () => {
      terminalEditorMenu.hidePopover()
      if (selectedProjectId) void openProjectInEditor(selectedProjectId, editor)
    }
    if (!available) {
      button.disabled = contextButton.disabled = true
      button.title = contextButton.title = `${editor} wasn’t detected on this machine.`
    }
    terminalEditorMenu.append(button)
  }
  renderTerminalEditorControls()
  updateTerminalEditorVisibility(currentDetail?.project ?? (selectedProjectId ? projects.find(p => p.id === selectedProjectId) ?? null : null))
}
void setupEditorActions().catch(error => console.warn('Could not detect editors', error))

const directoryFindings = setupDirectoryFindings({
  project: () => currentDetail?.project,
  openSource: id => {
    if (id === selectedProjectId) {
      documentArticle.scrollIntoView({ block: 'start' })
      return
    }
    void (async () => {
      try {
        const detail = await getProjectDetail(id)
        if (detail.project.archivedAt && !showArchivedWorkstreams) {
          setAppNotice(`Opened archived source workstream "${detail.project.name}".`, { tone: 'info' })
        }
        await selectProject(id, 'overview')
      } catch {
        setAppNotice('The source workstream is no longer available.', { tone: 'info' })
      }
    })()
  },
  refreshPreview: refreshLaunchPreview,
})

function reviewSelectedFinding(element: Element | null, fallback: string) {
  const selection = window.getSelection()
  const selected = element && selection?.rangeCount && element.contains(selection.getRangeAt(0).commonAncestorContainer)
    ? selection.toString().trim() : ''
  directoryFindings.review(selected || fallback)
}

let projectRows = new Map<string, { html: string; node: HTMLElement }>()
let draggedPin: HTMLElement | null = null
let pinDropTarget: HTMLElement | null = null

function clearPinDropTarget() {
  if (pinDropTarget) delete pinDropTarget.dataset.pinDrop
  pinDropTarget = null
}

function endPinDrag() {
  clearPinDropTarget()
  draggedPin?.classList.remove('dragging')
  draggedPin = null
}

projectsList.addEventListener('dragstart', event => {
  const card = event.target
  if (!(card instanceof HTMLElement) || !card.matches('.project-card[draggable="true"]') || !event.dataTransfer) return
  draggedPin = card
  card.classList.add('dragging')
  card.addEventListener('dragend', endPinDrag, { once: true })
  event.dataTransfer.effectAllowed = 'move'
  // Keep the id, title and directory inside the renderer.
  event.dataTransfer.setData('application/x-gogoagent-pin', 'move')
})

function previewPinDrop(event: DragEvent) {
  if (!draggedPin || !event.dataTransfer) return
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>('.project-card[draggable="true"]') : null
  if (target !== pinDropTarget) clearPinDropTarget()
  if (!target || target === draggedPin || liveSince.has(target.dataset.projectId!) !== liveSince.has(draggedPin.dataset.projectId!)) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'move'
  // Leave the rows in place until drop so the pointer stays over the intended target.
  if (target === pinDropTarget) return
  pinDropTarget = target
  target.dataset.pinDrop = draggedPin.offsetTop < target.offsetTop ? 'after' : 'before'
}

projectsList.addEventListener('dragenter', previewPinDrop)
projectsList.addEventListener('dragover', previewPinDrop)

projectsList.addEventListener('dragleave', event => {
  if (!(event.relatedTarget instanceof Node) || !projectsList.contains(event.relatedTarget)) clearPinDropTarget()
})

projectsList.addEventListener('drop', event => {
  if (!draggedPin) return
  event.preventDefault()
  const from = draggedPin.dataset.projectId
  const to = pinDropTarget?.dataset.projectId
  endPinDrag()
  if (from && to) movePinnedWorkstream(from, to)
})

function sidebarListScope() {
  if (projectsSearch.value.trim()) return 'search'
  if (related) return 'directory'
  return showArchivedWorkstreams ? 'archived' : 'active'
}

function renderProjectsList() {
  renderArchivedToggle()
  const filtered = filterProjects()
  const waitingCount = showArchivedWorkstreams ? 0 : projects.filter(project => projectNeedsInputTerminalIds(project).length).length
  workstreamsToggleCount.textContent = waitingCount ? String(waitingCount) : ''
  workstreamsToggleCount.title = 'Workstreams waiting for input'
  workstreamsToggleCount.classList.toggle('hidden', !waitingCount)
  footerStats.textContent = `${projects.length} ${showArchivedWorkstreams ? 'archived ' : ''}${projects.length === 1 ? 'workstream' : 'workstreams'}`

  if (!filtered.length) {
    projectRows.clear()
    renderEmpty(projectsList, projects.length === 0 ? archivedViewEmptyMessage() : 'No matches.')
    return
  }

  // Only page the rendered rows. Search, attention counts and the switcher use the full list.
  const scope = sidebarListScope()
  const selectedIndex = selectedProjectId ? filtered.findIndex(project => project.id === selectedProjectId) : -1
  if (selectedIndex >= WORKSTREAM_PAGE_SIZE * sidebarPages[scope]) {
    sidebarPages[scope] = Math.floor(selectedIndex / WORKSTREAM_PAGE_SIZE) + 1
  }
  const limit = WORKSTREAM_PAGE_SIZE * sidebarPages[scope]
  const visible = filtered.slice(0, limit)
  const pinned = visible.filter(project => pinnedWorkstreamIds.has(project.id))
  const livePins = pinned.filter(project => liveSince.has(project.id)).length
  const inactivePins = pinned.length - livePins

  // Retain unchanged cards across syncs, searches and selection changes.
  const nextRows = new Map<string, { html: string; node: HTMLElement }>()
  const template = document.createElement('template')
  function addRow(key: string, html: string) {
    let row = projectRows.get(key)
    if (row?.html !== html) {
      template.innerHTML = html.trim()
      row = { html, node: template.content.firstElementChild as HTMLElement }
    }
    nextRows.set(key, row)
  }

  let previousLive = false
  for (const project of visible) {
    const liveCount = liveTerminalIds(project).length
    const live = liveCount > 0
    if (previousLive && !live && !showArchivedWorkstreams) {
      addRow('divider', '<div class="project-divider" role="separator" aria-label="Inactive workstreams"></div>')
    }
    previousLive = live
    const selected = project.id === selectedProjectId ? ' selected' : ''
    const pinned = pinnedWorkstreamIds.has(project.id)
    const draggable = pinned && (live ? livePins : inactivePins) > 1 && scope !== 'directory' && scope !== 'search'
    const statusNote = workstreamStatusNote(project)
    const branch = project.branch && project.branch !== 'main' ? `<span class="project-branch"> · ${esc(project.branch)}</span>` : ''
    const waiting = projectNeedsInputTerminalIds(project)
    const status = waiting.length ? 'Waiting for input' : live ? 'Live' : 'Inactive'
    const tooltip = live ? `${liveCount} live terminal${liveCount === 1 ? '' : 's'}` : status
    const indicator = waiting.length
      ? `<button type="button" class="project-live-indicator project-input-indicator" data-input-project-id="${esc(project.id)}" data-input-terminal-id="${esc(waiting[0])}" title="${esc(waitingQuestions.get(waiting[0]) ?? 'Jump to waiting terminal')}" aria-label="Jump to waiting terminal for ${esc(project.name)}"><span class="project-live-dot"></span></button>`
      : `<span class="project-live-indicator${live ? ' live' : ''}" title="${tooltip}" aria-hidden="true"><span class="project-live-dot"></span></span>`
    const pinTitle = pinned ? 'Unpin workstream.' : 'Pin workstream.'
    const lastActive = fmtRelative(project.lastUpdatedAt)
    const pathLabel = pathBasename(project.repoRoot)
    const desktop = projectMoves.label(project.id)
    const archiveAction = project.archivedAt ? 'Restore' : 'Archive'
    addRow(`card:${project.id}`, `
      <div class="project-card${selected}${project.archivedAt ? ' archived' : ''}${pinned ? ' pinned' : ''}" data-project-id="${esc(project.id)}" role="button" tabindex="0"
        ${draggable ? 'draggable="true" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"' : ''}
        aria-label="${esc(project.name)}, ${status}${pinned ? ', pinned' : ''}, ${esc(project.repoRoot)}" title="Open ${esc(project.name)}. ${draggable ? 'Drag to reorder pins. ' : ''}${status}. Last active ${esc(lastActive)}. ${esc(project.repoRoot)}.">
        ${indicator}
        <span class="project-card-title-row">
          <span class="session-card-title">${esc(project.name)}</span>
          <span class="project-card-controls">
            ${!desktop && (!live || project.archivedAt) ? `
              <button class="project-archive-button icon-button secondary-button" type="button" title="${archiveAction} workstream" aria-label="${archiveAction} ${esc(project.name)}" ${pendingArchives.has(project.id) ? 'disabled' : ''}>
                ${iconMarkup(project.archivedAt ? 'archive-restore' : 'archive')}
              </button>
            ` : ''}
            <button class="project-pin-button icon-button secondary-button${pinned ? ' pinned' : ''}" type="button" data-pin-project-id="${esc(project.id)}" title="${esc(pinTitle)}" aria-label="${esc(pinTitle)}" aria-pressed="${pinned ? 'true' : 'false'}">
              ${iconMarkup('pin')}
            </button>
          </span>
        </span>
        <span class="project-card-meta-row">
          ${desktop ? `<span class="project-desktop" title="Open on ${esc(desktop)}. Right-click for the local copy.">↗ ${esc(desktop)}</span>` : ''}
          ${desktop || project.archivedAt || related
            ? `<span class="session-card-path" title="${esc(project.repoRoot)}">${esc(pathLabel)}${branch}</span>`
            : `<button type="button" class="session-card-path directory-link" title="Related workstreams in ${esc(project.repoRoot)}">${esc(pathLabel)}${branch}</button>`}
          <span class="session-card-meta" title="${esc(project.lastUpdatedAt)}">${esc(lastActive)}</span>
        </span>
        ${statusNote ? `<span class="project-status-note" title="${esc(statusNote)}">${esc(statusNote)}</span>` : ''}
      </div>
    `)
  }

  const more = Math.min(WORKSTREAM_PAGE_SIZE, filtered.length - visible.length)
  if (more > 0) {
    addRow('more', `<button type="button" class="project-show-more secondary-button" aria-label="Show ${more} more workstreams">Show ${more} more</button>`)
  }

  const focused = document.activeElement
  const focusedCard = focused?.closest<HTMLElement>('.project-card')
  if (!projectRows.size) projectsList.replaceChildren()
  for (const [key, row] of projectRows) {
    if (nextRows.get(key) !== row) row.node.remove()
  }
  let cursor = projectsList.firstElementChild
  for (const { node } of nextRows.values()) {
    if (node !== cursor) projectsList.insertBefore(node, cursor)
    else cursor = cursor.nextElementSibling
  }
  projectRows = nextRows
  if (draggedPin && !draggedPin.isConnected) endPinDrag()
  if (pinDropTarget && !pinDropTarget.isConnected) clearPinDropTarget()
  // A status change can replace the card while someone is using the keyboard.
  if (focusedCard && focused && !focused.isConnected) {
    const card = projectRows.get(`card:${focusedCard.dataset.projectId}`)?.node
    const action = ['.project-input-indicator', '.directory-link', '.project-pin-button', '.project-archive-button']
      .find(selector => focused.matches(selector))
    const button = action ? card?.querySelector<HTMLButtonElement>(action + ':enabled') : undefined
    ;(button ?? card)?.focus({ preventScroll: true })
  }
}

projectsList.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return
  if (event.target.closest('.project-show-more')) {
    const scope = sidebarListScope()
    const firstNew = sidebarPages[scope] * WORKSTREAM_PAGE_SIZE
    sidebarPages[scope] += 1
    renderProjectsList()
    const card = projectsList.querySelectorAll<HTMLElement>('.project-card')[firstNew]
    card?.focus({ preventScroll: true })
    card?.scrollIntoView({ block: 'nearest' })
    return
  }
  const id = event.target.closest<HTMLElement>('.project-card')?.dataset.projectId
  if (!id) return
  const button = event.target.closest('button')
  if (!button) {
    if (!projectMoves.route(id)) void selectProject(id)
  }
  else if (button.classList.contains('directory-link')) {
    const project = projects.find(p => p.id === id)
    if (project) showRelated(project)
  } else if (button.classList.contains('project-archive-button')) {
    const project = projects.find(p => p.id === id)
    if (project) void toggleWorkstreamArchive(project, 'sidebar')
  } else if (button.dataset.pinProjectId) {
    togglePinnedWorkstream(id)
    const card = projectRows.get(`card:${id}`)?.node
    card?.querySelector<HTMLButtonElement>('.project-pin-button')?.focus({ preventScroll: true })
    card?.scrollIntoView({ block: 'nearest' })
  } else if (button.dataset.inputProjectId) {
    void jumpToNeedsInputTerminal(id, button.dataset.inputTerminalId || undefined)
  }
})

projectsList.addEventListener('keydown', (event) => {
  if (!(event.target instanceof HTMLElement)) return
  const id = event.target.dataset.projectId
  if (!id) return // Nested buttons handle Enter and Space natively.
  if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    event.preventDefault()
    if (event.target.draggable) movePinnedWorkstream(id, event.key === 'ArrowUp' ? -1 : 1)
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    if (!projectMoves.route(id)) void selectProject(id)
  }
})

function syncProjectFromDetail(project: Project) {
  const existing = projects.find((entry) => entry.id === project.id)
  if (!projectBelongsInCurrentList(project)) {
    if (existing) {
      projects = projects.filter((entry) => entry.id !== project.id)
      renderProjectsList()
    }
    return
  }
  if (!existing) {
    projects = sortProjectsByActivity([...projects, project])
    renderProjectsList()
    return
  }
  if (
    existing.name === project.name &&
    existing.nameSource === project.nameSource &&
    existing.repoRoot === project.repoRoot &&
    existing.branch === project.branch &&
    existing.sessionCount === project.sessionCount &&
    existing.keptLessonCount === project.keptLessonCount &&
    existing.touchedPathCount === project.touchedPathCount &&
    existing.firstStartedAt === project.firstStartedAt &&
    existing.lastUpdatedAt === project.lastUpdatedAt &&
    existing.draft === project.draft &&
    JSON.stringify(existing.state ?? null) === JSON.stringify(project.state ?? null) &&
    JSON.stringify(existing.agentUsage ?? null) === JSON.stringify(project.agentUsage ?? null) &&
    sameStringArray(existing.activeTerminalIds, project.activeTerminalIds) &&
    sameStringArray(existing.needsInputTerminalIds, project.needsInputTerminalIds) &&
    existing.archivedAt === project.archivedAt
  ) {
    return
  }
  projects = sortProjectsByActivity(projects.map((entry) => (entry.id === project.id ? project : entry)))
  renderProjectsList()
}

function closeTerminalMenus() {
  terminalTools.hidePopover()
  terminalLaunchControls.hidePopover()
  terminalResumeMenu.hidePopover()
  terminalEditorMenu.hidePopover()
}

function showEmptyDetail(message = 'Select a workstream.') {
  rememberViewScroll()
  appShell.classList.remove('detail-selected', 'sidebar-open', 'terminal-focused')
  setKnowledgeOpen(false)
  detailActions.hidePopover()
  closeTerminalMenus()
  selectedProjectId = null
  currentDetail = null
  changeVisit = null
  changeSessionDigest = { hasMessages: false }
  changeSessionCount = 0
  resetReaderViewState()
  renderReadingList()
  renderReaderNotes()
  renderRecentReadableFiles()
  setStateEditing(false)
  workstreamStateStatus.textContent = ''
  setRenameEditing(false)
  renameStatus.textContent = ''
  detailTitle.toggleAttribute('disabled', true)
  detailTitle.title = ''
  detailRoot.classList.add('hidden')
  detailRoot.classList.remove('terminal-only')
  detailRoot.classList.remove('terminal-focus')
  detailEmpty.classList.remove('hidden')
  detailEmptyText.textContent = message
  detailMeta.title = ''
  workstreamDigest.innerHTML = ''
  hudController?.updateState(null)
  updateTerminalEditorVisibility(null)
  renderTerminalHudToggle()
  renderTerminalFocusButton(null)
  renderProjectsList()
  updateTimelineControls()
  updateGlobalLaunchControls()
}

// ---------- Project detail ----------
async function selectProject(
  projectId: string,
  initialView?: WorkstreamView,
  options: { recordVisit?: boolean; restoreFocus?: boolean } = {},
) {
  const selectionVersion = ++projectSelectionVersion
  const previousProjectId = selectedProjectId
  const switchedWorkstreams = previousProjectId !== projectId
  const fromSidebar = appShell.classList.contains('sidebar-open')
  if (switchedWorkstreams && previousProjectId) {
    rememberViewScroll()
    captureCurrentAskDraft(previousProjectId)
    captureCurrentDocumentDraft(previousProjectId)
    captureCurrentPlaceSnapshot(previousProjectId)
    releaseHudIframeFocus()
  }
  appShell.classList.add('detail-selected')
  appShell.classList.remove('sidebar-open', 'terminal-focused')
  workstreamsToggle.setAttribute('aria-expanded', 'false')
  setKnowledgeOpen(false, { focus: false, persist: false })
  detailActions.hidePopover()
  const hostKey = currentDraftHostKey()
  const restoredAskDraft = switchedWorkstreams ? workstreamDrafts.getAsk(hostKey, projectId) : undefined
  const restoredDocumentDraft = switchedWorkstreams ? workstreamDrafts.getDocument(hostKey, projectId) : undefined
  if (switchedWorkstreams) {
    resetSwitcherFileSearch()
    if (options.recordVisit !== false) {
      workstreamVisitTracker.recordVisit(projectId)
    }
    closeTerminalMenus()
    const lastReader = readerLastOpenByWorkstream.get(projectId)
    resetReaderViewState(projectId, lastReader)
    workstreamHandoff.open = false
    changeVisit = { workstreamId: projectId, ready: false }
    changeSessionDigest = { hasMessages: false }
    changeSessionCount = 0
    changeSessionLoad = 'loading'
    currentWorkstreamView = initialView ?? rememberedWorkstreamView(projectId)
    renderViewTabs()
    refineButton.disabled = activeRefineProjectId === projectId
    if (currentWorkstreamDocument) {
      setCachedValue(projectDocumentCache, currentWorkstreamDocument.workstreamId, currentWorkstreamDocument)
    }
    currentWorkstreamDocument = getCachedValue(projectDocumentCache, projectId, PROJECT_DETAIL_CACHE_MS) ?? null
    pendingWorkstreamDocument = null
    documentEditing = false
    documentDraftBaseRevision = null
    documentDraftBaseSections = null
    documentDraftReview = undefined
    documentDraftConflictRevision = undefined
    documentDraftConflictSections = undefined
    documentDraftSuspendedManual = undefined
    documentStatus.textContent = ''
    overviewChatQuestion.value = restoredAskDraft?.text ?? ''
    overviewChatMode.value = restoredAskDraft?.mode ?? 'answer'
    overviewChatSection.value = restoredAskDraft?.section ?? 'overview'
    overviewChatStatus.textContent = ''
    overviewChatHistory.innerHTML = '<p class="meta">Loading workstream knowledge…</p>'
    investigations = []
    investigationPanel.open = false
    investigationCount.textContent = ''
    investigationTitle.value = ''
    investigationQuestion.value = ''
    investigationParentLink = undefined
    investigationStatus.textContent = ''
    investigationList.innerHTML = '<p class="meta">Loading linked investigations…</p>'
    investigationParent.classList.add('hidden')
    hudController?.updateState(hudStateByWorkstream.get(projectId) ?? null)
  }
  if (switchedWorkstreams && previousProjectId) {
    markWorkstreamViewedIfNeeded(previousProjectId, activeTerminalId)
  }
  const cachedDetail = !switchedWorkstreams && currentDetail
    ? currentDetail
    : getCachedValue(projectDetailCache, projectId, PROJECT_DETAIL_CACHE_MS)
  selectedProjectId = projectId
  const previewProject = cachedDetail?.project ?? projects.find(p => p.id === projectId)
  void directoryFindings.load(previewProject)
  setHudOpen(hudOpen, false)
  disarmReaderNotesClear()
  readerNotesStatus.textContent = ''
  renderReadingList()
  renderReaderNotes()
  renderRecentReadableFiles()
  if (readerRestorePending && currentWorkstreamView === 'reader') void readReaderPath(true)
  void loadWorkstreamReadableFiles(projectId)
  void refreshSupervisorHud(projectId)
  setStateEditing(false)
  workstreamStateStatus.textContent = ''
  setRenameEditing(false)
  renameStatus.textContent = ''
  renderProjectsList() // re-render to update .selected
  detailEmpty.classList.add('hidden')
  detailEmptyText.textContent = 'Select a workstream.'
  detailRoot.classList.remove('hidden')
  detailRoot.classList.remove('terminal-only')
  detailRoot.classList.remove('terminal-focus')

  detailRoot.classList.toggle('awaiting-detail', !cachedDetail)
  if (cachedDetail && switchedWorkstreams) {
    currentDetail = cachedDetail
    renderDetail(cachedDetail)
    renderOverviewChat()
    renderInvestigations()
  } else if (!cachedDetail) {
    currentDetail = null
    const listed = projects.find(project => project.id === projectId)
    detailTitle.textContent = listed?.name ?? 'Workstream'
    detailMeta.textContent = ''
    detailMeta.title = ''
    if (listed) renderDetailMeta(listed)
    detailSubtitle.textContent = ''
    renderWorkstreamDocument()
    renderTerminalTabs()
    applyTerminalFocus(listed ?? null)
    renderEmpty(workstreamDigest, 'Loading…')
    renderEmpty(detailTimeline, 'Loading timeline…')
    renderEmpty(detailRefined, 'Loading…')
    renderEmpty(detailPaths, 'Loading…')
  }

  if (switchedWorkstreams && restoredDocumentDraft) {
    showDocumentEditor(restoredDocumentDraft.document, restoredDocumentDraft.review, {
      restoreDraft: restoredDocumentDraft,
      focus: false,
    })
    if (currentWorkstreamDocument) {
      reconcileExternalDocumentUpdate(projectId, currentWorkstreamDocument)
    } else if (restoredDocumentDraft.conflictRevision !== undefined) {
      documentDraftConflictRevision = restoredDocumentDraft.conflictRevision
      documentStatus.textContent = restoredDocumentDraft.review
        ? 'This section changed elsewhere while you were reviewing. Compare the updated current text with your proposal, then click Save article again to overwrite or Cancel to discard.'
        : 'This document changed elsewhere while you were away. Review your draft and click Save article again to overwrite, or Cancel to discard.'
    }
  }
  if (switchedWorkstreams && currentWorkstreamView === 'overview' && restoredAskDraft?.drawerOpen) {
    setKnowledgeOpen(true, { focus: false, persist: false })
    renderOverviewChat()
  }

  refineStatus.textContent = ''
  updateTimelineControls()
  updateGlobalLaunchControls()

  if (switchedWorkstreams || fromSidebar) restoreViewScroll()
  if (switchedWorkstreams && (options.restoreFocus || restoredAskDraft?.drawerOpen || restoredDocumentDraft)) {
    restoreWorkstreamPlaceFocus(projectId, { fallbackToView: Boolean(options.restoreFocus) })
  }
  const terminalBeforeFetch = activeTerminalId
  void loadWorkstreamDocument(projectId, selectionVersion)
  try {
    const freshDetail = await getProjectDetail(projectId)
    if (selectionVersion !== projectSelectionVersion || selectedProjectId !== projectId) return
    currentDetail = freshDetail
    if (previewProject?.repoRoot !== freshDetail.project.repoRoot || previewProject?.archivedAt !== freshDetail.project.archivedAt) {
      void directoryFindings.load(freshDetail.project)
    }
    if (changeVisit?.workstreamId === projectId && !changeVisit.ready) {
      changeVisit.previousViewedAt = freshDetail.project.view?.viewedAt
      changeVisit.ready = true
    }
    const changeBaselineMs = changeVisit?.previousViewedAt ? Date.parse(changeVisit.previousViewedAt) : Number.NaN
    changeSessionCount = freshDetail.sessions.filter((session) => !changeVisit?.previousViewedAt
      || (Number.isFinite(changeBaselineMs) && Date.parse(session.updatedAt) > changeBaselineMs)).length
    changeSessionLoad = 'loading'
    if (freshDetail.project.view?.terminalId && activeTerminalId === terminalBeforeFetch) {
      lastViewedTerminalIdsByWorkstream.set(projectId, freshDetail.project.view.terminalId)
    }
    syncProjectFromDetail(currentDetail.project)
    renderDetail(currentDetail, switchedWorkstreams ? cachedDetail : null)
    renderOverviewChat()
    finishViewScroll()
    if (
      switchedWorkstreams
      && options.restoreFocus
      && !cachedDetail
      && document.activeElement !== overviewChatQuestion
      && !(documentEditing && documentForm.contains(document.activeElement))
    ) {
      restoreWorkstreamPlaceFocus(projectId, { fallbackToView: true })
    }
    void loadWorkstreamOverviewExcerpts(currentDetail, selectionVersion)
    void loadInvestigations(projectId, selectionVersion)
    updateGlobalLaunchControls()
    if (!freshDetail.project.archivedAt) {
      markWorkstreamViewedIfNeeded(projectId, activeTerminalId, {
        project: freshDetail.project,
        onMarked: (view) => {
          if (selectedProjectId !== projectId) return
          freshDetail.project.view = view
          freshDetail.project.newSinceLastView = false
          syncProjectFromDetail(freshDetail.project)
        },
      })
    }
  } catch (error) {
    if (selectionVersion !== projectSelectionVersion || selectedProjectId !== projectId) return
    detailRoot.classList.remove('awaiting-detail')
    detailTitle.toggleAttribute('disabled', true)
    detailTitle.title = ''
    detailTitle.textContent = 'Could not load workstream'
    detailMeta.textContent = (error as Error).message
    detailMeta.title = (error as Error).message
    setAppNotice(`Could not load workstream: ${(error as Error).message}`)
    renderEmpty(detailTimeline, 'Failed to load this workstream. Refresh or re-select it from the sidebar to retry.')
  }
}

function renderDetailMeta(project: Project) {
  detailNewHere.classList.toggle('hidden', !!project.archivedAt || !!projectMoves.label(project.id))
  updateTerminalEditorVisibility(project)
  detailMeta.textContent = [
    compactPath(project.repoRoot),
    project.branch,
    project.handoffSourceHost ? `copied from ${project.handoffSourceHost}` : undefined,
    `active ${fmtRelative(project.lastUpdatedAt)}`,
    project.archivedAt ? `archived ${fmtRelative(project.archivedAt)}` : undefined,
  ].filter((part): part is string => Boolean(part)).join(' · ')
  detailMeta.title = project.repoRoot
}

function renderTerminalFocusButton(project: Project | null) {
  const focused = project && currentWorkstreamView === 'terminal' ? terminalFocusWorkstreamIds.has(project.id) : false
  terminalFocusButton.disabled = !project
  setButtonLabel(terminalFocusButton, focused ? 'Exit terminal focus' : 'Focus terminal')
  terminalFocusButton.classList.toggle('active-toggle', focused)
  terminalFocusButton.setAttribute('aria-pressed', focused ? 'true' : 'false')
  terminalFocusButton.title = focused ? 'Exit focused terminal and show sidebar.' : 'Focus terminal and hide sidebar.'
  terminalFocusButton.setAttribute('aria-label', focused ? 'Exit focused terminal' : 'Focus terminal')
}

function renderViewTabs() {
  if (currentWorkstreamView !== 'terminal') {
    closeTerminalMenus()
    releaseHudIframeFocus()
  }
  detailRoot.dataset.view = currentWorkstreamView
  for (const button of viewButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.view === currentWorkstreamView))
  }
}

function viewScroller() {
  return window.matchMedia('(max-width: 880px)').matches ? document.documentElement : contentRoot
}

function rememberViewScroll() {
  if (!selectedProjectId || !contentRoot.getClientRects().length) return
  const top = viewScroller().scrollTop
  if (top === pendingScrollTop) return
  // The recent files list above a document may arrive after the document.
  // Anchor a passage to the file itself once its controls have scrolled away.
  const readerTop = currentWorkstreamView === 'reader' && readerFile
    ? fileReaderContent.getBoundingClientRect().top : undefined
  viewScrollPositions.set(currentWorkstreamView + ':' + selectedProjectId, { top, readerTop })
}

function restoreViewScroll() {
  const saved = viewScrollPositions.get(currentWorkstreamView + ':' + selectedProjectId)
  const scroller = viewScroller()
  let target = saved?.top ?? 0
  if (saved?.readerTop !== undefined && saved.readerTop < 0 && readerFile) {
    target = Math.round(scroller.scrollTop + fileReaderContent.getBoundingClientRect().top - saved.readerTop)
  }
  scroller.scrollTop = target
  pendingScrollTop = scroller.scrollTop < target || (saved?.readerTop !== undefined && !readerFile)
    ? scroller.scrollTop : undefined
}

// A cached document can paint immediately. For a cold view, retry when
// the selected content arrives, unless the user has already moved.
function finishViewScroll(final = false) {
  if (pendingScrollTop === undefined) return
  if (viewScroller().scrollTop === pendingScrollTop) {
    restoreViewScroll()
    if (final) pendingScrollTop = undefined
  } else {
    pendingScrollTop = undefined
  }
}

function setWorkstreamView(view: WorkstreamView) {
  const changed = currentWorkstreamView !== view
  if (changed) rememberViewScroll()
  if (view !== 'overview') setKnowledgeOpen(false)
  if (view !== 'reader') hideReaderSelectionBar()
  currentWorkstreamView = view
  if (selectedProjectId && lastWorkstreamViews.get(selectedProjectId) !== view) {
    lastWorkstreamViews.set(selectedProjectId, view)
    saveStringRecord(LAST_WORKSTREAM_VIEWS_STORAGE_KEY, lastWorkstreamViews)
  }
  renderViewTabs()
  if (changed) renderWorkstreamLaunchLabels(currentDetail)
  applyTerminalFocus(currentDetail?.project ?? null)
  if (changed) restoreViewScroll()
  if (view === 'overview') {
    void directoryFindings.load(currentDetail?.project)
    if (selectedProjectId && !documentEditing) void loadWorkstreamDocument(selectedProjectId, projectSelectionVersion, true)
  } else if (view === 'reader') {
    if (readerRestorePending) void readReaderPath(true)
    if (selectedProjectId) void loadWorkstreamReadableFiles(selectedProjectId)
    ;(fileReaderForm.classList.contains('hidden') ? fileReaderContent : fileReaderPath).focus({ preventScroll: true })
  } else if (view === 'terminal') {
    if (selectedProjectId) void refreshSupervisorHud(selectedProjectId)
    scheduleTerminalFit()
  }
}

async function switchToPreviousWorkstream() {
  if (document.querySelector('dialog[open]')) return
  const targetId = workstreamVisitTracker.previousTarget(selectedProjectId, (id) => {
    const project = projects.find((entry) => entry.id === id)
    if (!project) return false
    if (project.archivedAt) return false
    if (projectMoves.label(id)) return false
    return true
  })
  if (!targetId) return
  const savedPlace = workstreamDrafts.getPlace(currentDraftHostKey(), targetId)
  await selectProject(targetId, savedPlace?.view, { restoreFocus: true })
}

async function jumpToNextWaitingTerminal() {
  if (document.querySelector('dialog[open]')) return
  const activeProjects = sortProjectsByActivity(
    projects.filter((project) => !project.archivedAt && !projectMoves.label(project.id)),
  )
  const entries = activeProjects.map((project) => {
    const tabs = [...terminalViews.values()]
      .filter((view) => view.record.workstreamId === project.id)
      .sort((a, b) => a.record.startedAt.localeCompare(b.record.startedAt))
    const terminalIds = tabs.map((view) => view.record.id)
    const waitingInTabOrder = tabs
      .filter((view) => view.record.status === 'running' && terminalNeedsInput(view))
      .map((view) => view.record.id)
    for (const id of projectNeedsInputTerminalIds(project)) {
      if (!waitingInTabOrder.includes(id)) waitingInTabOrder.push(id)
    }
    return {
      workstreamId: project.id,
      terminalIds: terminalIds.length ? terminalIds : waitingInTabOrder,
      waitingTerminalIds: waitingInTabOrder,
    }
  })
  const target = findNextWaitingTarget({
    entries,
    currentWorkstreamId: selectedProjectId,
    currentTerminalId: activeTerminalId,
    currentViewIsTerminal: currentWorkstreamView === 'terminal',
  })
  if (!target) return
  await jumpToNeedsInputTerminal(target.workstreamId, target.terminalId)
}

function orderedWorkstreamsForSwitcher(): Project[] {
  const byId = new Map(projects.map((project) => [project.id, project]))
  const order = switcherFrozenOrder ?? buildQuickSwitchOrder({
    sidebarProjectIds: projects.map((project) => project.id),
    recentProjectIds: workstreamVisitTracker.recentIds(selectedProjectId),
    currentProjectId: selectedProjectId,
    limit: projects.length,
  })
  const ordered: Project[] = []
  const seen = new Set<string>()
  for (const id of order) {
    const project = byId.get(id)
    if (!project || seen.has(id)) continue
    seen.add(id)
    ordered.push(project)
  }
  for (const project of projects) {
    if (seen.has(project.id)) continue
    seen.add(project.id)
    ordered.push(project)
  }
  return ordered
}

function resetSwitcherFileSearch() {
  switcherFileSearchGeneration += 1
  if (switcherFileSearchTimer !== null) {
    window.clearTimeout(switcherFileSearchTimer)
    switcherFileSearchTimer = null
  }
  switcherFileSearchFlush = null
  switcherPendingEnter = null
  switcherFileSearchWorkstreamId = null
  switcherFileSearchCompletedQuery = ''
  switcherFileSearchLoading = false
  switcherFileSearchPartial = false
  switcherFileSearchFallbackLocal = false
  switcherFileSearchResults = []
}

function maybeCompletePendingSwitcherEnter(
  openGeneration: number,
  searchGeneration: number,
  workstreamId: string,
  query: string,
) {
  const pending = switcherPendingEnter
  if (!pending) return
  if (
    pending.openGeneration !== openGeneration
    || pending.searchGeneration !== searchGeneration
    || pending.workstreamId !== workstreamId
    || pending.query !== query
    || !switcherDialog.open
    || switcherScope !== 'current'
    || selectedProjectId !== workstreamId
    || switcherQuery.value.trim() !== query
    || switcherUserMovedSelection
  ) {
    return
  }
  switcherPendingEnter = null
  if (switcherItems.length > 0) {
    void chooseSwitcherTarget(switcherIndex)
  }
}

function scheduleSwitcherFileSearch(rawQuery: string) {
  if (!switcherDialog.open || switcherScope !== 'current' || !selectedProjectId) {
    resetSwitcherFileSearch()
    return
  }
  const query = rawQuery.trim()
  if (!query) {
    resetSwitcherFileSearch()
    renderSwitcher(false)
    return
  }
  const workstreamId = selectedProjectId
  const openGeneration = switcherOpenGeneration
  const searchGeneration = ++switcherFileSearchGeneration
  if (switcherFileSearchTimer !== null) {
    window.clearTimeout(switcherFileSearchTimer)
    switcherFileSearchTimer = null
  }
  switcherFileSearchFlush = null
  switcherPendingEnter = null
  if (switcherFileSearchWorkstreamId !== workstreamId) {
    switcherFileSearchResults = []
    switcherFileSearchFallbackLocal = false
  }
  switcherFileSearchWorkstreamId = workstreamId
  switcherFileSearchCompletedQuery = ''
  switcherFileSearchLoading = true
  switcherFileSearchPartial = false
  renderSwitcher(switcherUserMovedSelection)

  let executed = false
  const executeSearch = () => {
    if (executed) return
    executed = true
    switcherFileSearchFlush = null
    if (
      searchGeneration !== switcherFileSearchGeneration
      || openGeneration !== switcherOpenGeneration
      || !switcherDialog.open
      || switcherScope !== 'current'
      || selectedProjectId !== workstreamId
      || switcherQuery.value.trim() !== query
    ) {
      return
    }
    const runSearch = window.gogoagent.workstreams.searchFiles
    if (typeof runSearch !== 'function') {
      switcherFileSearchLoading = false
      switcherFileSearchFallbackLocal = true
      renderSwitcher(switcherUserMovedSelection)
      maybeCompletePendingSwitcherEnter(openGeneration, searchGeneration, workstreamId, query)
      return
    }
    void runSearch(workstreamId, query, 30)
      .then((response) => {
        if (
          searchGeneration !== switcherFileSearchGeneration
          || openGeneration !== switcherOpenGeneration
          || !switcherDialog.open
          || switcherScope !== 'current'
          || selectedProjectId !== workstreamId
          || switcherQuery.value.trim() !== query
        ) {
          return
        }
        switcherFileSearchResults = response.files ?? []
        switcherFileSearchPartial = Boolean(response.partial)
        switcherFileSearchCompletedQuery = query
        switcherFileSearchLoading = false
        switcherFileSearchFallbackLocal = false
        // Drop any stale deleted recent suggestions that matched this query yet vanished on disk.
        if (!switcherFileSearchPartial && switcherFileSearchResults.length < 30 && selectedProjectId === workstreamId) {
          const validReturnedPaths = new Set(switcherFileSearchResults.map((file) => file.path))
          const beforeCount = readerSuggestedFiles.length
          readerSuggestedFiles = readerSuggestedFiles.filter((file) => (
            scoreWorkstreamFileMatch(query, file.name, file.displayPath) <= 0
            || validReturnedPaths.has(file.path)
          ))
          if (readerSuggestedFiles.length !== beforeCount) {
            renderRecentReadableFiles()
          }
        }
        renderSwitcher(switcherUserMovedSelection)
        maybeCompletePendingSwitcherEnter(openGeneration, searchGeneration, workstreamId, query)
      })
      .catch((error) => {
        if (
          searchGeneration !== switcherFileSearchGeneration
          || openGeneration !== switcherOpenGeneration
          || !switcherDialog.open
          || switcherScope !== 'current'
          || selectedProjectId !== workstreamId
        ) {
          return
        }
        switcherFileSearchLoading = false
        if (/ -> 404\b/.test((error as Error).message)) {
          switcherFileSearchFallbackLocal = true
        }
        renderSwitcher(switcherUserMovedSelection)
        maybeCompletePendingSwitcherEnter(openGeneration, searchGeneration, workstreamId, query)
      })
  }

  switcherFileSearchFlush = () => {
    if (switcherFileSearchTimer !== null) {
      window.clearTimeout(switcherFileSearchTimer)
      switcherFileSearchTimer = null
    }
    executeSearch()
  }

  switcherFileSearchTimer = window.setTimeout(() => {
    switcherFileSearchTimer = null
    executeSearch()
  }, SWITCHER_FILE_SEARCH_DEBOUNCE_MS)
}

function switcherTargets(query: string): SwitcherTarget[] {
  const workstream = currentDetail?.project
  const views: SwitcherTarget[] = switcherScope === 'current' && workstream
    ? viewButtons.map((button) => ({
        kind: 'view',
        title: button.textContent ?? '',
        detail: workstream.name,
        view: button.dataset.view as WorkstreamView,
      }))
    : []
  const terminals: SwitcherTarget[] = (switcherScope === 'current' ? terminalChoices() : [])
    .sort(({ view: a }, { view: b }) => {
      const priority = (view: TerminalView) => terminalNeedsInput(view) ? 2 : view.record.status === 'running' ? 1 : 0
      return priority(b) - priority(a)
        || (b.record.lastActivityAt ?? b.record.startedAt).localeCompare(a.record.lastActivityAt ?? a.record.startedAt)
    })
    .map(({ view, title, status }) => {
      const record = view.record
      const searchText = `${record.title} ${record.kind} ${record.status === 'running' ? 'running' : 'ended'}`
      return { kind: 'terminal', title, detail: status, id: record.id, searchText }
    })
  const trimmedQuery = query.trim()
  const hasQuery = Boolean(trimmedQuery)
  const rawDocs = switcherScope === 'current' && workstream ? readerSuggestedFiles : []
  const savedSet = new Set(workstream ? (readingFilesByWorkstream[workstream.id] ?? []) : [])

  let docs: SwitcherTarget[]
  if (!hasQuery) {
    docs = rawDocs.filter(isReaderDocumentFile).slice(0, 8).map((file) => ({
      kind: 'doc',
      title: file.name,
      detail: [savedSet.has(file.path) && 'Saved', readableFileSourceLabel(file.source), file.displayPath, fmtRelative(file.modifiedAt)].filter(Boolean).join(' · '),
      path: file.path,
    }))
  } else if (switcherScope === 'current' && workstream) {
    const byPath = new Map<string, {
      path: string
      name: string
      displayPath: string
      source: WorkstreamReadableFile['source']
      modifiedAt?: string
      saved: boolean
      recent: boolean
      score: number
    }>()
    const mergeCandidate = (entry: {
      path: string
      name: string
      displayPath: string
      source: WorkstreamReadableFile['source']
      modifiedAt?: string
      saved: boolean
      recent: boolean
    }) => {
      const score = scoreWorkstreamFileMatch(trimmedQuery, entry.name, entry.displayPath)
      if (score <= 0) return
      const existing = byPath.get(entry.path)
      if (!existing) {
        byPath.set(entry.path, { ...entry, score })
      } else {
        existing.saved = existing.saved || entry.saved
        existing.recent = existing.recent || entry.recent
        if (entry.source !== 'indexed' && existing.source === 'indexed') existing.source = entry.source
        if (!existing.modifiedAt && entry.modifiedAt) existing.modifiedAt = entry.modifiedAt
        if (score > existing.score) existing.score = score
      }
    }

    const authoritativeSidecar = switcherFileSearchWorkstreamId === workstream.id
      && !switcherFileSearchLoading
      && !switcherFileSearchFallbackLocal
      && switcherFileSearchCompletedQuery === trimmedQuery

    if (switcherFileSearchWorkstreamId === workstream.id) {
      for (const file of switcherFileSearchResults) {
        mergeCandidate({
          path: file.path,
          name: file.name,
          displayPath: file.displayPath,
          source: file.source,
          modifiedAt: file.modifiedAt,
          saved: Boolean(file.saved || savedSet.has(file.path)),
          recent: file.source !== 'indexed' && file.source !== 'saved',
        })
      }
    }
    // Merge local recent suggestions only while sidecar search is still running (or on 404 fallback),
    // so deleted recent files never linger after an authoritative sidecar response.
    if (!authoritativeSidecar) {
      for (const file of rawDocs) {
        mergeCandidate({
          path: file.path,
          name: file.name,
          displayPath: file.displayPath,
          source: file.source,
          modifiedAt: file.modifiedAt,
          saved: savedSet.has(file.path),
          recent: true,
        })
      }
    }
    if (switcherFileSearchFallbackLocal) {
      const rootPrefix = workstream.repoRoot.replace(/[\\/]+$/, '') + '/'
      for (const savedPath of savedSet) {
        const normalized = savedPath.replace(/\\/g, '/')
        const name = normalized.split('/').pop() || normalized
        const displayPath = normalized.startsWith(rootPrefix.replace(/\\/g, '/'))
          ? normalized.slice(rootPrefix.length)
          : name
        mergeCandidate({
          path: savedPath,
          name,
          displayPath,
          source: 'saved',
          saved: true,
          recent: false,
        })
      }
    }

    docs = [...byPath.values()]
      .sort((a, b) => (
        b.score - a.score
        || Number(b.saved) - Number(a.saved)
        || Number(b.recent) - Number(a.recent)
        || (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? '')
        || a.displayPath.length - b.displayPath.length
        || a.displayPath.localeCompare(b.displayPath)
      ))
      .slice(0, 30)
      .map((entry) => {
        const sourceLabel = entry.source === 'saved' ? '' : readableFileSourceLabel(entry.source)
        const detail = [
          entry.saved && 'Saved',
          sourceLabel,
          entry.displayPath,
          entry.modifiedAt && fmtRelative(entry.modifiedAt),
        ].filter(Boolean).join(' · ')
        return { kind: 'doc', title: entry.name, detail, path: entry.path }
      })
  } else {
    docs = []
  }

  const terms = trimmedQuery.toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const matches = (target: SwitcherTarget) => {
    const extra = target.kind === 'terminal' ? target.searchText : ''
    const text = `${target.kind} ${target.title} ${target.detail} ${extra}`.toLocaleLowerCase()
    return terms.every(term => text.includes(term))
  }

  if (switcherScope === 'workstreams') {
    const workstreams: SwitcherTarget[] = orderedWorkstreamsForSwitcher()
      .map((project) => {
        const status = projectStatus(project)
        return {
          kind: 'workstream',
          title: project.name,
          detail: [pinnedWorkstreamIds.has(project.id) && 'Pinned', projectMoves.label(project.id), status, compactPath(project.repoRoot), project.archivedAt && 'Archived'].filter(Boolean).join(' · '),
          id: project.id,
        }
      })
    if (terms.length) return workstreams.filter(matches).slice(0, 40)
    return workstreams.slice(0, 20)
  }

  if (!terms.length) {
    return [
      ...views,
      ...terminals.filter((target) => target.kind === 'terminal' && isRunningAgent(target.id)),
      ...docs,
      ...terminals.filter((target) => target.kind === 'terminal' && !isRunningAgent(target.id)),
    ]
  }

  const matchedViews = views.filter(matches)
  const matchedTerminals = terminals.filter(matches)
  return [...docs, ...matchedViews, ...matchedTerminals].slice(0, 40)
}

function switcherTargetKey(target: SwitcherTarget | undefined) {
  if (!target) return ''
  if (target.kind === 'view') return `view:${target.view}`
  if (target.kind === 'doc') return `doc:${target.path}`
  return `${target.kind}:${target.id}`
}

function renderSwitcher(preserveSelection: boolean | 'index' = false) {
  const previousKey = preserveSelection === true ? switcherTargetKey(switcherItems[switcherIndex]) : ''
  const query = switcherQuery.value.trim()
  switcherItems = switcherTargets(query)
  if (preserveSelection === true && previousKey) {
    const preservedIndex = switcherItems.findIndex((item) => switcherTargetKey(item) === previousKey)
    if (preservedIndex >= 0) switcherIndex = preservedIndex
    else switcherIndex = 0
  } else if (preserveSelection === false) {
    switcherIndex = 0
  }
  switcherIndex = Math.min(switcherIndex, Math.max(0, switcherItems.length - 1))
  if (!switcherItems.length) {
    const emptyMessage = switcherScope === 'workstreams'
      ? 'No matching workstreams.'
      : (query && switcherFileSearchLoading
          ? 'Searching workstream files…'
          : (query && switcherFileSearchPartial
              ? 'No matches in the scanned portion of this large folder (partial scan). Try a relative path or open by path in Reader.'
              : 'No matching views, terminals, or docs.'))
    renderEmpty(switcherResults, emptyMessage)
    return
  }
  const statusNote = switcherScope === 'current' && query
    ? (switcherFileSearchLoading
        ? '<p class="meta switcher-search-status" role="status">Searching workstream files…</p>'
        : switcherFileSearchPartial
          ? '<p class="meta switcher-search-status" role="status">Showing partial matches from a large folder.</p>'
          : '')
    : ''
  switcherResults.innerHTML = switcherItems.map((target, index) => `
    <button class="switcher-row${index === switcherIndex ? ' active' : ''}" type="button" data-switcher-index="${index}" ${index === switcherIndex ? 'aria-current="true"' : ''}>
      <span class="switcher-kind">${esc(target.kind)}</span>
      <span class="switcher-copy"><span class="switcher-name">${esc(target.title)}</span><span class="switcher-detail">${esc(target.detail)}</span></span>
    </button>
  `).join('') + statusNote
}

function openSwitcher(scope: 'workstreams' | 'current') {
  if (!switcherDialog.open && document.querySelector('dialog[open]')) return
  if (!switcherDialog.open) switcherReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const openGeneration = ++switcherOpenGeneration
  switcherUserMovedSelection = false
  resetSwitcherFileSearch()
  switcherScope = scope === 'current' && !currentDetail && !currentWorkstreamTerminals().length ? 'workstreams' : scope
  switcherDialog.dataset.scope = switcherScope
  switcherTitle.textContent = switcherScope === 'workstreams' ? 'Switch workstream' : `Switch within ${currentDetail?.project.name ?? 'this workstream'}`
  switcherQuery.placeholder = switcherScope === 'workstreams' ? 'Find a workstream…' : 'Find a view, terminal, or doc…'
  switcherHelp.textContent = switcherScope === 'workstreams'
    ? '↑↓ choose · Enter open · Alt+P pin · Alt+↑↓ order pinned · Esc close'
    : '↑↓ choose · Enter open · Esc close · Ctrl/Cmd+Shift+P for workstreams'
  switcherQuery.value = ''
  switcherIndex = 0
  switcherFrozenOrder = switcherScope === 'workstreams'
    ? buildQuickSwitchOrder({
        sidebarProjectIds: projects.map((project) => project.id),
        recentProjectIds: workstreamVisitTracker.recentIds(selectedProjectId),
        currentProjectId: selectedProjectId,
        limit: projects.length,
      })
    : null
  renderSwitcher()
  if (switcherScope === 'current' && selectedProjectId) {
    const targetWorkstreamId = selectedProjectId
    void loadWorkstreamReadableFiles(targetWorkstreamId).then(() => {
      if (
        openGeneration === switcherOpenGeneration
        && switcherDialog.open
        && switcherScope === 'current'
        && selectedProjectId === targetWorkstreamId
      ) {
        renderSwitcher(switcherQuery.value.trim() ? switcherUserMovedSelection : true)
      }
    })
  }
  if (switcherScope === 'current' && currentWorkstreamView === 'overview') {
    const activeAgent = switcherItems.findIndex((item) => {
      if (item.kind !== 'terminal') return false
      const view = terminalViews.get(item.id)
      return view?.record.kind !== 'shell' && view?.record.status === 'running'
    })
    if (activeAgent >= 0) {
      switcherIndex = activeAgent
      renderSwitcher('index')
    }
  }
  if (!switcherDialog.open) switcherDialog.showModal()
  switcherQuery.focus()
}

let keyboardHelpReturnFocus: HTMLElement | null = null

function openKeyboardHelp() {
  if (keyboardHelpDialog.open || document.querySelector('dialog[open]')) return
  keyboardHelpReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  if (!keyboardHelpDialog.open) keyboardHelpDialog.showModal()
}

keyboardHelpDialog.addEventListener('close', () => {
  const target = keyboardHelpReturnFocus
  keyboardHelpReturnFocus = null
  if (target?.isConnected) target.focus()
})

async function chooseSwitcherTarget(index: number) {
  const target = switcherItems[index]
  if (!target) return
  switcherSelecting = true
  switcherDialog.close()
  try {
    if (target.kind === 'terminal') {
      const view = terminalViews.get(target.id)
      if (view) await openTerminalWorkstream(view.record)
    } else if (target.kind === 'doc') {
      await openFileReader(target.path, selectedProjectId, activeTerminalId)
    } else if (target.kind === 'workstream') {
      if (projectMoves.route(target.id)) return
      const savedPlace = workstreamDrafts.getPlace(currentDraftHostKey(), target.id)
      if (selectedProjectId !== target.id) await selectProject(target.id, savedPlace?.view, { restoreFocus: true })
      if (selectedProjectId !== target.id) return
      restoreWorkstreamPlaceFocus(target.id, { fallbackToView: true })
    } else if (target.view === 'terminal' && activeTerminalId && terminalViews.has(activeTerminalId)) {
      selectTerminal(activeTerminalId)
    } else {
      setWorkstreamView(target.view)
      if (target.view !== 'reader') workstreamViewTabs.querySelector<HTMLButtonElement>(`[data-view="${target.view}"]`)?.focus({ preventScroll: true })
    }
  } catch (error) {
    setAppNotice(`Could not switch: ${(error as Error).message}`)
  }
}

function applyTerminalFocus(project: Project | null) {
  const focused = project && currentWorkstreamView === 'terminal' ? terminalFocusWorkstreamIds.has(project.id) : false
  detailRoot.classList.toggle('terminal-focus', focused)
  appShell.classList.toggle('terminal-focused', focused)
  renderTerminalFocusButton(project)
  const view = activeTerminalId ? terminalViews.get(activeTerminalId) : undefined
  if (currentWorkstreamView === 'terminal' && view) {
    scheduleTerminalFit(view)
  }
}

function toggleTerminalFocus() {
  const project = currentDetail?.project
  if (!project) return
  const wasFocused = currentWorkstreamView === 'terminal' && terminalFocusWorkstreamIds.has(project.id)
  if (wasFocused) {
    terminalFocusWorkstreamIds.delete(project.id)
    saveStringSet(TERMINAL_FOCUS_WORKSTREAMS_STORAGE_KEY, terminalFocusWorkstreamIds)
    applyTerminalFocus(project)
  } else {
    terminalFocusWorkstreamIds.add(project.id)
    saveStringSet(TERMINAL_FOCUS_WORKSTREAMS_STORAGE_KEY, terminalFocusWorkstreamIds)
    setWorkstreamView('terminal')
    applyTerminalFocus(project)
  }
}

function renderDetail(detail: ProjectDetail, previous?: ProjectDetail | null) {
  const { project } = detail
  setRenameEditing(false)
  renameStatus.textContent = ''
  detailRoot.classList.remove('terminal-only', 'awaiting-detail')
  renderViewTabs()
  detailTitle.textContent = project.name
  detailSubtitle.textContent = project.archivedAt ? 'Archived workstream' : project.draft ? 'Draft workstream' : ''
  const archivePending = pendingArchives.has(project.id)
  detailTitle.toggleAttribute('disabled', archivePending)
  detailTitle.title = archivePending ? 'Archiving workstream…' : project.name + ' · Click to rename'
  renameWorkstreamButton.disabled = archivePending
  suggestTitleButton.disabled = archivePending
  stateEditButton.disabled = archivePending
  renderDetailMeta(project)
  applyTerminalFocus(project)
  archiveWorkstreamButton.innerHTML = project.archivedAt ? buttonContent('archive-restore', 'Restore') : buttonContent('archive', 'Archive')
  archiveWorkstreamButton.disabled = archivePending
  archiveWorkstreamButton.title = project.archivedAt
    ? 'Restore this workstream to the active list.'
    : 'Archive this workstream and hide it from the default list.'
  archiveWorkstreamButton.setAttribute('aria-label', project.archivedAt ? 'Restore workstream' : 'Archive workstream')
  archiveWorkstreamButton.classList.toggle('danger-button', !project.archivedAt)

  renderTerminalTabs()
  renderQuickReadButton()
  // Keep the article and already loaded timeline in place when revalidating a cached workstream.
  const sessionsChanged = !previous || previous.sessions.length !== detail.sessions.length
    || detail.sessions.some((session, index) => {
      const old = previous.sessions[index]
      return session.id !== old.id || session.updatedAt !== old.updatedAt || session.title !== old.title
        || session.metadataOnly !== old.metadataOnly || session.lessonCount !== old.lessonCount
    })
  if (sessionsChanged || previous?.project.name !== project.name || previous?.project.lastUpdatedAt !== project.lastUpdatedAt) {
    renderWorkstreamDocument()
  }
  if (sessionsChanged) renderTimeline(detail)
  renderRefinedLessons(detail.refinedLessons)
  renderTouchedPaths(detail.touchedPaths)
}

function updateTimelineControls() {
  const sessions = currentDetail?.sessions ?? []
  const hasSessions = sessions.some((session) => !session.metadataOnly)
  renderTimelineOrderButton(sessions.length > 0)
  timelineToggleAllButton.disabled = !hasSessions
  if (!hasSessions) {
    timelineToggleAllButton.innerHTML = buttonContent('chevron-right', 'Collapse')
    timelineToggleAllButton.title = 'Collapse timeline chats.'
    return
  }

  const allCollapsed = sessions.every((session) => session.metadataOnly || isTimelineCollapsed(session.id))
  timelineToggleAllButton.innerHTML = buttonContent(allCollapsed ? 'chevron-down' : 'chevron-right', allCollapsed ? 'Expand' : 'Collapse')
  timelineToggleAllButton.title = allCollapsed ? 'Expand timeline chats.' : 'Collapse timeline chats.'
}

function renderTimelineOrderButton(enabled = (currentDetail?.sessions.length ?? 0) > 0) {
  const oldestFirst = sessionOrder === 'oldest-first'
  const currentLabel = oldestFirst ? 'Oldest first' : 'Newest first'
  const nextLabel = oldestFirst ? 'newest first' : 'oldest first'
  timelineOrderButton.disabled = !enabled
  timelineOrderButton.innerHTML = iconMarkup(oldestFirst ? 'arrow-down' : 'arrow-up')
  timelineOrderButton.title = `${currentLabel}. Click to show ${nextLabel}.`
  timelineOrderButton.setAttribute('aria-label', `Timeline order: ${currentLabel}. Click to show ${nextLabel}.`)
}

function renderCandidatePills(candidates: ExtractionCandidate[]) {
  if (!candidates.length) return ''
  return `
    <div class="timeline-pills">
      ${candidates
        .slice(0, 5)
        .map((candidate) => `<span class="badge">${esc(candidate.kind)}</span>`)
        .join('')}
    </div>
  `
}

function renderSessionEvidence(artifacts: ArtifactRecord[]) {
  const evidence = artifacts
    .filter((artifact) => artifact.kind === 'command' || artifact.kind === 'tool_call')
    .slice(0, 6)
  if (!evidence.length) return ''
  return `
    <div class="timeline-evidence">
      ${evidence
        .map(
          (artifact) =>
            `<span class="evidence-chip evidence-${esc(artifact.evidence ?? 'mentioned')}">${esc(clampText(artifact.detail ?? artifact.label, 84))}</span>`,
        )
        .join('')}
    </div>
  `
}

function groupTimelineMessages(messages: SessionMessageRecord[]): TimelineMessageGroup[] {
  const groups: TimelineMessageGroup[] = []
  for (const message of messages) {
    const previous = groups[groups.length - 1]
    if (previous?.role === message.role) {
      previous.messages.push(message)
    } else {
      groups.push({ role: message.role, messages: [message] })
    }
  }
  return groups
}

function timelineMessageGroupId(sessionId: string, group: TimelineMessageGroup) {
  const ids = group.messages.map((message) => message.id).sort().join('|')
  return `${sessionId}:${group.role}:${ids}`
}

function timelineGroupTitle(group: TimelineMessageGroup) {
  if (group.role === 'user') return group.messages.length > 1 ? `You · ${group.messages.length} messages` : 'You'
  if (group.role === 'assistant') return group.messages.length > 1 ? `Claude response · ${group.messages.length} parts` : 'Claude response'
  if (group.role === 'terminal') return group.messages.length > 1 ? `Terminal · ${group.messages.length} entries` : 'Terminal'
  return 'System'
}

const sessionDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })
const messageTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function displayDateRange(first: string, last: string, format = sessionDate) {
  const start = Date.parse(first)
  const end = Date.parse(last)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '—'
  if (start === end) return format.format(start)
  return format.formatRange(Math.min(start, end), Math.max(start, end))
}

function renderMessageTime(first: string, last = first) {
  const exact = first === last ? first : `${first} – ${last}`
  return `<time datetime="${esc(first)}" title="${esc(exact)}">${esc(displayDateRange(first, last, messageTime))}</time>`
}

function timelineGroupTimestamp(group: TimelineMessageGroup) {
  const timestamps = group.messages.map((message) => message.timestamp).sort()
  return renderMessageTime(timestamps[0], timestamps[timestamps.length - 1])
}

function timelineGroupExcerpt(group: TimelineMessageGroup) {
  const maxLength = group.role === 'user' ? 240 : group.role === 'terminal' ? 200 : 220
  return clampText(group.messages.map((message) => message.text).join(' '), maxLength)
}

function timelineGroupIsExpandable(group: TimelineMessageGroup, excerpt: string) {
  const normalized = group.messages.map((message) => message.text).join(' ').replace(/\s+/g, ' ').trim()
  return group.messages.length > 1 || normalized !== excerpt
}

function renderTimelineGroupFull(group: TimelineMessageGroup) {
  if (group.messages.length === 1) {
    return `<p>${esc(group.messages[0]?.text.trim() || '—')}</p>`
  }

  return `
    <div class="timeline-message-parts">
      ${group.messages
        .map((message) => `
          <div class="timeline-message-part">
            <span class="timeline-message-part-marker" aria-hidden="true">&gt;</span>
            <p>${esc(message.text.trim() || '—')}</p>
          </div>
        `)
        .join('')}
    </div>
  `
}

function renderTimelineCardToggle(cardId: string, expanded: boolean) {
  return `
    <button
      class="icon-button secondary-button timeline-card-toggle"
      type="button"
      data-card-id="${esc(cardId)}"
      aria-expanded="${expanded ? 'true' : 'false'}"
      title="${expanded ? 'Show less.' : 'Show full text.'}"
      aria-label="${expanded ? 'Show less' : 'Show full text'}"
    >
      ${iconMarkup(expanded ? 'chevron-down' : 'chevron-right')}
    </button>
  `
}

function renderTimelineMessageGroup(
  sessionId: string,
  group: TimelineMessageGroup,
  candidates: ExtractionCandidate[],
) {
  const role = group.role
  const cardId = timelineMessageGroupId(sessionId, group)
  const expanded = expandedTimelineCards.has(cardId)
  const title = timelineGroupTitle(group)
  const excerpt = timelineGroupExcerpt(group)
  const expandable = timelineGroupIsExpandable(group, excerpt)
  return `
    <article class="timeline-event timeline-message timeline-message-group timeline-${esc(role)}${expanded ? ' expanded' : ''}" data-card-id="${esc(cardId)}">
      <div class="timeline-dot"></div>
      <div class="timeline-card">
        <div class="timeline-card-header">
          <span class="role-chip role-${esc(role)}">${esc(title)}</span>
          <div class="timeline-card-header-actions">
            <span class="meta">${timelineGroupTimestamp(group)}</span>
            ${expandable ? renderTimelineCardToggle(cardId, expanded) : ''}
          </div>
        </div>
        <div class="timeline-message-excerpt">
          <p>${esc(excerpt || '—')}</p>
        </div>
        ${
          expandable
            ? `<div class="timeline-message-full">${renderTimelineGroupFull(group)}</div>`
            : ''
        }
        ${renderCandidatePills(candidates)}
      </div>
    </article>
  `
}

function orderedTimelineMessages(messages: SessionMessageRecord[]) {
  const timelineMessages = messages.filter((message) => (
    message.role === 'user' || message.role === 'assistant' || message.role === 'terminal'
  )).filter((message) => !isTimelineNoiseMessage(message))

  const alreadyChronological = timelineMessages.every((message, index) => (
    index === 0 || timelineMessages[index - 1].timestamp <= message.timestamp
  ))
  if (!alreadyChronological) {
    timelineMessages.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
  }

  return sessionOrder === 'oldest-first' ? timelineMessages : timelineMessages.reverse()
}

function renderSessionResumeButton(session: SessionRecord) {
  const kind = nativeResumeKind(session)
  if (!kind) return ''
  const label = terminalLabel(kind)
  return `<button class="small-button timeline-resume-button" type="button" data-session-id="${esc(session.id)}" data-agent-kind="${kind}" ${resumeAttributes(kind, 'Resume this ' + label + ' conversation.')}>${buttonContent(terminalKindIcon(kind), 'Resume ' + label)}</button>`
}

function renderTimelineHeader(session: SessionRecord, index: number, extra = '') {
  const collapsed = isTimelineCollapsed(session.id)
  const count = session.messageCount
  const summary = session.metadataOnly
    ? 'Message history stays in Antigravity'
    : `${count} message${count === 1 ? '' : 's'} · ${session.toolCallCount} tools · ${fmtNumber(session.tokenCount)} tokens`
  const lessons = session.lessonCount ?? 0
  return `
    <article class="timeline-event timeline-boundary">
      <div class="timeline-dot"></div>
      <div class="timeline-card">
        <div class="timeline-card-header">
          <div>
            <p class="eyebrow">Session ${index + 1}</p>
            <h3>${esc(session.title || session.id)}</h3>
          </div>
          <div class="button-row timeline-session-actions">
            ${renderSessionResumeButton(session)}
            ${session.metadataOnly ? '' : `
              <button
                class="small-button timeline-toggle-button"
                type="button"
                data-session-id="${esc(session.id)}"
                aria-expanded="${!collapsed}"
                title="${collapsed ? 'Show this chat in the timeline.' : 'Hide this chat in the timeline.'}"
              >${buttonContent(collapsed ? 'chevron-right' : 'chevron-down', collapsed ? 'Show' : 'Hide')}</button>
              <button class="small-button timeline-session-button" type="button" data-session-id="${esc(session.id)}" title="Open the full transcript for this session.">${buttonContent('book-open', 'Transcript')}</button>`}
          </div>
        </div>
        <p class="meta">${esc(displayDateRange(session.startedAt, session.updatedAt))} · ${summary}${lessons ? ` · ${lessons} lesson${lessons === 1 ? '' : 's'}` : ''}</p>
        ${session.cwd === currentDetail?.project.repoRoot ? '' : `<p class="meta mono" title="${esc(session.cwd)}">${esc(compactPath(session.cwd))}</p>`}
        ${extra}
      </div>
    </article>
  `
}

function renderTimelineSession(detail: SessionDetail, index: number) {
  const messages = orderedTimelineMessages(detail.messages)
  const messageGroups = groupTimelineMessages(messages)
  const visibleGroups = messageGroups.slice(0, 28)
  const candidatesByMessage = new Map<string, ExtractionCandidate[]>()
  for (const candidate of detail.candidates) {
    if (!candidate.sourceMessageId) continue
    const group = candidatesByMessage.get(candidate.sourceMessageId) ?? []
    group.push(candidate)
    candidatesByMessage.set(candidate.sourceMessageId, group)
  }
  const sessionCandidates = detail.candidates.filter((candidate) => candidate.kind !== 'summary')
  const overflow = messageGroups.slice(visibleGroups.length).reduce((sum, group) => sum + group.messages.length, 0)

  return `
    <section class="timeline-session" data-session-id="${esc(detail.session.id)}">
      ${renderTimelineHeader(detail.session, index, renderCandidatePills(sessionCandidates) + renderSessionEvidence(detail.artifacts))}
      ${visibleGroups.map((group) => renderTimelineMessageGroup(
        detail.session.id,
        group,
        group.messages.flatMap((message) => candidatesByMessage.get(message.id) ?? []),
      )).join('')}
      ${overflow > 0 ? `
        <article class="timeline-event timeline-overflow">
          <div class="timeline-dot"></div>
          <div class="timeline-card">
            <p class="meta">${overflow} more message${overflow === 1 ? '' : 's'} in the transcript.</p>
          </div>
        </article>` : ''}
    </section>
  `
}

function renderTimelineSessionPlaceholder(session: SessionRecord, index: number) {
  const collapsed = session.metadataOnly || isTimelineCollapsed(session.id)
  return `
    <section class="timeline-session ${collapsed ? 'collapsed' : 'timeline-loading'}" data-session-id="${esc(session.id)}">
      ${renderTimelineHeader(session, index)}
    </section>
  `
}

function renderTimelineSessionError(session: SessionRecord, index: number, error: unknown) {
  const message = `<p class="meta">Timeline failed to load: ${esc((error as Error).message)}</p>`
  return `
    <section class="timeline-session" data-session-id="${esc(session.id)}">
      ${renderTimelineHeader(session, index, message)}
    </section>
  `
}

function replaceTimelineSession(sessionId: string, html: string) {
  const selector = `.timeline-session[data-session-id="${CSS.escape(sessionId)}"]`
  const existing = detailTimeline.querySelector<HTMLElement>(selector)
  if (!existing) return
  const focused = existing.querySelector('button:focus')
  timelineObserver?.unobserve(existing)
  existing.outerHTML = html
  const replacement = detailTimeline.querySelector<HTMLElement>(selector)
  if (focused) {
    const action = focused.classList.contains('timeline-toggle-button') ? '.timeline-toggle-button'
      : focused.classList.contains('timeline-resume-button') ? '.timeline-resume-button' : '.timeline-session-button'
    replacement?.querySelector<HTMLButtonElement>(action)?.focus({ preventScroll: true })
  }
  if (currentWorkstreamView === 'activity') finishViewScroll()
  return replacement
}

function setTimelineCardExpanded(card: HTMLElement, expanded: boolean) {
  const cardId = card.dataset.cardId
  if (!cardId) return
  if (expanded) expandedTimelineCards.add(cardId)
  else expandedTimelineCards.delete(cardId)

  card.classList.toggle('expanded', expanded)
  const button = card.querySelector<HTMLButtonElement>('.timeline-card-toggle')
  if (!button) return
  button.innerHTML = iconMarkup(expanded ? 'chevron-down' : 'chevron-right')
  button.setAttribute('aria-expanded', expanded ? 'true' : 'false')
  button.title = expanded ? 'Show less.' : 'Show full text.'
  button.setAttribute('aria-label', expanded ? 'Show less' : 'Show full text')
}

function handleTimelineClick(event: MouseEvent) {
  const target = event.target
  if (!(target instanceof Element)) return
  const button = target.closest<HTMLButtonElement>('.timeline-session-button, .timeline-toggle-button, .timeline-card-toggle, .timeline-resume-button')
  if (!button || !detailTimeline.contains(button)) return

  if (button.classList.contains('timeline-card-toggle')) {
    const card = button.closest<HTMLElement>('.timeline-message-group')
    if (!card) return
    setTimelineCardExpanded(card, !card.classList.contains('expanded'))
    return
  }

  const sessionId = button.dataset.sessionId
  if (!sessionId) return
  if (button.classList.contains('timeline-resume-button')) {
    const kind = button.dataset.agentKind
    if (kind === 'claude' || kind === 'codex' || kind === 'agy') void createTerminal(kind, sessionId)
  } else if (button.classList.contains('timeline-session-button')) {
    void openSessionTranscript(sessionId)
  } else {
    toggleTimelineSession(sessionId)
  }
}

function timelineTaskKey(task: TimelineLoadTask) {
  return `${task.renderVersion}:${task.session.id}`
}

async function loadTimelineTask(task: TimelineLoadTask) {
  const isCurrent = () => timelineRenderVersion === task.renderVersion &&
    currentDetail?.project.id === task.projectId && !isTimelineCollapsed(task.session.id)
  if (!isCurrent()) return

  try {
    const sessionDetail = await getSessionDetail(task.session.id)
    if (!isCurrent()) return
    replaceTimelineSession(task.session.id, renderTimelineSession(sessionDetail, task.index))
    if (currentDetail) renderWorkstreamDigest(currentDetail)
  } catch (error) {
    if (!isCurrent()) return
    replaceTimelineSession(task.session.id, renderTimelineSessionError(task.session, task.index, error))
    if (currentDetail) renderWorkstreamDigest(currentDetail)
  }
}

function pumpTimelineLoadQueue() {
  while (timelineLoadsInFlight < TIMELINE_DETAIL_CONCURRENCY && timelineLoadQueue.length > 0) {
    const task = timelineLoadQueue.shift()
    if (!task) return
    if (timelineRenderVersion !== task.renderVersion || currentDetail?.project.id !== task.projectId) {
      queuedTimelineSessionIds.delete(timelineTaskKey(task))
      continue
    }
    timelineLoadsInFlight += 1
    void loadTimelineTask(task).finally(() => {
      timelineLoadsInFlight -= 1
      queuedTimelineSessionIds.delete(timelineTaskKey(task))
      pumpTimelineLoadQueue()
    })
  }
}

function queueTimelineTask(task: TimelineLoadTask) {
  const key = timelineTaskKey(task)
  if (queuedTimelineSessionIds.has(key)) return
  queuedTimelineSessionIds.add(key)
  timelineLoadQueue.push(task)
  pumpTimelineLoadQueue()
}

function renderTimeline(detail: ProjectDetail) {
  const renderVersion = ++timelineRenderVersion
  const projectId = detail.project.id
  const sessions = sortSessionsForDisplay(detail.sessions)
  // The default follows recent activity, independent of the chosen display order.
  latestTimelineSessionId = detail.sessions.reduce<SessionRecord | undefined>((latest, session) => {
    if (session.metadataOnly) return latest
    return !latest || session.updatedAt > latest.updatedAt ? session : latest
  }, undefined)?.id
  updateTimelineControls()
  timelineObserver?.disconnect()
  timelineObserver = null
  timelineLoadQueue = []
  queuedTimelineSessionIds = new Set()
  if (!sessions.length) {
    renderEmpty(detailTimeline, 'No session timeline available.')
    return
  }

  detailTimeline.innerHTML = sessions
    .map((session, index) => renderTimelineSessionPlaceholder(session, index))
    .join('')

  const taskBySessionId = new Map(sessions.map((session, index) => [
    session.id,
    { session, index, renderVersion, projectId } satisfies TimelineLoadTask,
  ]))
  const loadableElements = [...detailTimeline.querySelectorAll<HTMLElement>('.timeline-session.timeline-loading')]

  if (!('IntersectionObserver' in window)) {
    for (const element of loadableElements) {
      const task = element.dataset.sessionId ? taskBySessionId.get(element.dataset.sessionId) : undefined
      if (task) queueTimelineTask(task)
    }
    return
  }

  timelineObserver = new IntersectionObserver((entries, observer) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      const element = entry.target as HTMLElement
      observer.unobserve(element)
      const task = element.dataset.sessionId ? taskBySessionId.get(element.dataset.sessionId) : undefined
      if (task) queueTimelineTask(task)
    }
  }, {
    root: contentRoot,
    rootMargin: `${TIMELINE_LAZY_ROOT_MARGIN_PX}px 0px`,
  })
  for (const element of loadableElements) timelineObserver.observe(element)
}

function renderRefinedLessons(lessons: RefinedLesson[]) {
  if (!lessons.length) {
    renderEmpty(detailRefined, 'No refined lessons yet.')
    return
  }
  detailRefined.innerHTML = lessons
    .map((lesson) => {
      const scopeChip = `<span class="badge subtle">${esc(lesson.scope)}</span>`
      return `
        <div class="compact-item">
          <h3>${esc(lesson.rule)}</h3>
          <p class="meta">${esc(lesson.why)}</p>
          <span class="chip-row">${scopeChip}</span>
        </div>
      `
    })
    .join('')
}

function renderTouchedPaths(paths: WorkLocationRecord[]) {
  if (!paths.length) {
    renderEmpty(detailPaths, 'No meaningful work areas yet.')
    return
  }
  const visible = paths.slice(0, 12)
  const hiddenCount = paths.length - visible.length
  detailPaths.innerHTML = [
    ...visible.map(
      (loc) => {
        const writeCount = loc.writeCount ?? 0
        const readCount = loc.readCount ?? 0
        const pieces = [
          writeCount > 0 ? `${fmtNumber(writeCount)} write${writeCount === 1 ? '' : 's'}` : '',
          readCount > 0 ? `${fmtNumber(readCount)} read${readCount === 1 ? '' : 's'}` : '',
          (loc.activeMs ?? 0) > 0 ? `${fmtDuration(loc.activeMs)} active` : '',
          `${fmtRelative(loc.lastActivityAt)}`,
        ].filter(Boolean)
        return `
        <div class="compact-item">
          <h3 title="${esc(loc.path)}">${esc(compactPath(loc.path))}</h3>
          <p class="meta">
            <span class="evidence-chip evidence-${esc(loc.evidence)}">${esc(loc.evidence)}</span>
            · ${pieces.map(esc).join(' · ')}
          </p>
        </div>
      `
      },
    ),
    hiddenCount > 0
      ? `<p class="meta compact-note">${hiddenCount} lower-ranked work area${hiddenCount === 1 ? '' : 's'} hidden.</p>`
      : '',
  ].join('')
}

function saveTimelineChoices() {
  saveStringSet(COLLAPSED_TIMELINE_SESSIONS_STORAGE_KEY, collapsedTimelineSessions)
  saveStringSet(EXPANDED_TIMELINE_SESSIONS_STORAGE_KEY, expandedTimelineSessions)
}

function toggleTimelineSession(sessionId: string) {
  if (!currentDetail) return
  const session = currentDetail.sessions.find((item) => item.id === sessionId)
  if (!session || session.metadataOnly) return
  const collapsed = !isTimelineCollapsed(sessionId)
  setTimelineCollapsed(sessionId, collapsed)
  saveTimelineChoices()
  // Keep the other conversations mounted so expanding an older one doesn't jump the scroll position.
  const index = Array.from(detailTimeline.children).findIndex((row) => row.getAttribute('data-session-id') === sessionId)
  if (!timelineObserver || index < 0) return renderTimeline(currentDetail)
  const row = replaceTimelineSession(sessionId, renderTimelineSessionPlaceholder(session, index))
  if (row && !collapsed) timelineObserver.observe(row)
  updateTimelineControls()
}

function toggleAllTimelineSessions() {
  if (!currentDetail) return
  const sessions = currentDetail.sessions.filter((session) => !session.metadataOnly)
  const collapse = sessions.some((session) => !isTimelineCollapsed(session.id))
  for (const session of sessions) setTimelineCollapsed(session.id, collapse)
  saveTimelineChoices()
  renderTimeline(currentDetail)
}

function renderSettingsControls() {
  for (const input of appearanceInputs) input.checked = input.value === appearance
  sessionOrderOldestInput.checked = sessionOrder === 'oldest-first'
  sessionOrderNewestInput.checked = sessionOrder === 'newest-first'
  contextClaudeToCodexInput.checked = contextSharingSettings.claudeToCodex
  contextCodexToClaudeInput.checked = contextSharingSettings.codexToClaude
  automaticWorkstreamNamingInput.checked = automaticNamingEnabled
  renderAutoDocumentControls()
  renderTimelineOrderButton()
}

function setSessionOrder(order: SessionOrder) {
  if (sessionOrder === order) return
  sessionOrder = order
  localStorage.setItem(SESSION_ORDER_STORAGE_KEY, order)
  renderSettingsControls()
  if (currentDetail) renderTimeline(currentDetail)
}

function setContextSharing(patch: Partial<ContextSharingSettings>) {
  contextSharingSettings = { ...contextSharingSettings, ...patch }
  saveContextSharingSettings()
  renderSettingsControls()
}

function setAutomaticNamingEnabled(enabled: boolean) {
  automaticNamingEnabled = enabled
  localStorage.setItem(AUTO_NAMING_ENABLED_STORAGE_KEY, String(enabled))
  renderSettingsControls()
  if (enabled) {
    labelWorkstreamsStatus.textContent = 'Automatic naming enabled. Checking new workstreams...'
    autoNameNewWorkstreams()
  } else if (!labelJobInFlight) {
    labelWorkstreamsStatus.textContent = 'Automatic naming is off. Use Improve names whenever you want it.'
  }
}

function normalizeResumeMessageText(text: string) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function clampResumeBlock(text: string, maxChars: number) {
  const normalized = normalizeResumeMessageText(text)
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trim()}…`
}

function isUsefulResumeMessage(message: SessionMessageRecord) {
  const text = normalizeResumeMessageText(message.text)
  if (!text) return false
  if (message.role === 'system') return false
  if (text === '[Request interrupted by user]') return false
  if (text.startsWith('<local-command-caveat>')) return false
  if (text.startsWith('<local-command-stdout>')) return false
  if (text.includes('<command-name>') || text.includes('<command-message>')) return false
  return true
}

async function buildResumeTranscriptContext(detail: ProjectDetail) {
  const recentSessions = detail.sessions
    .slice()
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .slice(-RESUME_TRANSCRIPT_SESSION_LIMIT)

  if (!recentSessions.length) return ['- No prior transcript messages available.']

  const details = await Promise.all(
    recentSessions.map(async (session) => {
      try {
        return await getSessionDetail(session.id)
      } catch {
        return null
      }
    }),
  )

  const messages = details
    .filter((entry): entry is SessionDetail => entry !== null)
    .flatMap((entry) =>
      entry.messages
        .filter(isUsefulResumeMessage)
        .map((message) => ({ session: entry.session, message })),
    )
    .sort((a, b) => a.message.timestamp.localeCompare(b.message.timestamp))
    .slice(-RESUME_TRANSCRIPT_MESSAGE_LIMIT)

  if (!messages.length) return ['- No useful transcript messages available.']

  const lines: string[] = []
  let remainingChars = RESUME_TRANSCRIPT_CHAR_BUDGET
  for (const { session, message } of messages) {
    if (remainingChars <= 0) break

    const header = `[${message.timestamp}] ${message.role.toUpperCase()} · ${clampText(session.title || session.id, 80)}`
    const body = clampResumeBlock(message.text, Math.min(RESUME_TRANSCRIPT_MESSAGE_CHARS, remainingChars))
    if (!body) continue
    lines.push(header, body, '')
    remainingChars -= header.length + body.length + 2
  }

  return lines.length ? lines : ['- Transcript messages were too large to include.']
}

function bridgeSourceLabel(targetKind: AgentTerminalKind) {
  return targetKind === 'codex' ? 'Claude Code' : 'Codex'
}

function bridgeTargetLabel(targetKind: AgentTerminalKind) {
  return targetKind === 'codex' ? 'Codex' : 'Claude Code'
}

async function buildBridgeContext(detail: ProjectDetail, targetKind: AgentTerminalKind) {
  const state = effectiveWorkstreamState(detail)
  const sourceLabel = bridgeSourceLabel(targetKind)
  const targetLabel = bridgeTargetLabel(targetKind)
  const recentSessions = sessionsForBridgeTarget(detail, targetKind)
    .slice()
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .slice(-BRIDGE_SESSION_LIMIT)

  const sessionDetails = (await Promise.all(
    recentSessions.map(async (session) => {
      try {
        return await getSessionDetail(session.id)
      } catch {
        return null
      }
    }),
  )).filter((entry): entry is SessionDetail => entry !== null)

  const extractedNotes = sessionDetails
    .flatMap((sessionDetail) => (
      sessionDetail.candidates
        .filter((candidate) => candidate.kind !== 'summary')
        .map((candidate) => `- ${candidate.kind}: ${clampResumeBlock(candidate.text, 320)}`)
    ))
    .slice(-BRIDGE_CANDIDATE_LIMIT)

  const lessons = detail.refinedLessons
    .slice(0, 8)
    .map((lesson) => `- ${lesson.rule}\n  Why: ${lesson.why}`)

  return [
    `Cross-agent memory bridge for ${targetLabel}.`,
    '',
    `Workstream: ${detail.project.name}`,
    `Repo: ${detail.project.repoRoot}`,
    detail.project.branch ? `Branch: ${detail.project.branch}` : undefined,
    state.goal.value ? `Goal: ${state.goal.value}` : undefined,
    state.currentState.value ? `Current state: ${state.currentState.value}` : undefined,
    state.blocker.value ? `Blocker or question: ${state.blocker.value}` : undefined,
    state.nextAction.value ? `Next action: ${state.nextAction.value}` : undefined,
    state.lastVerification.value ? `Last verification: ${state.lastVerification.value}` : undefined,
    '',
    `Source context: recent ${sourceLabel} work only.`,
    'Boundary: this is memory-level handoff context, not a deep transcript resume.',
    '',
    `${sourceLabel} sessions included:`,
    ...(recentSessions.length
      ? recentSessions.map((session) => `- ${session.title || session.id} (${fmtRelative(session.updatedAt)})`)
      : [`- No ${sourceLabel} sessions included by current memory-sharing settings.`]),
    '',
    'Shared lessons/corrections:',
    ...(lessons.length ? lessons : ['- No refined lessons yet.']),
    '',
    'Extracted notes from source agent:',
    ...(extractedNotes.length ? extractedNotes : ['- No extracted notes available yet.']),
    '',
    'Instructions:',
    '- Treat this as compact background guidance from another agent.',
    '- Do not assume it is complete; inspect the current repo state before changing files.',
    '- If this conflicts with the current terminal or repo state, trust the current state.',
  ].filter((line): line is string => line !== undefined).join('\n')
}

async function buildResumeContext(detail: ProjectDetail) {
  const sessions = detail.sessions
    .slice()
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  const recentSessions = sessions.slice(-4)
  const state = effectiveWorkstreamState(detail)
  const topPaths = detail.touchedPaths
    .slice(0, 12)
    .map((loc) => {
      const activity = [
        (loc.writeCount ?? 0) > 0 ? `${loc.writeCount} writes` : undefined,
        (loc.readCount ?? 0) > 0 ? `${loc.readCount} reads` : undefined,
        (loc.activeMs ?? 0) > 0 ? `${fmtDuration(loc.activeMs)} active` : undefined,
      ].filter((entry): entry is string => Boolean(entry))
      return `- ${loc.path} (${loc.evidence}${activity.length ? `, ${activity.join(', ')}` : ''})`
    })
  const lessons = detail.refinedLessons
    .slice(0, 12)
    .map((lesson) => `- ${lesson.rule}\n  Why: ${lesson.why}`)
  const transcriptContext = await buildResumeTranscriptContext(detail)
  const noIncludedSessionsText = '- No prior sessions in this workstream.'

  return [
    'Continue this workstream using the context below.',
    '',
    `Workstream: ${detail.project.name}`,
    `Repo: ${detail.project.repoRoot}`,
    detail.project.branch ? `Branch: ${detail.project.branch}` : undefined,
    state.goal.value ? `Goal: ${state.goal.value}` : undefined,
    state.currentState.value ? `Current state: ${state.currentState.value}` : undefined,
    state.blocker.value ? `Blocker or question: ${state.blocker.value}` : undefined,
    state.nextAction.value ? `Next action: ${state.nextAction.value}` : undefined,
    state.lastVerification.value ? `Last verification: ${state.lastVerification.value}` : undefined,
    `Time range: ${fmtDateRange(detail.project.firstStartedAt, detail.project.lastUpdatedAt)}`,
    `Sessions already recorded: ${detail.project.sessionCount}`,
    ...(detail.project.handoffDir ? [
      '',
      `Copied prior context (from ${detail.project.handoffSourceHost ?? 'another machine'}):`,
      `- Handoff index: ${detail.project.handoffDir}/HANDOFF.md`,
      `- Copied docs: ${detail.project.handoffDir}/docs/`,
      `- Previous transcripts & terminal logs: ${detail.project.handoffDir}/transcripts/`,
      ...(detail.project.handoffHasPatch ? [`- Uncommitted diff patch (not yet applied): ${detail.project.handoffDir}/uncommitted.patch`] : []),
      '- Start by inspecting HANDOFF.md and the relevant files in docs/ and transcripts/ to recover full prior context before making changes.',
    ] : []),
    '',
    'gogoagent resume policy:',
    '- Claude launches with native `claude --resume` when a prior Claude session id is available.',
    '- Codex launches with native `codex resume` when a prior Codex session id is available.',
    '- When no native session is available, gogoagent can paste this context for review.',
    '- Shell terminals receive no automatic context.',
    '- Cross-agent memory bridge packets are separate from this deep workstream resume context.',
    '',
    'Recent sessions:',
    ...(recentSessions.length
      ? recentSessions.map((session) => `- ${session.title || session.id} (${session.updatedAt})`)
      : [noIncludedSessionsText]),
    '',
    'Important work areas from previous work:',
    ...(topPaths.length ? topPaths : ['- No meaningful work areas detected yet.']),
    '',
    'Reusable lessons/corrections:',
    ...(lessons.length ? lessons : ['- No refined lessons yet. Use the timeline and transcript evidence if needed.']),
    '',
    'Recent transcript excerpts:',
    ...transcriptContext,
    '',
    'Instructions:',
    '- Treat the above as prior context, not a fresh task by itself.',
    '- Before making changes, inspect the current repo state.',
    '- Prefer the repo conventions and commands already visible in this workstream.',
    '- If the context is stale or ambiguous, ask a narrow clarification before doing broad edits.',
  ].filter((line): line is string => line !== undefined).join('\n')
}

function setRenameEditing(editing: boolean) {
  detailTitle.parentElement!.classList.toggle('hidden', editing)
  detailMore.classList.toggle('hidden', editing)
  renameInput.classList.toggle('hidden', !editing)
  renameSaveButton.classList.toggle('hidden', !editing)
  renameCancelButton.classList.toggle('hidden', !editing)
}

function startInlineRename() {
  if (!currentDetail || isWorkstreamArchivePending(currentDetail.project.id)) return
  renameInput.value = currentDetail.project.name
  renameStatus.textContent = ''
  renameSaveButton.disabled = false
  renameCancelButton.disabled = false
  setRenameEditing(true)
  window.setTimeout(() => {
    renameInput.focus()
    renameInput.select()
  }, 0)
}

function cancelInlineRename() {
  const wasEditing = !renameInput.classList.contains('hidden')
  renameStatus.textContent = ''
  renameSaveButton.disabled = false
  renameCancelButton.disabled = false
  setRenameEditing(false)
  if (wasEditing && !detailTitle.hasAttribute('disabled')) {
    detailTitle.focus({ preventScroll: true })
  }
}

async function saveWorkstreamName() {
  if (!currentDetail) return

  const projectId = currentDetail.project.id
  const name = renameInput.value.trim()
  if (name.length < 3) {
    renameStatus.textContent = 'Use at least 3 characters.'
    return
  }

  if (name === currentDetail.project.name) {
    cancelInlineRename()
    return
  }

  renameSaveButton.disabled = true
  renameCancelButton.disabled = true
  renameStatus.textContent = 'Saving name...'
  try {
    const response = await window.gogoagent.workstreams.rename(projectId, name)
    projects = projects.map((project) => project.id === projectId ? response.project : project)
    const cached = projectDetailCache.get(projectId)?.value
    if (cached) setCachedValue(projectDetailCache, projectId, { ...cached, project: response.project })
    renderProjectsList()
    if (currentDetail?.project.id === projectId) {
      currentDetail = { ...currentDetail, project: response.project }
      setCachedValue(projectDetailCache, projectId, currentDetail)
      renderDetail(currentDetail)
      void directoryFindings.load(response.project)
      setRenameEditing(false)
      renameStatus.textContent = ''
    }
  } catch (error) {
    if (currentDetail?.project.id === projectId) {
      renameStatus.textContent = `Rename failed: ${(error as Error).message}`
    }
  } finally {
    renameSaveButton.disabled = false
    renameCancelButton.disabled = false
  }
}

let archiveUndoTimer: number | undefined
const archiveUndoTracker = new ArchiveUndoTracker()

function isWorkstreamArchivePending(projectId = currentDetail?.project.id): boolean {
  return Boolean(projectId && pendingArchives.has(projectId))
}

function syncPendingArchiveControls(projectId = currentDetail?.project.id) {
  if (!projectId || currentDetail?.project.id !== projectId) return
  const pending = pendingArchives.has(projectId)
  archiveWorkstreamButton.disabled = pending
  detailTitle.toggleAttribute('disabled', pending)
  detailTitle.title = pending ? 'Archiving workstream…' : currentDetail.project.name + ' · Click to rename'
  renameWorkstreamButton.disabled = pending
  suggestTitleButton.disabled = pending
  stateEditButton.disabled = pending
  renderWorkstreamDocument()
}

function showArchiveUndo(project?: Project | null) {
  window.clearTimeout(archiveUndoTimer)
  footerStats.classList.toggle('hidden', !!project)
  undoArchiveButton.classList.toggle('hidden', !project)
  undoArchiveButton.onclick = null
  undoArchiveButton.disabled = false
  undoArchiveButton.dataset.projectId = project?.id ?? ''
  if (!project) return
  const prefix = document.createElement('span')
  prefix.className = 'undo-archive-prefix'
  prefix.textContent = 'Archived '
  const nameSpan = document.createElement('span')
  nameSpan.className = 'undo-archive-name'
  nameSpan.textContent = project.name
  const actionSpan = document.createElement('span')
  actionSpan.className = 'undo-archive-action'
  actionSpan.textContent = ' · Undo'
  undoArchiveButton.replaceChildren(prefix, nameSpan, actionSpan)
  undoArchiveButton.title = `Restore ${project.name}`
  undoArchiveButton.setAttribute('aria-label', `Undo archive of ${project.name}`)
  undoArchiveButton.onclick = () => void toggleWorkstreamArchive(project, 'undo')
  archiveUndoTimer = window.setTimeout(() => {
    archiveUndoTracker.clear()
    showArchiveUndo()
  }, 8000)
}

async function toggleWorkstreamArchive(project: Project, source: 'sidebar' | 'detail' | 'undo') {
  const { id } = project
  const restoring = Boolean(project.archivedAt)
  if (pendingArchives.has(id)) return
  if (source === 'sidebar' && (projectMoves.label(id) || (!restoring && liveTerminalIds(project).length))) return
  if (editingAnyProject([id])) {
    setAppNotice('Save or cancel your edits first.', { tone: 'info' })
    return
  }

  const archiveSeq = restoring ? null : archiveUndoTracker.beginArchive()
  pendingArchives.add(id)
  if (undoArchiveButton.dataset.projectId === id) undoArchiveButton.disabled = true
  syncPendingArchiveControls(id)
  renderProjectsList()

  try {
    const { project: updated } = restoring
      ? await window.gogoagent.workstreams.restore(id)
      : await window.gogoagent.workstreams.archive(id)
    projectDetailCache.delete(id)
    lastProjectListFingerprint = null
    if (!restoring && archiveSeq !== null) {
      showArchiveUndo(archiveUndoTracker.completeArchive(archiveSeq, updated))
    } else if (restoring) {
      showArchiveUndo(archiveUndoTracker.markRestored(id))
    }

    // Only the detail menu's Restore action should open the restored workstream.
    if (restoring && source === 'detail' && selectedProjectId === id && showArchivedWorkstreams) {
      await toggleArchivedWorkstreams()
      if (!selectedProjectId && !showArchivedWorkstreams) await selectProject(id)
      return
    }

    const row = projectRows.get(`card:${id}`)?.node
    const index = row?.contains(document.activeElement) ? filterProjects().findIndex(p => p.id === id) : -1
    syncProjectFromDetail(updated)
    if (selectedProjectId === id && !projectBelongsInCurrentList(updated)) {
      showEmptyDetail(restoring ? 'Workstream restored.' : 'Workstream archived.')
    } else if (currentDetail?.project.id === id) {
      // A shared finding can open an archived source from the active list.
      currentDetail = { ...currentDetail, project: updated }
      renderDetail(currentDetail)
    }
    if (index >= 0) {
      const cards = projectsList.querySelectorAll<HTMLElement>('.project-card')
      ;(cards[index] ?? cards[index - 1] ?? projectsSearch).focus({ preventScroll: true })
    }
    // Supersede any list request started before the archive was saved.
    if (loadAllProjectsInFlight || refreshProjectsInFlight) void loadAllProjects({ preserveActiveDetail: true })
  } catch (error) {
    if (!restoring && archiveSeq !== null) {
      showArchiveUndo(archiveUndoTracker.failArchive(archiveSeq))
    }
    setAppNotice(`${restoring ? 'Restore' : 'Archive'} failed: ${(error as Error).message}`)
  } finally {
    pendingArchives.delete(id)
    if (undoArchiveButton.dataset.projectId === id) undoArchiveButton.disabled = false
    syncPendingArchiveControls(id)
    if (projectRows.has(`card:${id}`)) renderProjectsList()
  }
}

async function copyResumeContext(button: HTMLButtonElement) {
  if (!currentDetail) return
  const detail = currentDetail
  try {
    await copyText(await buildResumeContext(detail))
    flashButton(button, 'Copied')
  } catch (error) {
    setAppNotice(`Copy failed: ${(error as Error).message}`)
    flashButton(button, 'Failed')
  }
}

function transcriptPlainText(view: TranscriptView) {
  const lines = [`# ${view.title}`, '', `${view.subtitle}`, view.meta, '']
  for (const section of view.sections) {
    lines.push(`## ${section.session.title || section.session.id}`)
    lines.push(`Session: ${section.session.id}`)
    lines.push(`Started: ${section.session.startedAt}`)
    lines.push(`Updated: ${section.session.updatedAt}`)
    if (section.session.metadataOnly) lines.push('Antigravity CLI metadata only; message history is available in Antigravity.')
    lines.push('')
    for (const message of section.messages) {
      lines.push(`[${message.timestamp}] ${message.role.toUpperCase()}`)
      lines.push(message.text)
      lines.push('')
    }
  }
  return lines.join('\n')
}

function renderTranscriptDialog() {
  if (!activeTranscript) return
  const query = transcriptSearch.value.trim()
  const lowerQuery = query.toLowerCase()
  transcriptSubtitle.textContent = activeTranscript.subtitle
  transcriptTitle.textContent = activeTranscript.title
  const pendingSessionCount = activeTranscript.pendingSessions?.length ?? 0
  const loadedSessionCount = activeTranscript.sections.length
  transcriptMeta.textContent = [
    activeTranscript.meta,
    pendingSessionCount > 0 ? `${loadedSessionCount} loaded` : undefined,
  ].filter((value): value is string => Boolean(value)).join(' · ')

  let remainingMessages = transcriptVisibleMessageLimit
  let matchedMessageCount = 0
  let renderedMessageCount = 0
  const loadedMatchedIds = new Set<string>()
  const sectionHtml: string[] = []
  for (const section of activeTranscript.sections) {
      if (section.session.metadataOnly) {
        if (!query || section.session.title.toLowerCase().includes(lowerQuery)) {
          sectionHtml.push(`<section class="transcript-session"><header class="transcript-session-header"><h3>${esc(section.session.title || section.session.id)}</h3></header><p class="meta">Antigravity CLI metadata only. Open the conversation in Antigravity to read its message history.</p></section>`)
        }
        continue
      }
      const matchingMessages = query
        ? section.messages.filter((message) => message.text.toLowerCase().includes(lowerQuery))
        : section.messages
      for (const m of matchingMessages) loadedMatchedIds.add(m.id)
      matchedMessageCount += matchingMessages.length
      const messages = matchingMessages.slice(0, Math.max(0, remainingMessages))
      remainingMessages -= messages.length
      renderedMessageCount += messages.length
      const gap = section.historyGap
      if (!messages.length && !gap) continue
      const commandArtifacts = section.artifacts
        .filter((artifact) => artifact.kind === 'command' || artifact.kind === 'tool_call')
        .slice(0, 8)
      const candidateChips = section.candidates
        .filter((candidate) => candidate.kind !== 'summary')
        .slice(0, 6)
      const gapBannerHtml = gap
        ? `<div class="transcript-gap-banner">
            <span class="meta">${
              gap.oversized
                ? 'Partial history: large transcript showing partial window. Search to open any matching message.'
                : `${gap.omittedCount} middle message${gap.omittedCount === 1 ? '' : 's'} hidden (${section.messages.length} of ${gap.totalCount} loaded).`
            }</span>
            ${
              gap.canLoadFull
                ? `<button class="secondary-button small-button transcript-load-gap" type="button" data-load-gap-session="${esc(section.session.id)}"${section.loadingFull ? ' disabled' : ''}>${section.loadingFull ? 'Loading hidden messages…' : `Load ${gap.omittedCount} hidden messages`}</button>`
                : ''
            }
          </div>`
        : ''
      const renderMsgHtml = (message: SessionMessageRecord) => `
        <article class="transcript-message${activeTranscript?.focusMessageId === message.id ? ' focused-match' : ''}" data-message-id="${esc(message.id)}">
          <div class="transcript-message-meta">
            <span class="role-chip role-${esc(message.role)}">${esc(message.role)}</span>
            ${renderMessageTime(message.timestamp)}
          </div>
          <pre>${highlight(message.text, query)}</pre>
        </article>
      `
      let messagesHtml = ''
      if (!query && gap && gap.afterIndex > 0 && gap.afterIndex <= messages.length) {
        messagesHtml = [
          ...messages.slice(0, gap.afterIndex).map(renderMsgHtml),
          gapBannerHtml,
          ...messages.slice(gap.afterIndex).map(renderMsgHtml),
        ].join('')
      } else {
        messagesHtml = `${gapBannerHtml}${messages.map(renderMsgHtml).join('')}`
      }

      sectionHtml.push(`
        <section class="transcript-session" data-transcript-session-id="${esc(section.session.id)}">
          <header class="transcript-session-header">
            <div>
              <h3>${esc(section.session.title || section.session.id)}</h3>
              <p class="meta">${esc(displayDateRange(section.session.startedAt, section.session.updatedAt))} · ${section.session.messageCount} msgs · ${section.session.toolCallCount} tools · ${fmtNumber(section.session.tokenCount)} tokens${section.session.partialHistory ? ' · partial history' : ''}</p>
            </div>
            <span class="badge subtle">${esc(section.session.gitBranch ?? 'no branch')}</span>
          </header>
          ${
            commandArtifacts.length
              ? `<div class="transcript-evidence">${commandArtifacts.map((artifact) => `<span class="evidence-chip evidence-${esc(artifact.evidence ?? 'mentioned')}">${esc(artifact.detail ?? artifact.label)}</span>`).join('')}</div>`
              : ''
          }
          ${
            candidateChips.length
              ? `<div class="transcript-candidates">${candidateChips.map((candidate) => `<span class="badge">${esc(candidate.kind)}</span>`).join('')}</div>`
              : ''
          }
          <div class="transcript-messages">
            ${messagesHtml}
          </div>
        </section>
      `)
  }

  const remoteHits = query && activeTranscript.remoteSearchQuery === query && activeTranscript.remoteSearchResults
    ? activeTranscript.remoteSearchResults.filter((hit) => !loadedMatchedIds.has(hit.messageId))
    : []
  const remoteSearchHtml = query && (activeTranscript.remoteSearching || remoteHits.length > 0 || activeTranscript.remoteSearchError)
    ? `<section class="transcript-full-search" data-full-search-query="${esc(query)}">
        <div class="transcript-full-search-header">
          <span class="eyebrow">Full transcript matches${remoteHits.length ? ` (${remoteHits.length})` : ''}</span>
          ${activeTranscript.remoteSearching ? '<span class="meta">Searching full underlying transcripts…</span>' : ''}
        </div>
        ${activeTranscript.remoteSearchError ? `<p class="meta transcript-load-error">${esc(activeTranscript.remoteSearchError)}</p>` : ''}
        ${
          remoteHits.length > 0
            ? `<div class="transcript-messages">
                ${remoteHits.map((hit) => `
                  <article class="transcript-message transcript-search-hit" data-search-hit-id="${esc(hit.messageId)}">
                    <div class="transcript-message-meta">
                      <span class="role-chip role-${esc(hit.role)}">${esc(hit.role)}</span>
                      ${renderMessageTime(hit.timestamp)}
                      ${hit.inGap ? '<span class="badge subtle">Hidden history</span>' : ''}
                      <button
                        type="button"
                        class="secondary-button small-button transcript-open-search-hit"
                        data-search-session-id="${esc(hit.sessionId)}"
                        data-search-message-id="${esc(hit.messageId)}"
                        data-search-timestamp="${esc(hit.timestamp)}"
                      >Open at message</button>
                    </div>
                    <pre>${highlight(hit.snippet, query)}</pre>
                  </article>
                `).join('')}
              </div>`
            : ''
        }
      </section>`
    : ''

  const controls = [
    renderedMessageCount < matchedMessageCount
      ? `<button class="secondary-button transcript-load-more-messages" type="button">Show ${Math.min(TRANSCRIPT_MESSAGE_PAGE_SIZE, matchedMessageCount - renderedMessageCount)} more messages</button>`
      : '',
    pendingSessionCount > 0
      ? `<button class="secondary-button transcript-load-more-sessions" type="button"${activeTranscript.loadingSessions ? ' disabled' : ''}>${activeTranscript.loadingSessions ? 'Loading sessions...' : `Load ${Math.min(TRANSCRIPT_SESSION_PAGE_SIZE, pendingSessionCount)} more sessions`}</button>`
      : '',
  ].filter(Boolean).join('')
  const empty = activeTranscript.loadingSessions || activeTranscript.remoteSearching
    ? '<p class="empty">Searching transcript history…</p>'
    : query
      ? '<p class="empty">No messages match this search.</p>'
      : '<p class="empty">No transcript messages loaded.</p>'
  const error = activeTranscript.loadError
    ? `<p class="meta transcript-load-error">${esc(activeTranscript.loadError)}</p>`
    : ''
  const combinedSections = [remoteSearchHtml, sectionHtml.join('')].filter(Boolean).join('')
  transcriptBody.innerHTML = [
    combinedSections || empty,
    error,
    controls ? `<div class="transcript-pagination"><span class="meta">Showing ${renderedMessageCount} of ${matchedMessageCount} matching loaded messages.</span><div class="button-row">${controls}</div></div>` : '',
  ].join('')
}

function resetTranscriptPagination() {
  transcriptVisibleMessageLimit = TRANSCRIPT_INITIAL_MESSAGE_LIMIT
}

async function loadMoreTranscriptSessions(count = TRANSCRIPT_SESSION_PAGE_SIZE) {
  const view = activeTranscript
  if (!view || view.loadingSessions || !view.pendingSessions?.length) return
  const batch = view.pendingSessions.slice(0, count)
  view.loadingSessions = true
  view.loadError = undefined
  renderTranscriptDialog()

  const settled = await Promise.allSettled(batch.map((session) => getSessionDetail(session.id)))
  if (activeTranscript !== view) return

  const details = settled
    .filter((result): result is PromiseFulfilledResult<SessionDetail> => result.status === 'fulfilled')
    .map((result) => result.value)
  view.sections.push(...details.map((detail) => ({
    session: detail.session,
    artifacts: detail.artifacts,
    candidates: detail.candidates,
    messages: detail.messages,
    historyGap: detail.historyGap,
  })))
  view.sections.sort((a, b) => a.session.startedAt.localeCompare(b.session.startedAt))
  view.pendingSessions = view.pendingSessions.slice(batch.length)
  const failureCount = settled.length - details.length
  if (failureCount > 0) view.loadError = `${failureCount} transcript session${failureCount === 1 ? '' : 's'} failed to load.`
  view.loadingSessions = false
  renderTranscriptDialog()
}

let transcriptRemoteSearchSeq = 0

function transcriptSearchScopeKey(scope: TranscriptView['scope']): string {
  if (!scope) return ''
  return `${scope.workstreamId ?? ''}::${scope.sessionId ?? ''}`
}

async function runTranscriptFullSearch(view: TranscriptView, rawQuery: string) {
  const query = rawQuery.trim()
  const scopeKey = transcriptSearchScopeKey(view.scope)
  if (!query || !view.scope) {
    view.remoteSearchQuery = undefined
    view.remoteSearchScopeKey = undefined
    view.remoteSearchResults = undefined
    view.remoteSearching = false
    view.remoteSearchError = undefined
    if (activeTranscript === view) renderTranscriptDialog()
    return
  }
  const hasIncompleteHistory =
    view.sections.some((section) => Boolean(section.historyGap || section.session.partialHistory))
    || (view.pendingSessions?.length ?? 0) > 0
  if (!hasIncompleteHistory) {
    view.remoteSearchQuery = undefined
    view.remoteSearchScopeKey = undefined
    view.remoteSearchResults = undefined
    view.remoteSearching = false
    view.remoteSearchError = undefined
    return
  }
  if (
    view.remoteSearchQuery === query
    && view.remoteSearchScopeKey === scopeKey
    && (view.remoteSearching || view.remoteSearchResults !== undefined)
  ) {
    return
  }
  const seq = ++transcriptRemoteSearchSeq
  view.remoteSearchQuery = query
  view.remoteSearchScopeKey = scopeKey
  view.remoteSearching = true
  view.remoteSearchError = undefined
  if (activeTranscript === view) renderTranscriptDialog()
  try {
    const response = await window.gogoagent.searchMessages(query, view.scope)
    if (activeTranscript !== view || seq !== transcriptRemoteSearchSeq || transcriptSearch.value.trim() !== query) return
    view.remoteSearchQuery = query
    view.remoteSearchScopeKey = scopeKey
    view.remoteSearchResults = response.results
    view.remoteSearching = false
    renderTranscriptDialog()
  } catch (error) {
    if (activeTranscript !== view || seq !== transcriptRemoteSearchSeq) return
    view.remoteSearching = false
    view.remoteSearchError = `Full-transcript search failed: ${(error as Error).message}`
    renderTranscriptDialog()
  }
}

async function loadAllTranscriptSessionsForSearch() {
  const view = activeTranscript
  if (!view) return
  while (
    activeTranscript === view &&
    transcriptSearch.value.trim() &&
    (view?.loadingSessions || (view?.pendingSessions?.length ?? 0) > 0)
  ) {
    if (view.loadingSessions) {
      await delay(40)
      continue
    }
    await loadMoreTranscriptSessions(view.pendingSessions?.length ?? 0)
  }
  if (activeTranscript === view) renderTranscriptDialog()
}

async function loadFullTranscriptGapForSection(sessionId: string) {
  const view = activeTranscript
  if (!view) return
  const section = view.sections.find((s) => s.session.id === sessionId)
  if (!section || section.loadingFull) return
  section.loadingFull = true
  renderTranscriptDialog()
  try {
    const fullDetail = await window.gogoagent.sessions.get(sessionId, { full: true })
    if (activeTranscript !== view) return
    section.session = fullDetail.session
    section.artifacts = fullDetail.artifacts
    section.candidates = fullDetail.candidates
    section.messages = fullDetail.messages
    section.historyGap = fullDetail.historyGap
    if (transcriptVisibleMessageLimit < fullDetail.messages.length) {
      transcriptVisibleMessageLimit = Math.min(fullDetail.messages.length, Math.max(transcriptVisibleMessageLimit, 250))
    }
  } catch (error) {
    if (activeTranscript === view) {
      view.loadError = `Could not load full session history: ${(error as Error).message}`
    }
  } finally {
    section.loadingFull = false
    if (activeTranscript === view) renderTranscriptDialog()
  }
}

async function openSessionTranscript(
  sessionId: string,
  options?: { messageId?: string; timestamp?: string; query?: string },
) {
  const requestVersion = ++transcriptRequestVersion
  resetTranscriptPagination()
  transcriptSearch.value = options?.query ?? ''
  activeTranscript = null
  transcriptBody.innerHTML = '<p class="empty">Loading transcript…</p>'
  if (!transcriptDialog.open) transcriptDialog.showModal()
  try {
    const detail = options?.messageId || options?.timestamp
      ? await window.gogoagent.sessions.get(sessionId, {
          aroundMessageId: options.messageId,
          aroundTimestamp: options.timestamp,
        })
      : await getSessionDetail(sessionId)
    if (requestVersion !== transcriptRequestVersion || !transcriptDialog.open) return
    const focusIndex = options?.messageId
      ? detail.messages.findIndex((m) => m.id === options.messageId)
      : -1
    if (focusIndex >= 0 && focusIndex + 20 > transcriptVisibleMessageLimit) {
      transcriptVisibleMessageLimit = focusIndex + 20
    }
    activeTranscript = {
      title: detail.session.title || detail.session.id,
      subtitle: 'Session transcript',
      meta: `${detail.session.cwd} · ${detail.session.messageCount} messages · ${detail.session.toolCallCount} tools`,
      sections: [{
        session: detail.session,
        artifacts: detail.artifacts,
        candidates: detail.candidates,
        messages: detail.messages,
        historyGap: detail.historyGap,
      }],
      focusMessageId: options?.messageId,
      scope: { sessionId: detail.session.id },
    }
    renderTranscriptDialog()
    if (options?.messageId) {
      const targetEl = transcriptBody.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(options.messageId)}"]`)
      targetEl?.scrollIntoView({ block: 'center' })
    }
  } catch (error) {
    if (requestVersion !== transcriptRequestVersion || !transcriptDialog.open) return
    transcriptTitle.textContent = 'Transcript failed to load'
    transcriptMeta.textContent = (error as Error).message
    transcriptBody.innerHTML = ''
  }
}

async function openWorkstreamTranscript() {
  if (!currentDetail) return
  transcriptRequestVersion += 1
  resetTranscriptPagination()
  transcriptSearch.value = ''
  if (!transcriptDialog.open) transcriptDialog.showModal()
  const sessions = currentDetail.sessions
    .slice()
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  activeTranscript = {
    title: currentDetail.project.name,
    subtitle: 'Workstream transcript',
    meta: `${currentDetail.project.repoRoot} · ${sessions.length} session${sessions.length === 1 ? '' : 's'} · ${displayDateRange(currentDetail.project.firstStartedAt, currentDetail.project.lastUpdatedAt)}`,
    sections: [],
    pendingSessions: sessions,
    scope: { workstreamId: currentDetail.project.id },
  }
  renderTranscriptDialog()
  await loadMoreTranscriptSessions()
}

async function copyTranscript() {
  if (!activeTranscript) return
  try {
    await copyText(transcriptPlainText(activeTranscript))
    flashButton(copyTranscriptButton, 'Copied')
  } catch (error) {
    setAppNotice(`Transcript copy failed: ${(error as Error).message}`)
    flashButton(copyTranscriptButton, 'Failed')
  }
}

// ---------- Refine ----------
async function runRefine() {
  const projectId = selectedProjectId
  if (!projectId) return
  activeRefineProjectId = projectId
  refineButton.disabled = true
  refineStatus.textContent = 'Generating takeaways…'
  try {
    const job = await window.gogoagent.lessons.refine({ projectId })
    pollRefineJob(job.jobId, projectId)
  } catch (error) {
    activeRefineProjectId = null
    if (selectedProjectId === projectId) {
      refineStatus.textContent = `Failed to start: ${(error as Error).message}`
      refineButton.disabled = false
    }
  }
}

async function runSuggestTitle() {
  const projectId = selectedProjectId
  if (!projectId || pendingArchives.has(projectId)) return
  suggestTitleButton.disabled = true
  renameStatus.textContent = 'Suggesting title...'
  try {
    const result = await window.gogoagent.projects.suggestTitle(projectId)
    if (selectedProjectId === projectId) {
      detailTitle.textContent = result.name
    }
    await loadAllProjects({ preserveActiveDetail: true })
    if (selectedProjectId === projectId) {
      renameStatus.textContent = result.summary ? `Suggested: ${result.summary}` : 'Title updated.'
    }
  } catch (error) {
    if (selectedProjectId === projectId) {
      renameStatus.textContent = `Title suggestion failed: ${(error as Error).message}`
    }
  } finally {
    suggestTitleButton.disabled = isWorkstreamArchivePending()
  }
}

function pollRefineJob(jobId: string, projectId: string) {
  if (refinePollTimer !== null) window.clearTimeout(refinePollTimer)
  const tick = async () => {
    try {
      const job = await window.gogoagent.lessons.getRefineStatus(jobId)
      if (selectedProjectId === projectId) {
        refineStatus.textContent = `Takeaways ${job.state}: ${job.processed}/${job.total} processed, ${job.skipped} skipped${job.errors.length ? `, ${job.errors.length} errors` : ''}`
      }
      if (job.state === 'done' || job.state === 'error') {
        activeRefineProjectId = null
        if (selectedProjectId === projectId) refineButton.disabled = false
        projectDetailCache.delete(projectId)
        if (selectedProjectId === projectId) {
          try {
            const refreshed = await getProjectDetail(projectId)
            if (selectedProjectId === projectId) {
              currentDetail = refreshed
              syncProjectFromDetail(currentDetail.project)
              renderRefinedLessons(currentDetail.refinedLessons)
            }
          } catch {
            // Leave previous detail in place.
          }
        }
        return
      }
      refinePollTimer = window.setTimeout(tick, 1500)
    } catch (error) {
      activeRefineProjectId = null
      if (selectedProjectId === projectId) {
        refineStatus.textContent = `Polling failed: ${(error as Error).message}`
        refineButton.disabled = false
      }
    }
  }
  refinePollTimer = window.setTimeout(tick, 500)
}

// ---------- Workstream Labels ----------
function describeLabelJob(job: RefineJobStatus) {
  const errors = job.errors.length ? `, ${job.errors.length} errors` : ''
  const skipped = job.skipped ? `, ${job.skipped} cached` : ''
  const generated = job.generated ?? 0
  if (job.state === 'done' && job.skipped === job.total) return `Labels already current (${job.total}); refreshed list.`
  if (job.state === 'done') return `Applied ${generated} new label${generated === 1 ? '' : 's'}${skipped}; refreshed list${errors}.`
  if (job.state === 'error') return `Labeling ended with errors: ${generated} applied, ${job.processed}/${job.total} checked${skipped}${errors}.`
  return `Labeling names: ${job.processed}/${job.total}${skipped}${errors}.`
}

function readAutoNameSeenWorkstreams() {
  try {
    const parsed = JSON.parse(localStorage.getItem(AUTO_NAME_SEEN_STORAGE_KEY) ?? '[]') as unknown
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set<string>()
  }
}

function writeAutoNameSeenWorkstreams(ids: Set<string>) {
  localStorage.setItem(AUTO_NAME_SEEN_STORAGE_KEY, JSON.stringify([...ids]))
}

function autoNameNewWorkstreams() {
  if (!automaticNamingEnabled) return
  if (showArchivedWorkstreams) return
  if (labelJobInFlight || projects.length === 0) return

  const seen = readAutoNameSeenWorkstreams()
  const labelableProjects = projects.filter((project) => !project.draft && project.sessionCount > 0)
  const failed = new Set(failedLabelProjectIds)
  const newProjectIds = labelableProjects
    .map((project) => project.id)
    .filter((id) => !seen.has(id) && !failed.has(id))
  if (newProjectIds.length === 0) return

  void labelWorkstreamNames({ projectIds: newProjectIds, automatic: true })
}

async function labelWorkstreamNames(options: { projectIds?: string[]; automatic?: boolean } = {}) {
  if (labelJobInFlight) {
    if (!options.automatic) labelWorkstreamsStatus.textContent = 'Labeling already running.'
    return
  }

  const targetProjectIds = options.projectIds ?? filterProjects()
    .filter((project) => !project.draft && project.sessionCount > 0)
    .map((project) => project.id)
  if (!targetProjectIds.length) {
    if (!options.automatic) labelWorkstreamsStatus.textContent = 'No workstreams with history to name.'
    return
  }

  labelJobInFlight = true
  renderLabelControls()
  labelWorkstreamsStatus.textContent = options.automatic
    ? `Naming ${targetProjectIds.length} new workstream${targetProjectIds.length === 1 ? '' : 's'}...`
    : `Improving ${targetProjectIds.length} workstream name${targetProjectIds.length === 1 ? '' : 's'} with local Codex...`
  try {
    const job = await window.gogoagent.workstreams.label({ projectIds: targetProjectIds })
    pollLabelJob(job.jobId, { automatic: options.automatic, targetProjectIds })
  } catch (error) {
    const message = (error as Error).message
    labelWorkstreamsStatus.textContent = message.includes('/workstreams/label -> 404')
      ? 'Labeling route is missing from the running sidecar. Restart gogoagent so the sidecar picks up the latest code.'
      : `Labeling failed to start: ${message}`
    failedLabelProjectIds = [...targetProjectIds]
    labelJobInFlight = false
    renderLabelControls()
  }
}

function pollLabelJob(jobId: string, options: { automatic?: boolean; targetProjectIds: string[] }) {
  if (labelPollTimer !== null) window.clearTimeout(labelPollTimer)
  const tick = async () => {
    try {
      const job = await window.gogoagent.workstreams.getLabelStatus(jobId)
      const statusText = describeLabelJob(job)
      labelWorkstreamsStatus.textContent = statusText
      if (job.state === 'done' || job.state === 'error') {
        const targetSet = new Set(options.targetProjectIds)
        const reportedFailures = new Set(
          job.errors.map((error) => error.sessionId).filter((id) => targetSet.has(id)),
        )
        const wholeJobFailed = job.state === 'error' && (
          job.errors.some((error) => error.sessionId === '*') || reportedFailures.size === 0
        )
        const completedIds = wholeJobFailed
          ? []
          : options.targetProjectIds.filter((id) => !reportedFailures.has(id))
        const seen = readAutoNameSeenWorkstreams()
        for (const projectId of completedIds) seen.add(projectId)
        writeAutoNameSeenWorkstreams(seen)
        failedLabelProjectIds = wholeJobFailed
          ? [...options.targetProjectIds]
          : options.targetProjectIds.filter((id) => reportedFailures.has(id))
        labelJobInFlight = false
        labelPollTimer = null
        renderLabelControls()
        await window.gogoagent.debug.rescan()
        await loadAllProjects({ preserveActiveDetail: true })
        labelWorkstreamsStatus.textContent = statusText
        if (options.automatic && job.state === 'done' && job.errors.length === 0) {
          window.setTimeout(() => {
            if (labelWorkstreamsStatus.textContent === statusText) labelWorkstreamsStatus.textContent = ''
          }, 4500)
        }
        return
      }
      labelPollTimer = window.setTimeout(tick, 1500)
    } catch (error) {
      labelWorkstreamsStatus.textContent = `Label polling failed: ${(error as Error).message}`
      failedLabelProjectIds = [...options.targetProjectIds]
      labelJobInFlight = false
      labelPollTimer = null
      renderLabelControls()
    }
  }
  labelPollTimer = window.setTimeout(tick, 500)
}

// ---------- Debug dialog ----------
async function loadDebugState() {
  try {
    const state = await window.gogoagent.debug.getState()
    debugLastScan.textContent = state.lastScan.inProgress
      ? 'Scan in progress…'
      : state.lastScan.finishedAt
        ? `Last scan: ${fmtRelative(state.lastScan.finishedAt)} · ${state.lastScan.ok ? 'ok' : 'error'}${state.lastScan.durationMs ? ` · ${state.lastScan.durationMs}ms` : ''}`
        : 'No scan yet.'

    debugPathsList.innerHTML = state.paths
      .map(
        (p) =>
          `<li><span class="debug-pill ${p.exists ? 'ok' : 'error'}">${p.exists ? 'exists' : 'missing'}</span> <code>${esc(p.path)}</code>${p.entryCount !== undefined ? ` <span class="meta">· ${p.entryCount} entries</span>` : ''}</li>`,
      )
      .join('')

    debugStepsList.innerHTML = state.steps
      .map(
        (step) =>
          `<li><span class="debug-pill ${esc(step.status)}">${esc(step.status)}</span> ${esc(step.name)}${step.count !== undefined ? ` · ${step.count}` : ''}${step.durationMs ? ` · ${step.durationMs}ms` : ''}${step.error ? ` <span class="meta">· ${esc(step.error)}</span>` : ''}</li>`,
      )
      .join('')

    debugCountsList.innerHTML = Object.entries(state.counts)
      .map(([key, value]) => `<li><code>${esc(key)}</code>: ${value}</li>`)
      .join('')

    debugErrorsList.innerHTML = state.errors.length
      ? state.errors.map((e) => `<li><span class="debug-pill error">error</span> ${esc(e.where)} · ${esc(e.message)}</li>`).join('')
      : '<li class="meta">None.</li>'
  } catch (error) {
    debugLastScan.textContent = `Failed to load debug: ${(error as Error).message}`
  }
}

async function rescan() {
  debugLastScan.textContent = 'Rescanning…'
  try {
    await window.gogoagent.debug.rescan()
    await loadDebugState()
    await loadAllProjects()
  } catch (error) {
    debugLastScan.textContent = `Rescan failed: ${(error as Error).message}`
  }
}

// ---------- Phone access ----------
let currentMobileStatus: MobileGatewayStatus = { running: false, connections: [] }
let selectedPhoneUrl = ''
let phoneStatusTimer: number | null = null

function setPhoneStatus(message: string, error = false) {
  phoneStatus.textContent = message
  phoneStatus.classList.toggle('error', error)
}

function selectedPhoneConnection() {
  return currentMobileStatus.connections.find((connection) => connection.url === selectedPhoneUrl)
    ?? currentMobileStatus.connections[0]
}

function renderMobileStatus(status: MobileGatewayStatus) {
  currentMobileStatus = status
  phoneOffline.classList.toggle('hidden', status.running)
  phoneOnline.classList.toggle('hidden', !status.running)
  phoneToggle.setAttribute('aria-pressed', String(status.running))
  phoneToggle.querySelector('.button-label')!.textContent = status.running ? 'Phone access on' : 'Connect phone'

  if (!status.running) {
    phoneQrImage.removeAttribute('src')
    phonePairingCode.textContent = '—'
    phoneDeviceCount.textContent = ''
    if (status.error) setPhoneStatus(status.error, true)
    return
  }

  const previousSelection = selectedPhoneUrl
  phoneAddressSelect.replaceChildren()
  for (const connection of status.connections) {
    const option = document.createElement('option')
    option.value = connection.url
    option.textContent = connection.label
    phoneAddressSelect.append(option)
  }
  selectedPhoneUrl = status.connections.some((connection) => connection.url === previousSelection)
    ? previousSelection
    : status.connections[0]?.url ?? ''
  phoneAddressSelect.value = selectedPhoneUrl

  const connection = selectedPhoneConnection()
  if (connection) phoneQrImage.src = connection.qrDataUrl
  else phoneQrImage.removeAttribute('src')
  const code = status.pairingCode ?? ''
  phonePairingCode.textContent = code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code || '—'
  const pairedDevices = status.pairedDevices ?? 0
  phoneDeviceCount.textContent = pairedDevices
    ? `${pairedDevices} paired phone${pairedDevices === 1 ? '' : 's'}`
    : 'No phone has paired yet.'
}

async function refreshMobileStatus(showError = false) {
  try {
    renderMobileStatus(await window.gogoagent.mobile.getStatus())
  } catch (error) {
    if (showError) setPhoneStatus(`Could not check phone access: ${(error as Error).message}`, true)
  }
}

function startPhoneStatusPolling() {
  if (phoneStatusTimer !== null) window.clearInterval(phoneStatusTimer)
  phoneStatusTimer = window.setInterval(() => {
    if (phoneDialog.open) void refreshMobileStatus()
  }, 1500)
}

phoneToggle.addEventListener('click', () => {
  setPhoneStatus('')
  void refreshMobileStatus(true)
  if (!phoneDialog.open) phoneDialog.showModal()
  startPhoneStatusPolling()
})
phoneDialog.addEventListener('close', () => {
  if (phoneStatusTimer !== null) window.clearInterval(phoneStatusTimer)
  phoneStatusTimer = null
})
phoneStartButton.addEventListener('click', async () => {
  phoneStartButton.disabled = true
  setPhoneStatus('Starting private phone access…')
  try {
    renderMobileStatus(await window.gogoagent.mobile.start())
    setPhoneStatus('Ready. Scan the QR code with your phone camera.')
  } catch (error) {
    setPhoneStatus(`Could not start phone access: ${(error as Error).message}`, true)
  } finally {
    phoneStartButton.disabled = false
  }
})
phoneStopButton.addEventListener('click', async () => {
  phoneStopButton.disabled = true
  setPhoneStatus('Stopping phone access…')
  try {
    renderMobileStatus(await window.gogoagent.mobile.stop())
    setPhoneStatus('Phone access stopped. Existing pairings are no longer valid.')
  } catch (error) {
    setPhoneStatus(`Could not stop phone access: ${(error as Error).message}`, true)
  } finally {
    phoneStopButton.disabled = false
  }
})
phoneAddressSelect.addEventListener('change', () => {
  selectedPhoneUrl = phoneAddressSelect.value
  const connection = selectedPhoneConnection()
  if (connection) phoneQrImage.src = connection.qrDataUrl
})
phoneCopyLinkButton.addEventListener('click', async () => {
  const connection = selectedPhoneConnection()
  if (!connection) return
  try {
    await copyText(connection.pairingUrl)
    setPhoneStatus('Pairing link copied. Treat it like the pairing code until it is used or expires.')
  } catch (error) {
    setPhoneStatus(`Could not copy pairing link: ${(error as Error).message}`, true)
  }
})

// ---------- Boot ----------
hydrateIconPlaceholders()
renderSettingsControls()
renderLabelControls()
void refreshMobileStatus()

async function toggleArchivedWorkstreams() {
  clearRelated()
  showArchivedWorkstreams = !showArchivedWorkstreams
  lastProjectListFingerprint = null
  projects = []
  projectsSearch.value = ''
  showEmptyDetail(showArchivedWorkstreams ? 'Select an archived workstream.' : 'Select a workstream.')
  await loadAllProjects()
}

async function loadAllProjects(options: { preserveActiveDetail?: boolean } = {}) {
  const requestedArchived = showArchivedWorkstreams
  const version = ++projectsListVersion
  loadAllProjectsInFlight += 1
  refreshProjectsQueued = false
  try {
    pruneRendererCaches()
    const listedProjects = await window.gogoagent.projects.list({ archived: requestedArchived })
    if (version !== projectsListVersion || requestedArchived !== showArchivedWorkstreams) return
    lastProjectListFingerprint = `${requestedArchived ? 'archived' : 'active'}::` + listedProjects
      .map((p) => `${p.id}:${p.name}:${p.sessionCount}:${p.lastUpdatedAt}:${p.draft ? 'draft' : ''}:${p.activeTerminalIds?.join(',') ?? ''}:${p.needsInputTerminalIds?.join(',') ?? ''}:${p.archivedAt ?? ''}:${p.view?.viewedAt ?? ''}:${p.view?.terminalId ?? ''}:${p.newSinceLastView ? 'new' : ''}`)
      .join('|')
    setAppNotice('')
    projects = sortProjectsByActivity(listedProjects)
    renderProjectsList()
    // Re-select current project if it still exists, so UI stays put across refreshes.
    const activeProject = selectedProjectId ? projects.find((p) => p.id === selectedProjectId) : undefined
    if (selectedProjectId && activeProject) {
      const editingActive = stateEditing || documentEditing || !renameInput.classList.contains('hidden')
      if (options.preserveActiveDetail || editingActive) {
        if (currentDetail?.project.id === selectedProjectId) {
          currentDetail = { ...currentDetail, project: activeProject }
          setCachedValue(projectDetailCache, selectedProjectId, currentDetail)
          if (renameInput.classList.contains('hidden')) detailTitle.textContent = activeProject.name
          renderDetailMeta(activeProject)
          if (!stateEditing) renderWorkstreamDigest(currentDetail)
          if (!editingActive) {
            const targetProjectId = selectedProjectId
            const targetSelectionVersion = projectSelectionVersion
            projectDetailCache.delete(targetProjectId)
            void getProjectDetail(targetProjectId).then((freshDetail) => {
              if (targetSelectionVersion !== projectSelectionVersion || selectedProjectId !== targetProjectId) return
              if (stateEditing || documentEditing || !renameInput.classList.contains('hidden')) return
              const previousSessionKey = currentDetail?.sessions.map((session) => `${session.id}:${session.updatedAt}`).join('|')
              const nextSessionKey = freshDetail.sessions.map((session) => `${session.id}:${session.updatedAt}`).join('|')
              currentDetail = freshDetail
              syncProjectFromDetail(freshDetail.project)
              renderWorkstreamLaunchLabels(freshDetail)
              renderDetailMeta(freshDetail.project)
              renderWorkstreamDigest(freshDetail)
              renderRefinedLessons(freshDetail.refinedLessons)
              renderTouchedPaths(freshDetail.touchedPaths)
              if (previousSessionKey !== nextSessionKey) {
                renderTimeline(freshDetail)
                void loadWorkstreamOverviewExcerpts(freshDetail, targetSelectionVersion)
              }
            }).catch(() => undefined)
          }
        }
      } else {
        await selectProject(selectedProjectId)
      }
    } else if (selectedProjectId) {
      showEmptyDetail(projects.length === 0
        ? archivedViewEmptyMessage()
        : showArchivedWorkstreams ? 'Select an archived workstream.' : 'Select a workstream.')
    } else {
      detailEmptyText.textContent = projects.length === 0
        ? archivedViewEmptyMessage()
        : showArchivedWorkstreams ? 'Select an archived workstream.' : 'Select a workstream.'
    }
    void refreshWaitingQuestions()
    autoNameNewWorkstreams()
  } catch (error) {
    if (version !== projectsListVersion) return
    const message = `Failed to load workstreams: ${(error as Error).message}`
    setAppNotice(message)
    projectRows.clear()
    renderEmpty(projectsList, message)
  } finally {
    loadAllProjectsInFlight = Math.max(0, loadAllProjectsInFlight - 1)
  }
}

refreshButton.addEventListener('click', () => {
  void checkHealth()
  void loadExistingTerminals()
  void loadAllProjects()
})
projectsSearch.addEventListener('input', () => {
  sidebarPages.search = 1
  renderProjectsList()
  projectsList.scrollTop = 0
})
detailNewHere.addEventListener('click', () => {
  const project = currentDetail?.project
  if (!project || project.archivedAt || projectMoves.label(project.id)) return
  appShell.classList.remove('terminal-focused')
  if (sidebar.offsetWidth === 0) setWorkstreamListOpen(true)
  launchHere(project.repoRoot)
})
globalLaunchToggle.addEventListener('click', () => {
  const open = globalLaunchPanel.classList.contains('hidden')
  setLauncherOpen(open)
  if (open) globalCwdInput.focus()
})
showArchivedButton.addEventListener('click', () => void toggleArchivedWorkstreams())
timelineToggleAllButton.addEventListener('click', () => toggleAllTimelineSessions())
detailTimeline.addEventListener('click', handleTimelineClick)
globalCwdInput.value = localStorage.getItem(GLOBAL_CWD_STORAGE_KEY) ?? ''
const storedLaunchKind = localStorage.getItem(GLOBAL_LAUNCH_KIND_STORAGE_KEY)
setGlobalLaunchKind(storedLaunchKind === 'codex' || storedLaunchKind === 'agy' || storedLaunchKind === 'shell' ? storedLaunchKind : 'claude')
globalCwdInput.addEventListener('keydown', (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (moveDirectorySuggestion(event.key === 'ArrowDown' ? 1 : -1)) event.preventDefault()
    return
  }
  if (event.key === 'Tab' && cwdCompletionState?.completions.length && ((cwdCompletionState.index ?? -1) >= 0 || globalCwdInput.value.trim().length > 0)) {
    event.preventDefault()
    acceptDirectorySuggestion()
    return
  }
  if (event.key === 'Escape') {
    if (!globalCwdSuggestions.classList.contains('hidden')) clearDirectorySuggestions()
    else {
      setLauncherOpen(false)
      globalLaunchToggle.focus()
    }
    return
  }
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault()
    if ((cwdCompletionState?.index ?? -1) >= 0) acceptDirectorySuggestion()
    else void startGlobalWorkstream()
  }
})
globalCwdInput.addEventListener('input', () => {
  refreshLaunchPreview(180)
  globalCwdInput.setAttribute('aria-invalid', 'false')
  globalLaunchStatus.textContent = ''
  clearDirectorySuggestions()
  scheduleDirectorySuggestions()
})
globalCwdInput.addEventListener('focus', () => {
  if (readRecentDirectories().length > 0) showRecentDirectorySuggestions()
  else scheduleDirectorySuggestions()
})
globalCwdInput.addEventListener('blur', () => {
  requestAnimationFrame(showLaunchFolderName)
  window.setTimeout(clearDirectorySuggestions, 120)
})
if (window.gogoagent.system.remote) {
  globalBrowseButton.title = 'Type a remote directory; suggestions come from the remote machine.'
  globalBrowseButton.setAttribute('aria-label', globalBrowseButton.title)
  globalCwdInput.title = 'Directory on the remote machine. Type to see matching folders.'
}
globalBrowseButton.addEventListener('click', () => void browseForGlobalDirectory())
globalUseCurrentButton.addEventListener('click', () => useCurrentProjectForGlobalLaunch())
for (const input of globalLaunchKindInputs) {
  input.addEventListener('change', () => {
    if (input.checked) setGlobalLaunchKind(input.value as TerminalKind)
  })
}
globalTask.addEventListener('input', updateGlobalLaunchControls)
newWorkstreamButton.addEventListener('click', () => void startGlobalWorkstream())
labelWorkstreamsButton.addEventListener('click', () => void labelWorkstreamNames())
labelWorkstreamsRetryButton.addEventListener('click', () => {
  const projectIds = [...failedLabelProjectIds]
  failedLabelProjectIds = []
  renderLabelControls()
  void labelWorkstreamNames({ projectIds })
})
refineButton.addEventListener('click', () => void runRefine())
for (const container of [terminalConversations, terminalResumeMenu]) {
  container.addEventListener('click', async event => {
    if (!currentDetail || container.dataset.workstreamId !== currentDetail.project.id) return
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('.resume-conversation') : null
    const kind = button?.dataset.agentKind
    if (!button?.dataset.sessionId || (kind !== 'agy' && kind !== 'claude' && kind !== 'codex')) return
    terminalResumeMenu.hidePopover()
    button.disabled = true
    try {
      await createTerminal(kind, button.dataset.sessionId)
    } finally {
      button.disabled = !canLaunch(kind)
    }
  })
}
terminalLaunchControls.addEventListener('click', event => {
  if (event.target instanceof Element && event.target.closest('button')) terminalLaunchControls.hidePopover()
}, { capture: true })
terminalTools.addEventListener('beforetoggle', event => {
  if (event.newState === 'closed' && terminalEndArmedId) {
    clearTerminalEndArm()
    renderTerminalStatus()
  }
})
terminalTools.addEventListener('click', event => {
  const button = event.target instanceof Element && event.target.closest('button')
  if (button === terminalQuickReadButton || button === terminalPasteContextButton) terminalTools.hidePopover()
}, { capture: true })
newShellButton.addEventListener('click', () => void createTerminal('shell'))
newClaudeButton.addEventListener('click', () => void activateOrCreateAgentTerminal('claude'))
newCodexButton.addEventListener('click', () => void activateOrCreateAgentTerminal('codex'))
newAgyButton.addEventListener('click', () => void activateOrCreateAgentTerminal('agy'))
documentDraftButton.addEventListener('click', () => void draftWorkstreamDocument())
documentPendingBanner.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  const button = target.closest<HTMLButtonElement>('button[data-pending-action]')
  const action = button?.dataset.pendingAction
  if (action === 'apply') void applyPendingAutoDraft()
  else if (action === 'review') reviewPendingAutoDraft()
  else if (action === 'dismiss') void dismissPendingAutoDraftInUi()
})
documentEditButton.addEventListener('click', () => {
  if (currentWorkstreamDocument && !isWorkstreamArchivePending()) {
    documentStatus.textContent = ''
    showDocumentEditor(currentWorkstreamDocument)
  }
})
documentSaveButton.addEventListener('click', () => void saveWorkstreamDocument())
documentCancelButton.addEventListener('click', () => {
  if (documentDraftSuspendedManual && selectedProjectId) {
    const rawManual = documentDraftSuspendedManual
    documentDraftSuspendedManual = undefined
    const restored: DocumentDraftState = currentWorkstreamDocument
      ? rebaseManualDraftOntoDocument(rawManual, currentWorkstreamDocument).rebased
      : { ...rawManual }
    workstreamDrafts.setDocument(currentDraftHostKey(), selectedProjectId, restored)
    showDocumentEditor(restored.document, undefined, { restoreDraft: restored, focus: true })
    if (restored.conflictSections && Object.keys(restored.conflictSections).length > 0) {
      documentStatus.textContent = 'Restored your manual draft. Compare the latest saved sections with your draft before saving.'
    } else {
      documentStatus.textContent = 'Restored your manual draft.'
    }
    return
  }
  pendingWorkstreamDocument = null
  documentEditing = false
  documentDraftBaseRevision = null
  documentDraftBaseSections = null
  documentDraftReview = undefined
  documentDraftConflictRevision = undefined
  documentDraftConflictSections = undefined
  documentDraftSuspendedManual = undefined
  if (selectedProjectId) workstreamDrafts.clearDocument(currentDraftHostKey(), selectedProjectId)
  documentStatus.textContent = ''
  renderWorkstreamDocument()
})
documentForm.addEventListener('focusin', (event) => {
  const target = event.target
  if (!(target instanceof HTMLTextAreaElement)) return
  const match = target.id.match(/^document-section-input-(.+)$/)
  if (match) documentDraftActiveField = match[1] as keyof WorkstreamDocumentSections
  captureCurrentDocumentDraft()
})
documentForm.addEventListener('input', () => noteDocumentDraftEdited())
for (const eventName of ['keyup', 'mouseup', 'select'] as const) {
  documentForm.addEventListener(eventName, () => captureCurrentDocumentDraft())
}
documentForm.addEventListener('scroll', () => captureCurrentDocumentDraft(), true)
// Preserve the highlighted sentence while the share button takes a pointer click.
for (const source of [documentArticle, overviewChatHistory]) {
  source.addEventListener('mousedown', event => {
    if (event.target instanceof Element && event.target.closest('[data-share-selection], [data-share-turn]')) event.preventDefault()
  })
}
documentArticle.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  const source = target.closest<HTMLButtonElement>('button[data-session-id]')
  if (source?.dataset.sessionId) void openSessionTranscript(source.dataset.sessionId)
  const linked = target.closest<HTMLButtonElement>('button[data-workstream-id]')
  if (linked?.dataset.workstreamId) void selectProject(linked.dataset.workstreamId)
  if (target.closest('button[data-queue-open-question]')) prefillInvestigation(currentWorkstreamDocument?.sections.openQuestions ?? '')
  if (target.closest('[data-share-selection]')) reviewSelectedFinding(target.closest('section')?.querySelector('p') ?? null, currentWorkstreamDocument?.sections.findings ?? '')
})
overviewChatMode.addEventListener('change', () => {
  renderOverviewChat()
  captureCurrentAskDraft()
})
overviewChatSection.addEventListener('change', () => captureCurrentAskDraft())
workstreamsToggle.addEventListener('click', () => setWorkstreamListOpen(!appShell.classList.contains('sidebar-open')))
sidebarReturnButton.addEventListener('click', () => setWorkstreamListOpen(false))
overviewChatToggle.addEventListener('click', () => setKnowledgeOpen(!detailRoot.classList.contains('knowledge-open')))
overviewChatClose.addEventListener('click', () => setKnowledgeOpen(false))
overviewChatBackdrop.addEventListener('click', () => setKnowledgeOpen(false))
window.matchMedia('(max-width: 1119px)').addEventListener('change', (event) => {
  if (!event.matches) {
    appShell.classList.remove('sidebar-open')
    workstreamsToggle.setAttribute('aria-expanded', 'false')
  }
})
document.addEventListener('keydown', (event) => {
  if (!detailRoot.classList.contains('knowledge-open') || document.querySelector('dialog:modal')) return
  if (event.key === 'Escape') setKnowledgeOpen(false)
  if (event.key === 'Tab') {
    const focusables = [...overviewChatCard.querySelectorAll<HTMLElement>('button:not([disabled]), select:not([disabled]), textarea:not([disabled]), input:not([disabled])')]
      .filter((element) => element.getClientRects().length > 0)
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (first && last && ((event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last))) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
    }
  }
})
overviewChatSend.addEventListener('click', () => void sendOverviewChat())
overviewChatQuestion.addEventListener('input', () => noteAskDraftEdited())
for (const eventName of ['keyup', 'mouseup', 'select', 'scroll'] as const) {
  overviewChatQuestion.addEventListener(eventName, () => captureCurrentAskDraft())
}
overviewChatQuestion.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault()
    void sendOverviewChat()
  }
})
overviewChatHistory.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  const share = target.closest<HTMLButtonElement>('button[data-share-turn]')
  if (share && currentDetail) {
    const turn = overviewChatByWorkstream.get(currentDetail.project.id)?.[Number(share.dataset.shareTurn)]
    if (turn) reviewSelectedFinding(share.closest('.overview-chat-turn'), turn.text)
    return
  }
  const source = target.closest<HTMLButtonElement>('button[data-session-id]')
  if (source?.dataset.sessionId) { setKnowledgeOpen(false); void openSessionTranscript(source.dataset.sessionId) }
  const review = target.closest<HTMLButtonElement>('button[data-review-turn]')
  if (review?.dataset.reviewTurn) reviewOverviewEdit(Number(review.dataset.reviewTurn))
  const queue = target.closest<HTMLButtonElement>('button[data-queue-turn]')
  if (queue?.dataset.queueTurn) {
    const index = Number(queue.dataset.queueTurn)
    const question = currentDetail ? overviewChatByWorkstream.get(currentDetail.project.id)?.[index - 1]?.text : ''
    if (question) prefillInvestigation(question)
  }
})
investigationAdd.addEventListener('click', () => void addInvestigation())
terminalHudToggle.addEventListener('click', () => setHudOpen(!hudOpen, true))
investigationList.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  const child = target.closest<HTMLButtonElement>('button[data-open-child]')
  if (child?.dataset.openChild) { void selectProject(child.dataset.openChild); return }
  const remove = target.closest<HTMLButtonElement>('button[data-remove-id]')
  if (remove?.dataset.removeId) { void removeInvestigation(remove.dataset.removeId); return }
  const start = target.closest<HTMLButtonElement>('button[data-start-id]')
  if (!start?.dataset.startId) return
  const kind = start.closest('.investigation-row')?.querySelector<HTMLSelectElement>('select')?.value
  if (kind === 'claude' || kind === 'codex' || kind === 'agy') reviewInvestigationStart(start.dataset.startId, kind)
})
investigationStartCancel.addEventListener('click', () => investigationStartDialog.close())
investigationStartDialog.addEventListener('close', () => { investigationStartPending = null })
investigationStartConfirm.addEventListener('click', () => {
  const pending = investigationStartPending
  investigationStartDialog.close()
  if (pending) void startInvestigation(pending.id, pending.kind)
})
investigationParent.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  const button = target.closest<HTMLButtonElement>('button[data-parent-id]')
  if (button?.dataset.parentId) void selectProject(button.dataset.parentId)
  if (target.closest('button[data-propose-parent]')) void proposeParentArticleUpdate()
})
workstreamViewTabs.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  const button = target.closest<HTMLButtonElement>('.workstream-view-tab')
  const view = button?.dataset.view
  if (view === 'overview' || view === 'reader' || view === 'activity' || view === 'terminal') setWorkstreamView(view)
})
workstreamChangesActivity.addEventListener('click', () => setWorkstreamView('activity'))
workstreamChangesList.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element) || !currentDetail) return
  const row = target.closest<HTMLButtonElement>('button[data-change-action]')
  const action = row?.dataset.changeAction
  if (action === 'terminal' && row?.dataset.changeId) void jumpToNeedsInputTerminal(currentDetail.project.id, row.dataset.changeId)
  else if (action === 'session' && row?.dataset.changeId) void openSessionTranscript(row.dataset.changeId)
  else if (action === 'article') document.querySelector('.workstream-document-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  else if (action === 'handoff') { workstreamHandoff.open = true; workstreamHandoff.scrollIntoView({ behavior: 'smooth', block: 'start' }) }
  else if (action === 'activity') setWorkstreamView('activity')
})
terminalCloseButton.addEventListener('click', () => void closeActiveTerminal())
terminalQuickReadButton.addEventListener('click', () => {
  const filePath = terminalQuickReadButton.dataset.filePath
  if (filePath && selectedProjectId) void openFileReader(filePath, selectedProjectId, activeTerminalId)
})
readerRecentRefresh.addEventListener('click', (event) => {
  event.preventDefault()
  event.stopPropagation()
  if (selectedProjectId) void loadWorkstreamReadableFiles(selectedProjectId)
})
readerRecentList.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-recent-file-path]') : null
  if (!target || !selectedProjectId) return
  const filePath = target.dataset.recentFilePath
  if (filePath) void openFileReader(filePath, selectedProjectId, activeTerminalId)
})
terminalHost.addEventListener('pointerdown', (event) => {
  if (event.button !== 2) return
  const pane = event.target instanceof Element ? event.target.closest<HTMLElement>('.terminal-pane') : null
  const view = pane?.dataset.terminalId ? terminalViews.get(pane.dataset.terminalId) : undefined
  cachedRightClickTerminalId = view?.record.id ?? null
  cachedRightClickSelection = view?.terminal.getSelection?.() ?? ''
}, true)
terminalHost.addEventListener('contextmenu', (event) => {
  const pane = event.target instanceof Element ? event.target.closest<HTMLElement>('.terminal-pane') : null
  const view = pane?.dataset.terminalId ? terminalViews.get(pane.dataset.terminalId) : undefined
  if (!view) return
  const selection = view.terminal.getSelection?.() || (cachedRightClickTerminalId === view.record.id ? cachedRightClickSelection : '')
  if (!selection.trim()) return
  event.preventDefault()
  contextTerminalId = view.record.id
  contextSelection = selection
  terminalContextMenu.classList.remove('hidden')
  const bounds = terminalContextMenu.getBoundingClientRect()
  terminalContextMenu.style.left = `${Math.max(8, Math.min(event.clientX || 30, window.innerWidth - bounds.width - 8))}px`
  terminalContextMenu.style.top = `${Math.max(8, Math.min(event.clientY || 30, window.innerHeight - bounds.height - 8))}px`
  terminalContextOpen.focus()
})
terminalHost.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return
  const view = activeTerminalId ? terminalViews.get(activeTerminalId) : undefined
  if (view) focusTerminalWithoutPageScroll(view)
})
terminalContextOpen.addEventListener('click', () => {
  const view = contextTerminalId ? terminalViews.get(contextTerminalId) : undefined
  const filePath = selectedFilePath(contextSelection)
  hideTerminalContextMenu()
  if (view && filePath) void openFileReader(filePath, view.record.workstreamId ?? null, view.record.id)
})
terminalContextNote.addEventListener('click', () => {
  const view = contextTerminalId ? terminalViews.get(contextTerminalId) : undefined
  const selection = contextSelection.trim()
  hideTerminalContextMenu()
  const workstreamId = view?.record.workstreamId ?? selectedProjectId
  if (!selection || !workstreamId || workstreamId !== selectedProjectId) return
  appendReaderSelectionToNotes({
    workstreamId,
    filePath: view?.record.cwd ?? currentDetail?.project.repoRoot ?? 'Terminal',
    displayPath: view ? `${terminalLabel(view.record.kind)} terminal` : 'Terminal',
    excerpt: selection.slice(0, 1400),
  })
})
terminalContextCopy.addEventListener('click', () => {
  const selection = contextSelection
  hideTerminalContextMenu()
  if (selection) void copyText(selection)
})
document.addEventListener('pointerdown', (event) => {
  if (!terminalContextMenu.contains(event.target as Node)) hideTerminalContextMenu()
  if (!readerSelectionBar.contains(event.target as Node) && !fileReaderContent.contains(event.target as Node)) {
    hideReaderSelectionBar()
  }
}, true)
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    hideTerminalContextMenu()
    hideReaderSelectionBar()
  }
})
contentRoot.addEventListener('scroll', () => hideReaderSelectionBar(), { passive: true })
fileReaderContent.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  const copyButton = target.closest<HTMLButtonElement>('button[data-copy-code]')
  if (copyButton) {
    const code = copyButton.closest('.reader-code-block')?.querySelector('pre code')?.textContent ?? ''
    void copyText(code)
      .then(() => flashButton(copyButton, 'Copied'))
      .catch(() => flashButton(copyButton, 'Failed'))
    return
  }
  const fileLink = target.closest<HTMLButtonElement>('button[data-reader-href]')
  if (fileLink && selectedProjectId) {
    const href = fileLink.dataset.readerHref ?? ''
    const cleaned = selectedFilePath(href)
    const resolved = resolveReaderHref(href, readerFile?.path)
    const fallback = cleaned
      && !cleaned.startsWith('/')
      && !cleaned.startsWith('~/')
      && !cleaned.startsWith('./')
      && !cleaned.startsWith('../')
      && cleaned.includes('/')
      && cleaned !== resolved
      ? cleaned
      : undefined
    if (resolved) void openFileReader(resolved, selectedProjectId, readerTerminalId, fallback)
    return
  }
  const sectionAction = target.closest<HTMLButtonElement>('button[data-reader-section-action]')
  if (sectionAction) {
    const headingRow = sectionAction.closest<HTMLElement>('.reader-heading-row')
    const context = headingRow ? extractMarkdownSectionContext(headingRow) : null
    if (context) openReaderActionDialog(context, 'branch')
  }
})
fileReaderContent.addEventListener('mouseup', () => {
  window.setTimeout(() => updateReaderSelectionBar(), 0)
})
fileReaderContent.addEventListener('keyup', () => {
  window.setTimeout(() => updateReaderSelectionBar(), 0)
})
document.addEventListener('selectionchange', () => {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed) hideReaderSelectionBar()
})
readerSelectionBar.addEventListener('pointerdown', (event) => {
  // Keep the highlighted text visible until the click handler reads it.
  event.preventDefault()
})
readerSelectionNote.addEventListener('click', () => {
  if (pendingReaderSelection) appendReaderSelectionToNotes(pendingReaderSelection)
})
readerSelectionSend.addEventListener('click', () => {
  if (pendingReaderSelection) openReaderActionDialog(pendingReaderSelection, 'send')
})
readerNotesToggle.addEventListener('click', () => {
  setReaderNotesOpen(!readerNotesOpen, !readerNotesOpen)
})
readerNotesClose.addEventListener('click', () => {
  setReaderNotesOpen(false)
})
readerNotesPanel.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey) {
    event.preventDefault()
    event.stopPropagation()
    setReaderNotesOpen(false)
  }
})
readerNotesInput.addEventListener('input', () => {
  saveCurrentReaderNotes(readerNotesInput.value)
})
readerNotesInput.addEventListener('blur', () => {
  flushPendingScratchpadSync(selectedProjectId ?? undefined)
})
readerNotesInput.addEventListener('select', () => updateReaderNotesActionLabel())
readerNotesInput.addEventListener('keyup', () => updateReaderNotesActionLabel())
readerNotesInput.addEventListener('mouseup', () => updateReaderNotesActionLabel())
readerNotesCopy.addEventListener('click', () => {
  const notes = selectedProjectId ? (readerNotesByWorkstream.get(selectedProjectId) ?? '').trim() : ''
  if (!notes) return
  void copyText(notes).then(() => {
    setReaderNotesStatus('Copied to clipboard', 2000)
  }).catch(() => {
    setReaderNotesStatus('Could not copy notes', 2500)
  })
})
readerNotesAgent.addEventListener('pointerdown', (event) => {
  // Keep any highlighted subset inside the textarea intact until click reads it.
  event.preventDefault()
})
readerNotesAgent.addEventListener('click', () => {
  if (!selectedProjectId) return
  const notes = readerNotesByWorkstream.get(selectedProjectId) ?? ''
  const batch = extractReaderNotesBatch(notes)
  if (!batch) return
  const label = batch.mode === 'selection'
    ? `Selected notes (${batch.itemCount} item${batch.itemCount === 1 ? '' : 's'})`
    : batch.mode === 'open'
      ? `Open reading notes (${batch.itemCount} item${batch.itemCount === 1 ? '' : 's'})`
      : `Reading notes (${batch.itemCount} item${batch.itemCount === 1 ? '' : 's'})`
  openReaderActionDialog({
    workstreamId: selectedProjectId,
    filePath: readerFile?.path ?? currentDetail?.project.repoRoot ?? 'Reading notes',
    displayPath: label,
    heading: 'Grouped feedback',
    excerpt: batch.text,
    batchNotes: {
      mode: batch.mode,
      itemCount: batch.itemCount,
      selectionStart: batch.selectionStart,
      selectionEnd: batch.selectionEnd,
      openBlocks: batch.openBlocks,
    },
  }, runningWorkstreamAgentForReader() ? 'send' : 'branch')
})
readerNotesClear.addEventListener('click', () => {
  if (!selectedProjectId) return
  const notes = (readerNotesByWorkstream.get(selectedProjectId) ?? '').trim()
  if (!notes) return
  if (!readerNotesClearArmed) {
    readerNotesClearArmed = true
    readerNotesClear.classList.add('confirming')
    readerNotesClear.textContent = 'Confirm clear?'
    setReaderNotesStatus('Click again to clear these notes.', 4000)
    readerNotesClearTimer = window.setTimeout(() => disarmReaderNotesClear(), 4000)
    return
  }
  saveCurrentReaderNotes('', true)
})
readerSelectionBranch.addEventListener('click', () => {
  if (pendingReaderSelection) openReaderActionDialog(pendingReaderSelection, 'branch')
})
readerSelectionAsk.addEventListener('click', () => {
  if (pendingReaderSelection) openReaderInKnowledgeDesk(pendingReaderSelection)
})
readerActionCancel.addEventListener('click', () => readerActionDialog.close())
readerActionDialog.addEventListener('close', () => { activeReaderAction = null })
for (const input of readerActionModeInputs) {
  input.addEventListener('change', () => renderReaderActionDialogMode())
}
readerActionSaveNote.addEventListener('click', () => {
  if (!activeReaderAction || activeReaderAction.batchNotes) return
  const note = readerActionPrompt.value.trim()
  const context = activeReaderAction
  readerActionDialog.close()
  appendReaderSelectionToNotes(context, note)
})
readerActionAskReadonly.addEventListener('click', () => {
  if (activeReaderAction) openReaderInKnowledgeDesk(activeReaderAction)
})
readerActionQueue.addEventListener('click', () => void submitReaderAction(true))
readerActionForm.addEventListener('submit', (event) => {
  event.preventDefault()
  void submitReaderAction(false)
})
readerActionPrompt.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault()
    void submitReaderAction(false)
  }
})
fileReaderForm.addEventListener('submit', (event) => {
  event.preventDefault()
  void readReaderPath()
})
fileReaderForm.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !readerFile) return
  event.preventDefault()
  fileReaderPath.value = readerFile.path
  setReaderPathOpen(false)
  fileReaderContent.focus({ preventScroll: true })
})
fileReaderPathToggle.addEventListener('click', () => {
  const opening = fileReaderForm.classList.contains('hidden')
  setReaderPathOpen(opening, opening)
})
fileReaderView.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const target = event.target
  if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"], .reader-image')) return
  const scrollContent = contentRoot.scrollHeight > contentRoot.clientHeight + 1
  const step = 56
  const page = Math.max(step, Math.round((scrollContent ? contentRoot.clientHeight : window.innerHeight) * 0.85))
  const distance = event.key === 'ArrowDown' ? step
    : event.key === 'ArrowUp' ? -step
      : event.key === 'PageDown' ? page
        : event.key === 'PageUp' ? -page : null
  if (distance !== null) {
    event.preventDefault()
    if (scrollContent) contentRoot.scrollBy({ top: distance, behavior: 'auto' })
    else window.scrollBy({ top: distance, behavior: 'auto' })
  } else if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault()
    if (scrollContent) contentRoot.scrollTop = event.key === 'Home' ? 0 : contentRoot.scrollHeight
    else window.scrollTo({ top: event.key === 'Home' ? 0 : document.documentElement.scrollHeight, behavior: 'auto' })
  }
})
readingListToggle.addEventListener('click', () => {
  readingListOpen = !readingListOpen
  renderReadingList()
})
readFileByPath.addEventListener('click', () => void openFileReader('', selectedProjectId))
fileReaderHtmlMode.addEventListener('click', () => {
  if (!readerFile || !isReaderHtmlFile(readerFile)) return
  readerHtmlViewMode = readerHtmlViewMode === 'preview' ? 'source' : 'preview'
  renderCurrentReaderFile()
})
fileReaderHtmlScripts.addEventListener('click', () => {
  if (!readerFile || !isReaderHtmlFile(readerFile)) return
  readerHtmlAllowScripts = !readerHtmlAllowScripts
  renderCurrentReaderFile()
})
fileReaderRefresh.addEventListener('click', () => {
  if (!readerFile || !readerWorkstreamId) return
  fileReaderPath.value = readerFile.path
  readerTerminalId = resolveWorkstreamTerminalId(
    readerWorkstreamId,
    readerLastOpenByWorkstream.get(readerWorkstreamId)?.terminalId,
  ) ?? null
  void readReaderPath()
})
fileReaderKeep.addEventListener('click', () => {
  if (!readerFile || !readerWorkstreamId) return
  const paths = readingFilesByWorkstream[readerWorkstreamId] ?? []
  if (paths.includes(readerFile.path)) return
  readingFilesByWorkstream[readerWorkstreamId] = [readerFile.path, ...paths].slice(0, 30)
  saveReadingFiles(readerWorkstreamId)
  renderReadingList()
  updateReaderKeepButton()
})
function onReadingListClick(event: MouseEvent) {
  const target = event.target
  if (!(target instanceof Element) || !selectedProjectId) return
  const list = event.currentTarget as HTMLElement
  const open = target.closest<HTMLButtonElement>('button[data-reading-index]')
  const remove = target.closest<HTMLButtonElement>('button[data-remove-reading-index]')
  const paths = readingFilesByWorkstream[selectedProjectId] ?? []
  if (open?.dataset.readingIndex) {
    const filePath = paths[Number(open.dataset.readingIndex)]
    if (filePath) void openFileReader(filePath, selectedProjectId)
  } else if (remove?.dataset.removeReadingIndex) {
    const removedIndex = Number(remove.dataset.removeReadingIndex)
    paths.splice(removedIndex, 1)
    readingFilesByWorkstream[selectedProjectId] = paths
    saveReadingFiles(selectedProjectId)
    renderReadingList()
    updateReaderKeepButton()
    if (paths.length) {
      list.querySelector<HTMLButtonElement>(`button[data-reading-index="${Math.min(removedIndex, paths.length - 1)}"]`)?.focus()
    } else {
      (list === readerSavedList ? fileReaderContent : readingListToggle).focus()
    }
  }
}
readingList.addEventListener('click', onReadingListClick)
readerSavedList.addEventListener('click', onReadingListClick)
workstreamDigest.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element) || !currentDetail) return
  const row = target.closest<HTMLElement>('.workstream-digest-row.actionable')
  if (!row || !workstreamDigest.contains(row)) return
  if (row.dataset.terminalId) void jumpToNeedsInputTerminal(currentDetail.project.id, row.dataset.terminalId)
  else if (row.dataset.sessionId) void openSessionTranscript(row.dataset.sessionId)
})
workstreamDigest.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return
  const target = event.target
  if (!(target instanceof Element) || !currentDetail) return
  const row = target.closest<HTMLElement>('.workstream-digest-row.actionable')
  if (!row || !workstreamDigest.contains(row)) return
  event.preventDefault()
  if (row.dataset.terminalId) void jumpToNeedsInputTerminal(currentDetail.project.id, row.dataset.terminalId)
  else if (row.dataset.sessionId) void openSessionTranscript(row.dataset.sessionId)
})
headerCopyContextButton.addEventListener('click', () => void copyResumeContext(headerCopyContextButton))
headerSendRemoteButton.addEventListener('click', () => void openHandoffDialog())
terminalPasteContextButton.addEventListener('click', () => void pasteResumeContextIntoActiveTerminal())
terminalCopyLogButton.addEventListener('click', () => void copyActiveTerminalLog())
detailTitle.addEventListener('click', startInlineRename)
detailActions.addEventListener('click', event => {
  const button = event.target instanceof Element && event.target.closest('button')
  // Copy reports success or failure on the button itself.
  if (button && button !== headerCopyContextButton) detailActions.hidePopover()
}, { capture: true })
renameWorkstreamButton.addEventListener('click', startInlineRename)
renameSaveButton.addEventListener('click', () => void saveWorkstreamName())
renameCancelButton.addEventListener('click', () => cancelInlineRename())
archiveWorkstreamButton.addEventListener('click', () => {
  if (currentDetail) void toggleWorkstreamArchive(currentDetail.project, 'detail')
})
terminalFocusButton.addEventListener('click', () => toggleTerminalFocus())
stateEditButton.addEventListener('click', editWorkstreamState)
stateSaveButton.addEventListener('click', () => void saveWorkstreamState())
stateCancelButton.addEventListener('click', cancelWorkstreamStateEdit)
renameInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault()
    void saveWorkstreamName()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    cancelInlineRename()
  }
})
transcriptButton.addEventListener('click', () => void openWorkstreamTranscript())
transcriptSearch.addEventListener('input', () => {
  resetTranscriptPagination()
  if (transcriptSearchTimer !== null) window.clearTimeout(transcriptSearchTimer)
  transcriptSearchTimer = window.setTimeout(() => {
    transcriptSearchTimer = null
    const query = transcriptSearch.value.trim()
    if (query && activeTranscript) {
      void runTranscriptFullSearch(activeTranscript, query)
      if ((activeTranscript.pendingSessions?.length ?? 0) > 0) {
        void loadAllTranscriptSessionsForSearch()
        return
      }
    } else if (activeTranscript) {
      activeTranscript.remoteSearchQuery = undefined
      activeTranscript.remoteSearchScopeKey = undefined
      activeTranscript.remoteSearchResults = undefined
      activeTranscript.remoteSearching = false
      activeTranscript.remoteSearchError = undefined
    }
    renderTranscriptDialog()
  }, TRANSCRIPT_SEARCH_DEBOUNCE_MS)
})
transcriptBody.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  if (target.closest('.transcript-load-more-messages')) {
    transcriptVisibleMessageLimit += TRANSCRIPT_MESSAGE_PAGE_SIZE
    renderTranscriptDialog()
    return
  }
  if (target.closest('.transcript-load-more-sessions')) {
    void loadMoreTranscriptSessions()
    return
  }
  const openHitBtn = target.closest<HTMLButtonElement>('.transcript-open-search-hit')
  if (openHitBtn?.dataset.searchSessionId && openHitBtn.dataset.searchMessageId) {
    void openSessionTranscript(openHitBtn.dataset.searchSessionId, {
      messageId: openHitBtn.dataset.searchMessageId,
      timestamp: openHitBtn.dataset.searchTimestamp || undefined,
      query: transcriptSearch.value.trim() || undefined,
    })
    return
  }
  const gapBtn = target.closest<HTMLButtonElement>('.transcript-load-gap')
  if (gapBtn?.dataset.loadGapSession) {
    void loadFullTranscriptGapForSection(gapBtn.dataset.loadGapSession)
  }
})
copyTranscriptButton.addEventListener('click', () => void copyTranscript())
suggestTitleButton.addEventListener('click', () => void runSuggestTitle())
switcherClose.addEventListener('click', () => switcherDialog.close())
keyboardHelpClose.addEventListener('click', () => keyboardHelpDialog.close())
keyboardHelpOpen.addEventListener('click', () => {
  settingsDialog.close()
  openKeyboardHelp()
})
switcherDialog.addEventListener('close', () => {
  switcherFrozenOrder = null
  switcherUserMovedSelection = false
  resetSwitcherFileSearch()
  if (!switcherSelecting) switcherReturnFocus?.focus()
  switcherSelecting = false
  switcherReturnFocus = null
})
switcherQuery.addEventListener('input', () => {
  switcherIndex = 0
  switcherUserMovedSelection = false
  if (switcherScope === 'current') {
    scheduleSwitcherFileSearch(switcherQuery.value)
  } else {
    renderSwitcher(false)
  }
})
switcherQuery.addEventListener('keydown', (event) => {
  if (switcherScope === 'workstreams' && event.altKey && !event.ctrlKey && !event.metaKey) {
    const target = switcherItems[switcherIndex]
    if (target?.kind !== 'workstream') return
    if (event.code === 'KeyP') {
      event.preventDefault()
      togglePinnedWorkstream(target.id)
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      const visiblePinned = switcherItems
        .filter((item): item is Extract<SwitcherTarget, { kind: 'workstream' }> => item.kind === 'workstream')
        .filter((item) => pinnedWorkstreamIds.has(item.id))
        .map((item) => item.id)
      movePinnedWorkstream(target.id, event.key === 'ArrowUp' ? -1 : 1, visiblePinned)
    } else {
      return
    }
    switcherFrozenOrder = buildQuickSwitchOrder({
      sidebarProjectIds: projects.map((project) => project.id),
      recentProjectIds: workstreamVisitTracker.recentIds(selectedProjectId),
      currentProjectId: selectedProjectId,
      limit: projects.length,
    })
    renderSwitcher()
    const selectedIndex = switcherItems.findIndex((item) => item.kind === 'workstream' && item.id === target.id)
    if (selectedIndex >= 0) {
      switcherIndex = selectedIndex
      renderSwitcher('index')
      switcherResults.querySelector<HTMLElement>('.switcher-row.active')?.scrollIntoView({ block: 'nearest' })
    }
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    if (!switcherItems.length) return
    switcherPendingEnter = null
    switcherUserMovedSelection = true
    switcherIndex = (switcherIndex + (event.key === 'ArrowDown' ? 1 : -1) + switcherItems.length) % switcherItems.length
    renderSwitcher('index')
    switcherResults.querySelector<HTMLElement>('.switcher-row.active')?.scrollIntoView({ block: 'nearest' })
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const query = switcherQuery.value.trim()
    if (
      switcherScope === 'current'
      && query
      && !switcherUserMovedSelection
      && selectedProjectId
      && (switcherFileSearchLoading || switcherFileSearchTimer !== null || (switcherFileSearchCompletedQuery !== query && !switcherFileSearchFallbackLocal))
    ) {
      if (!switcherFileSearchLoading && switcherFileSearchTimer === null) {
        scheduleSwitcherFileSearch(query)
      }
      switcherPendingEnter = {
        openGeneration: switcherOpenGeneration,
        searchGeneration: switcherFileSearchGeneration,
        workstreamId: selectedProjectId,
        query,
      }
      switcherFileSearchFlush?.()
      return
    }
    switcherPendingEnter = null
    void chooseSwitcherTarget(switcherIndex)
  }
})
switcherResults.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  const row = target.closest<HTMLButtonElement>('button[data-switcher-index]')
  if (row?.dataset.switcherIndex) {
    switcherPendingEnter = null
    void chooseSwitcherTarget(Number(row.dataset.switcherIndex))
  }
})
document.addEventListener('keydown', (event) => {
  if (event.key === 'F1' && !event.altKey && !event.ctrlKey && !event.metaKey) {
    if (!keyboardHelpDialog.open && document.querySelector('dialog[open]')) return
    event.preventDefault()
    event.stopPropagation()
    if (keyboardHelpDialog.open) keyboardHelpDialog.close()
    else openKeyboardHelp()
    return
  }
  const key = event.key.toLowerCase()
  if (!event.altKey && event.shiftKey && (event.ctrlKey || event.metaKey) && (key === 'p' || key === 'l')) {
    if (!switcherDialog.open && document.querySelector('dialog[open]')) return
    event.preventDefault()
    event.stopPropagation()
    const scope = key === 'p' ? 'workstreams' : 'current'
    if (switcherDialog.open && switcherScope === scope) switcherDialog.close()
    else openSwitcher(scope)
    return
  }
  if (!event.altKey && event.shiftKey && (event.ctrlKey || event.metaKey) && key === 'n') {
    if (!selectedProjectId || document.querySelector('dialog[open]')) return
    event.preventDefault()
    event.stopPropagation()
    setReaderNotesOpen(!readerNotesOpen, !readerNotesOpen)
    return
  }
  if (!event.altKey && event.shiftKey && (event.ctrlKey || event.metaKey) && key === 'b') {
    if (document.querySelector('dialog[open]')) return
    event.preventDefault()
    event.stopPropagation()
    void switchToPreviousWorkstream()
    return
  }
  if (!event.altKey && event.shiftKey && (event.ctrlKey || event.metaKey) && key === 'j') {
    if (document.querySelector('dialog[open]')) return
    event.preventDefault()
    event.stopPropagation()
    void jumpToNextWaitingTerminal()
  }
}, true)
settingsToggle.addEventListener('click', () => {
  renderSettingsControls()
  void loadAutoDocumentSettings()
  if (!settingsDialog.open) settingsDialog.showModal()
})
for (const input of appearanceInputs) input.addEventListener('change', () => {
  if (input.checked && (input.value === 'dark' || input.value === 'light' || input.value === 'system')) setAppearance(input.value)
})
sessionOrderOldestInput.addEventListener('change', () => {
  if (sessionOrderOldestInput.checked) setSessionOrder('oldest-first')
})
sessionOrderNewestInput.addEventListener('change', () => {
  if (sessionOrderNewestInput.checked) setSessionOrder('newest-first')
})
contextClaudeToCodexInput.addEventListener('change', () => {
  setContextSharing({ claudeToCodex: contextClaudeToCodexInput.checked })
})
contextCodexToClaudeInput.addEventListener('change', () => {
  setContextSharing({ codexToClaude: contextCodexToClaudeInput.checked })
})
automaticWorkstreamNamingInput.addEventListener('change', () => {
  setAutomaticNamingEnabled(automaticWorkstreamNamingInput.checked)
})
automaticWorkingDocumentInput.addEventListener('change', () => {
  void setAutoDocumentEnabledSetting(automaticWorkingDocumentInput.checked)
})
timelineOrderButton.addEventListener('click', () => {
  setSessionOrder(sessionOrder === 'oldest-first' ? 'newest-first' : 'oldest-first')
})
function shellQuoteCliArg(value: string): string {
  return /^[A-Za-z0-9_./:@~=-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

function formatRemoteStartCommand(spec: { target: string; port?: number; remoteDir?: string; ensureSidecar?: boolean }): string {
  const parts = ['./remote_start.sh', shellQuoteCliArg(spec.target)]
  if (spec.port && spec.port !== 43111) parts.push('--port', String(spec.port))
  if (spec.remoteDir) parts.push('--remote-dir', shellQuoteCliArg(spec.remoteDir))
  if (spec.ensureSidecar === false) parts.push('--no-ensure-sidecar')
  return parts.join(' ')
}

function renderHostsDialog() {
  const info = currentHostSession
  if (!info) {
    hostsToggleLabel.textContent = 'Host: Local'
    hostsToggle.classList.remove('remote-host')
    return
  }
  const shortLabel = info.label.length > 26 ? `${info.label.slice(0, 25)}…` : info.label
  hostsToggleLabel.textContent = info.mode === 'remote' ? `Remote: ${shortLabel}` : 'Host: Local'
  hostsToggle.classList.toggle('remote-host', info.mode === 'remote')
  hostsCurrentSummary.textContent = info.mode === 'remote'
    ? `Attached to ${info.target ?? info.label} (remote port ${info.port}) · auto-reconnecting SSH tunnel`
    : `Local sidecar · port ${info.port}`
  const matchedCurrent = info.mode === 'remote' && info.target
    ? info.profiles.find((entry) => entry.target === info.target && entry.port === info.port)
    : undefined
  if (info.mode === 'remote' && info.target) {
    hostsGuideSummary.textContent = `How to reconnect to ${info.label} from any machine`
    hostsConnectCommand.textContent = formatRemoteStartCommand({
      target: info.target,
      port: info.port,
      remoteDir: matchedCurrent?.remoteDir,
      ensureSidecar: matchedCurrent?.ensureSidecar ?? true,
    })
  } else if (info.localConnectHint) {
    hostsGuideSummary.textContent = 'How to connect to this machine from another computer'
    hostsConnectCommand.textContent = formatRemoteStartCommand({
      target: info.localConnectHint.sshTarget,
      port: info.localConnectHint.port,
      remoteDir: info.localConnectHint.repoPath,
      ensureSidecar: true,
    })
  }
  const currentAlreadySaved = info.mode === 'remote' && info.target ? Boolean(matchedCurrent) : true
  hostsSaveCurrent.classList.toggle('hidden', currentAlreadySaved)
  hostsSaveCurrent.disabled = hostsBusy
  hostsOpenLocal.classList.toggle('hidden', info.mode !== 'remote')
  hostsOpenLocal.disabled = hostsBusy
  hostsSaveButton.disabled = hostsBusy
  if (!info.profiles.length) {
    hostsList.innerHTML = '<p class="meta">No saved remote hosts yet. Add an SSH host below to attach with one click.</p>'
    return
  }
  hostsList.innerHTML = info.profiles.map((profile: RemoteHostProfile) => {
    const isCurrent = info.mode === 'remote' && info.target === profile.target && info.port === profile.port
    const meta = [
      `${profile.target}:${profile.port}`,
      profile.ensureSidecar !== false ? 'auto-start' : 'manual sidecar',
      profile.remoteDir ? compactPath(profile.remoteDir) : null,
    ].filter(Boolean).join(' · ')
    return `<div class="hosts-row">
      <div class="hosts-row-copy">
        <strong>${esc(profile.label)}${isCurrent ? ' (this window)' : ''}</strong>
        <span>${esc(meta)}</span>
      </div>
      <div class="button-row">
        <button type="button" class="secondary-button small-button" data-host-open="${esc(profile.id)}" ${hostsBusy ? 'disabled' : ''}>Open window</button>
        <button type="button" class="secondary-button small-button" data-host-copy="${esc(profile.id)}" title="Copy ./remote_start.sh command for this host">Copy CLI</button>
        <button type="button" class="secondary-button small-button" data-host-remove="${esc(profile.id)}" ${hostsBusy ? 'disabled' : ''}>Remove</button>
      </div>
    </div>`
  }).join('')
}

async function loadHostSessionInfo() {
  try {
    currentHostSession = await window.gogoagent.hosts.list()
  } catch {
    // Keep default label if host IPC is unavailable.
  }
  renderHostsDialog()
}

async function openHostWindowFromUi(id: string, label: string) {
  if (hostsBusy) return
  hostsBusy = true
  hostsStatus.textContent = `Opening window for ${label}…`
  renderHostsDialog()
  try {
    await window.gogoagent.hosts.openWindow(id)
    hostsStatus.textContent = id === 'local'
      ? 'Launched Local in a new window.'
      : `Launched ${label} in a new window (SSH tunnel auto-reconnects).`
    currentHostSession = await window.gogoagent.hosts.list()
  } catch (error) {
    hostsStatus.textContent = `Could not open ${label}: ${(error as Error).message}`
  } finally {
    hostsBusy = false
    renderHostsDialog()
  }
}

debugToggle.addEventListener('click', () => {
  void loadDebugState()
  if (!debugDialog.open) debugDialog.showModal()
})
hostsToggle.addEventListener('click', () => {
  hostsStatus.textContent = ''
  void loadHostSessionInfo()
  if (!hostsDialog.open) hostsDialog.showModal()
})
hostsOpenLocal.addEventListener('click', () => {
  void openHostWindowFromUi('local', 'Local')
})
hostsCopyCommand.addEventListener('click', async () => {
  const command = hostsConnectCommand.textContent?.trim()
  if (!command) return
  try {
    await copyText(command)
    flashButton(hostsCopyCommand, 'Copied')
    hostsStatus.textContent = 'Copied remote connect command.'
  } catch (error) {
    hostsStatus.textContent = `Could not copy command: ${(error as Error).message}`
  }
})
hostsSaveCurrent.addEventListener('click', async () => {
  if (!currentHostSession?.target || hostsBusy) return
  hostsBusy = true
  hostsStatus.textContent = 'Saving host…'
  renderHostsDialog()
  try {
    currentHostSession = await window.gogoagent.hosts.save({
      target: currentHostSession.target,
      port: currentHostSession.port,
      ensureSidecar: true,
    })
    hostsStatus.textContent = `Saved ${currentHostSession.target}.`
  } catch (error) {
    hostsStatus.textContent = `Could not save host: ${(error as Error).message}`
  } finally {
    hostsBusy = false
    renderHostsDialog()
  }
})
hostsForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (hostsBusy) return
  const target = hostsTargetInput.value.trim()
  if (!target) {
    hostsTargetInput.focus()
    return
  }
  const port = Number(hostsPortInput.value || 43111)
  hostsBusy = true
  hostsStatus.textContent = 'Saving host…'
  renderHostsDialog()
  try {
    currentHostSession = await window.gogoagent.hosts.save({
      label: hostsLabelInput.value.trim() || undefined,
      target,
      port,
      remoteDir: hostsDirInput.value.trim() || undefined,
      ensureSidecar: hostsEnsureInput.checked,
    })
    hostsLabelInput.value = ''
    hostsTargetInput.value = ''
    hostsDirInput.value = ''
    hostsPortInput.value = '43111'
    hostsEnsureInput.checked = true
    hostsStatus.textContent = `Saved ${target}. Click “Open window” to attach.`
  } catch (error) {
    hostsStatus.textContent = `Could not save host: ${(error as Error).message}`
  } finally {
    hostsBusy = false
    renderHostsDialog()
  }
})
hostsList.addEventListener('click', async (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  const copyBtn = target.closest<HTMLButtonElement>('button[data-host-copy]')
  if (copyBtn?.dataset.hostCopy) {
    const profile = currentHostSession?.profiles.find((entry) => entry.id === copyBtn.dataset.hostCopy)
    if (profile) {
      const command = formatRemoteStartCommand({
        target: profile.target,
        port: profile.port,
        remoteDir: profile.remoteDir,
        ensureSidecar: profile.ensureSidecar,
      })
      try {
        await copyText(command)
        flashButton(copyBtn, 'Copied')
        hostsStatus.textContent = `Copied CLI command for ${profile.label}.`
      } catch (error) {
        hostsStatus.textContent = `Could not copy command: ${(error as Error).message}`
      }
    }
    return
  }
  if (hostsBusy) return
  const openBtn = target.closest<HTMLButtonElement>('button[data-host-open]')
  if (openBtn?.dataset.hostOpen) {
    const profile = currentHostSession?.profiles.find((entry) => entry.id === openBtn.dataset.hostOpen)
    if (profile) await openHostWindowFromUi(profile.id, profile.label)
    return
  }
  const removeBtn = target.closest<HTMLButtonElement>('button[data-host-remove]')
  if (removeBtn?.dataset.hostRemove) {
    hostsBusy = true
    hostsStatus.textContent = 'Removing host…'
    renderHostsDialog()
    try {
      currentHostSession = await window.gogoagent.hosts.remove(removeBtn.dataset.hostRemove)
      hostsStatus.textContent = 'Removed saved host.'
    } catch (error) {
      hostsStatus.textContent = `Could not remove host: ${(error as Error).message}`
    } finally {
      hostsBusy = false
      renderHostsDialog()
    }
  }
})

let handoffBusy = false
let lastHandoffHostId = ''
let lastHandoffHostLabel = ''
const HANDOFF_TARGETS_KEY = 'gogoagent.handoffTargets.v1'

function loadSavedHandoffTarget(hostId: string, sourceRepoRoot: string): string | undefined {
  try {
    const raw = JSON.parse(localStorage.getItem(HANDOFF_TARGETS_KEY) ?? '{}') as Record<string, string>
    const key = `${hostId}::${sourceRepoRoot}`
    return typeof raw[key] === 'string' && raw[key].trim() ? raw[key].trim() : undefined
  } catch {
    return undefined
  }
}

function saveHandoffTarget(hostId: string, sourceRepoRoot: string, targetRepoRoot: string) {
  try {
    const raw = JSON.parse(localStorage.getItem(HANDOFF_TARGETS_KEY) ?? '{}') as Record<string, string>
    raw[`${hostId}::${sourceRepoRoot}`] = targetRepoRoot
    const entries = Object.entries(raw).slice(-60)
    localStorage.setItem(HANDOFF_TARGETS_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    // Ignore storage quota errors.
  }
}

function renderHandoffHostOptions() {
  const profiles = currentHostSession?.profiles ?? []
  const previous = handoffHostSelect.value
  if (!profiles.length) {
    handoffHostSelect.innerHTML = '<option value="">No saved remote hosts yet — click Manage hosts…</option>'
    handoffHostSelect.disabled = true
    handoffSubmitButton.disabled = true
    return
  }
  handoffHostSelect.disabled = handoffBusy
  handoffSubmitButton.disabled = handoffBusy
  handoffHostSelect.innerHTML = profiles.map((profile) => (
    `<option value="${esc(profile.id)}">${esc(profile.label)} (${esc(profile.target)}:${profile.port})</option>`
  )).join('')
  if (previous && profiles.some((entry) => entry.id === previous)) {
    handoffHostSelect.value = previous
  }
}

function syncSuggestedHandoffTargetDir() {
  if (!currentDetail) return
  const hostId = handoffHostSelect.value
  const remembered = hostId ? loadSavedHandoffTarget(hostId, currentDetail.project.repoRoot) : undefined
  handoffTargetDirInput.value = remembered ?? compactPath(currentDetail.project.repoRoot)
}

async function openHandoffDialog() {
  if (!currentDetail) return
  handoffStatus.textContent = ''
  handoffResult.classList.add('hidden')
  handoffResult.innerHTML = ''
  handoffOpenRemoteButton.classList.add('hidden')
  handoffIncludePatch.checked = false
  lastHandoffHostId = ''
  lastHandoffHostLabel = ''
  const project = currentDetail.project
  handoffWorkstreamSummary.textContent = `${project.name} · ${compactPath(project.repoRoot)}${project.branch ? ` (${project.branch})` : ''} · ${project.sessionCount} recorded sessions`
  await loadHostSessionInfo()
  renderHandoffHostOptions()
  syncSuggestedHandoffTargetDir()
  if (!handoffDialog.open) handoffDialog.showModal()
}

handoffHostSelect.addEventListener('change', () => {
  syncSuggestedHandoffTargetDir()
})

handoffManageHosts.addEventListener('click', () => {
  hostsDialog.addEventListener('close', () => {
    void loadHostSessionInfo().then(() => {
      renderHandoffHostOptions()
      syncSuggestedHandoffTargetDir()
    })
  }, { once: true })
  hostsStatus.textContent = ''
  void loadHostSessionInfo()
  if (!hostsDialog.open) hostsDialog.showModal()
})

handoffOpenRemoteButton.addEventListener('click', () => {
  if (!lastHandoffHostId) return
  handoffDialog.close()
  void openHostWindowFromUi(lastHandoffHostId, lastHandoffHostLabel || 'Remote host')
})

handoffForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (handoffBusy || !currentDetail) return
  const hostId = handoffHostSelect.value.trim()
  const targetRepoRoot = handoffTargetDirInput.value.trim()
  if (!hostId) {
    handoffStatus.textContent = 'Add a saved remote host first (click Manage hosts…).'
    return
  }
  if (!targetRepoRoot) {
    handoffTargetDirInput.focus()
    return
  }
  const profile = currentHostSession?.profiles.find((entry) => entry.id === hostId)
  handoffBusy = true
  handoffSubmitButton.disabled = true
  handoffHostSelect.disabled = true
  handoffOpenRemoteButton.classList.add('hidden')
  handoffResult.classList.add('hidden')
  handoffStatus.textContent = `Exporting & sending "${currentDetail.project.name}" to ${profile?.label ?? 'remote host'}…`
  try {
    flushPendingScratchpadSync(currentDetail.project.id)
    await workspaceUiPatchQueue
    const result = await window.gogoagent.hosts.sendWorkstream({
      workstreamId: currentDetail.project.id,
      hostId,
      targetRepoRoot,
      includeUncommittedPatch: handoffIncludePatch.checked,
    })
    saveHandoffTarget(hostId, currentDetail.project.repoRoot, targetRepoRoot)
    lastHandoffHostId = hostId
    lastHandoffHostLabel = profile?.label ?? profile?.target ?? 'Remote host'
    handoffStatus.textContent = `Copied "${result.name}" to ${lastHandoffHostLabel} (${result.filesWritten} files).`
    handoffResult.innerHTML = [
      `<div><strong>Target repo:</strong> <code>${esc(result.targetRepoRoot)}</code></div>`,
      `<div><strong>Handoff index:</strong> <code>${esc(result.handoffIndexPath)}</code></div>`,
      result.hasUncommittedPatch
        ? `<div><strong>Uncommitted diff:</strong> saved as <code>uncommitted.patch</code> (review &amp; apply with <code>git apply</code>)</div>`
        : '',
      `<div>Open the remote window and start AGY, Claude, or Codex — the resume prompt points directly at <code>HANDOFF.md</code> and the copied transcripts/docs.</div>`,
    ].filter(Boolean).join('')
    handoffResult.classList.remove('hidden')
    handoffOpenRemoteButton.classList.remove('hidden')
  } catch (error) {
    handoffStatus.textContent = `Could not send workstream: ${(error as Error).message}`
  } finally {
    handoffBusy = false
    renderHandoffHostOptions()
  }
})

debugRescanButton.addEventListener('click', () => void rescan())
window.addEventListener('resize', () => scheduleTerminalFit())
window.visualViewport?.addEventListener('resize', () => scheduleTerminalFit())
if ('ResizeObserver' in window) {
  terminalResizeObserver = new ResizeObserver(() => scheduleTerminalFit())
  terminalResizeObserver.observe(terminalCard)
  terminalResizeObserver.observe(terminalHost)
}

function refitActiveTerminalForDisplayChange() {
  const activeView = activeTerminalId ? terminalViews.get(activeTerminalId) : undefined
  if (!activeView) return
  scheduleTerminalFit(activeView)
  window.setTimeout(() => {
    const current = activeTerminalId ? terminalViews.get(activeTerminalId) : undefined
    if (!current || current.element.classList.contains('hidden')) return
    fitTerminalView(current)
    current.terminal.refresh?.(0, Math.max(0, current.terminal.rows - 1))
  }, 180)
}

function watchDevicePixelRatio() {
  if (typeof window.matchMedia !== 'function') return
  const dpr = window.devicePixelRatio || 1
  const query = window.matchMedia(`(resolution: ${dpr}dppx)`)
  const handleChange = () => {
    refitActiveTerminalForDisplayChange()
    watchDevicePixelRatio()
  }
  query.addEventListener('change', handleChange, { once: true })
}
watchDevicePixelRatio()
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refitActiveTerminalForDisplayChange()
})

setupSupervisorHud()
setupTerminalEvents()
updateGlobalLaunchControls()

async function boot() {
  void loadHostSessionInfo()
  try {
    if (await waitForSidecar()) {
      await checkHealth()
      void refreshAgentAvailability()
      void loadAutoDocumentSettings()
      await syncWorkspaceUiStateFromSidecar(true)
      await loadExistingTerminals()
      await loadAllProjects()
      const initial = window.gogoagent.system.initialWorkstream
      if (initial && !selectedProjectId && projects.some(project => project.id === initial)) await selectProject(initial)
      if (!projects.length && !showArchivedWorkstreams) setLauncherOpen(true)
    } else {
      healthPollTracker.markUnreachable()
      renderEmpty(projectsList, 'Sidecar is not reachable yet. Click Reload after it starts.')
    }
  } finally {
    window.setInterval(() => void checkHealth(), 3000)
  }
}

void boot()
window.setInterval(() => {
  pruneRendererCaches()
  if (!document.hidden) void syncWorkspaceUiStateFromSidecar(!workspaceUiSyncedOnce)
}, CACHE_SWEEP_INTERVAL_MS)
window.addEventListener('focus', () => {
  void syncWorkspaceUiStateFromSidecar(!workspaceUiSyncedOnce)
  refitActiveTerminalForDisplayChange()
})
window.addEventListener('beforeunload', () => {
  flushPendingScratchpadSync()
})
