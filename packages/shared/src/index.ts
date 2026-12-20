export type SessionStatus = 'discovered' | 'active' | 'archived' | 'needs_review'

export type ArtifactKind = 'cwd' | 'directory' | 'file' | 'tool_call' | 'command' | 'todo' | 'terminal_log'
export type ArtifactEvidence = 'workspace_root' | 'touched' | 'inspected' | 'mentioned'

export type ClusterKind = 'project' | 'workspace_area' | 'task_theme' | 'time_burst'
export type ExtractionKind = 'summary' | 'decision' | 'rule' | 'todo' | 'lesson'

export interface ProjectRecord {
  id: string
  name: string
  rootPath: string
  sessionCount: number
  lastActivityAt?: string
  decisionCount?: number
  ruleCount?: number
  todoCount?: number
  lessonCount?: number
}

export type AgentHarnessKind = 'claude' | 'codex' | 'agy'

export interface WorkstreamAgentUsageEntry {
  kind: AgentHarnessKind
  sessionCount: number
  crossCheckCount?: number
  messageCount: number
  toolCallCount: number
  runningTerminalCount: number
  lastActiveAt?: string
}

export interface CrossCheckDossierPreview {
  workstreamId: string
  dossierPath: string
  reportPath: string
  recommendedAgents: AgentHarnessKind[]
  primaryBuilder?: AgentHarnessKind
  languages: Array<{ language: string; files: number; bytes: number }>
  manifestCount: number
  bridgeCount: number
  hotspotCount: number
  recentClaimCount: number
  generatedAt: string
}

export interface CrossCheckDecisionOption {
  label: string
  prompt: string
}

export interface CrossCheckDecisionCard {
  id: string
  category: 'fake_done' | 'accretion' | 'compromise'
  severity: 'high' | 'medium'
  title: string
  location?: string
  proof: string
  optionA: CrossCheckDecisionOption
  optionB?: CrossCheckDecisionOption
}

export interface CrossCheckFindingsReport {
  workstreamId: string
  reviewerKind: AgentHarnessKind
  terminalId?: string
  status: 'running' | 'ready' | 'exited_without_cards'
  verdict?: 'issues_found' | 'clean'
  summary: string
  cards: CrossCheckDecisionCard[]
  reportPath?: string
  updatedAt: string
}

export type SupervisorHudPhase =
  | 'waiting_approval'
  | 'verifying'
  | 'editing'
  | 'exploring'
  | 'claimed_done'
  | 'idle'

export interface SupervisorHudStep {
  title: string
  status: 'done' | 'in_progress' | 'pending'
}

export interface SupervisorHudMilestone {
  id: string
  title: string
  status: 'done' | 'in_progress' | 'upcoming'
  summary?: string
  details?: string[]
  recentActivity?: string[]
}

export interface SupervisorHudNarrative {
  goal: string
  steps: SupervisorHudMilestone[]
  source: 'codex' | 'heuristic'
  updating?: boolean
  updatedAt: string
}

export interface SupervisorHudApprovalBrief {
  terminalId: string
  agentKind: AgentHarnessKind
  promptId: string
  headline: string
  why?: string
  impact?: string[]
  previewKind?: 'command' | 'diff' | 'prompt'
  question?: string
  excerpt: string
  diffOrCommandPreview?: string
  riskLevel: 'low' | 'medium' | 'high'
  riskReasons: string[]
  precedingFailure?: string
  choices: Array<{ value: string; label: string; shortLabel?: string }>
  translating?: boolean
}

export interface SupervisorHudTouchedFile {
  path: string
  language: string
  addedLines: number
  removedLines: number
  status: 'verified' | 'edited_after_check' | 'unverified' | 'new_unreferenced'
  diffPreview?: string
  lastTouchedAt?: string
}

export interface SupervisorHudCheckRun {
  command: string
  status: 'passed' | 'failed' | 'running' | 'unknown' | 'declined'
  exitCode?: number
  snippet?: string
  at: string
}

export interface SupervisorHudRegressionAlert {
  id: string
  source: 'tier1_live' | 'tier2_headless'
  kind: 'dirty_done' | 'gate_retreat' | 'swallow_after_crash' | 'orphan_accretion' | 'fake_done' | 'accretion' | 'compromise'
  severity: 'high' | 'medium'
  title: string
  location?: string
  proof: string
  diffPreview?: string
  optionA: CrossCheckDecisionOption
  optionB?: CrossCheckDecisionOption
  detectedAt: string
}

export interface SupervisorHudDeepCheckState {
  status: 'idle' | 'running' | 'clean' | 'issues_found' | 'error'
  reviewerKind?: AgentHarnessKind
  trigger?: 'manual' | 'auto_risky_turn'
  summary?: string
  startedAt?: string
  finishedAt?: string
  reportPath?: string
}

export interface WorkstreamSupervisorHudState {
  workstreamId: string
  workstreamName: string
  repoRoot: string
  branch?: string
  updatedAt: string
  activeBuilder?: AgentHarnessKind
  recommendedVerifier: AgentHarnessKind
  agentUsage: WorkstreamAgentUsageEntry[]
  narrative?: SupervisorHudNarrative
  whereWeAre: {
    phase: SupervisorHudPhase
    phaseLabel: string
    verification?: 'passed' | 'failed' | 'incomplete'
    currentPrompt?: string
    latestAction?: string
    steps: SupervisorHudStep[]
    unverifiedEditFiles: string[]
    lastGreenCheck?: { command: string; at: string }
    unresolvedFailures: Array<{ command: string; snippet: string; at: string }>
  }
  whatsGoingOn: {
    activeApproval: SupervisorHudApprovalBrief | null
    touchedFiles: SupervisorHudTouchedFile[]
    recentChecks: SupervisorHudCheckRun[]
    architecture: {
      languages: Array<{ language: string; files: number }>
      manifests: string[]
      bridgeCount: number
    }
  }
  regressionWatch: {
    alerts: SupervisorHudRegressionAlert[]
    deepCheck: SupervisorHudDeepCheckState
    riskyTurnReadyForAutoCheck: boolean
    riskyTurnFingerprint?: string
  }
}

export interface SessionHistoryGap {
  afterIndex: number
  omittedCount: number
  totalCount: number
  oversized?: boolean
  canLoadFull: boolean
}

export interface SessionRecord {
  id: string
  projectId: string
  agentKind?: 'claude' | 'codex' | 'agy' | 'shell'
  workstreamId?: string
  title: string
  cwd: string
  transcriptPath: string
  metadataOnly?: boolean
  partialHistory?: boolean
  omittedMessageCount?: number
  status: SessionStatus
  startedAt: string
  updatedAt: string
  messageCount: number
  toolCallCount: number
  tokenCount?: number
  lessonCount?: number
  gitBranch?: string
}

export interface ArtifactRecord {
  id: string
  sessionId: string
  kind: ArtifactKind
  label: string
  path?: string
  detail?: string
  evidence?: ArtifactEvidence
  occurrenceCount?: number
  firstSeenAt?: string
  lastSeenAt?: string
  eventTimestamps?: string[]
}

export interface WorkLocationRecord {
  id: string
  path: string
  evidence: ArtifactEvidence
  sessionIds: string[]
  projectIds: string[]
  clusterIds: string[]
  firstActivityAt?: string
  lastActivityAt?: string
  count: number
  readCount?: number
  writeCount?: number
  mentionCount?: number
  activeMs?: number
  importance?: number
}

export interface ClusterRecord {
  id: string
  kind: ClusterKind
  label: string
  sessionIds: string[]
  summary: string
  branch?: string
  relatedClusterIds?: string[]
}

export interface SessionMessageRecord {
  id: string
  sessionId: string
  role: 'user' | 'assistant' | 'system' | 'terminal'
  timestamp: string
  text: string
}

export interface ExtractionCandidate {
  id: string
  sessionId: string
  kind: ExtractionKind
  text: string
  sourceMessageId?: string
}

export interface SessionDetail {
  session: SessionRecord
  artifacts: ArtifactRecord[]
  messages: SessionMessageRecord[]
  relatedClusters: ClusterRecord[]
  candidates: ExtractionCandidate[]
  historyGap?: SessionHistoryGap
}

export interface MessageSearchResult {
  sessionId: string
  messageId: string
  role: 'user' | 'assistant' | 'system' | 'terminal'
  timestamp: string
  snippet: string
  inGap?: boolean
}

export interface MessageSearchResponse {
  query: string
  results: MessageSearchResult[]
}

export type LessonScope = 'project' | 'global' | 'one_off'

export interface RefinedLesson {
  id: string
  sessionId: string
  sourceCandidateId: string
  sourceMessageId?: string
  rule: string
  why: string
  scope: LessonScope
  keep: boolean
  promptVersion: string
  createdAt: string
}

export type RefineJobState = 'pending' | 'running' | 'done' | 'error'

export interface RefineJobStatus {
  jobId: string
  state: RefineJobState
  total: number
  processed: number
  skipped: number
  generated?: number
  errors: { sessionId: string; message: string }[]
  startedAt: string
  finishedAt?: string
}

export interface DirectoryFinding {
  id: string
  sourceWorkstreamId: string
  sourceName: string
  text: string
  evidence: string
  verifiedAt: string
}

export type DirectoryFindingChange = { directory: string } & (
  | { action: 'share'; text: string; evidence: string }
  | { action: 'update'; id: string; verifiedAt: string; text: string; evidence: string }
  | { action: 'retire'; id: string; verifiedAt: string }
)

export interface DirectoryContext {
  directory: string
  host: string
  runningAgents: number
  findings: DirectoryFinding[]
  prompt: string
}

export type TerminalContextStatus = 'waiting' | 'pasted' | 'skipped' | 'sent'

export interface WorkstreamState {
  workstreamId: string
  goal?: string
  currentState?: string
  blocker?: string
  nextAction?: string
  lastVerification?: string
  updatedAt?: string
}

export interface WorkstreamDocumentSections {
  overview: string
  currentStatus: string
  findings: string
  decisions: string
  openQuestions: string
  nextSteps: string
}

export interface WorkstreamDocumentPendingDraft {
  generatedAt: string
  evidenceThrough?: string
  sections: WorkstreamDocumentSections
  sourceSessionIds: string[]
  activeMinutes?: number
  outputBytes?: number
}

export interface WorkstreamDocument {
  workstreamId: string
  revision: number
  updatedAt?: string
  evidenceThrough?: string
  updatedBy?: 'manual' | 'auto'
  hasManualEdits?: boolean
  sections: WorkstreamDocumentSections
  sourceSessionIds: string[]
  pendingAutoDraft?: WorkstreamDocumentPendingDraft
}

export interface AutoDocumentSettings {
  enabled: boolean
  minActiveMinutes: number
  minOutputBytes: number
  idleGapMinutes: number
  runningWorkstreamId?: string | null
  lastRunAt?: string
  lastError?: string
}

export interface WorkspaceUiState {
  version: 1
  updatedAt?: string
  pinnedWorkstreamIds: string[]
  scratchpadByWorkstream: Record<string, string>
  readingFilesByWorkstream: Record<string, string[]>
  statusNotesByWorkstream: Record<string, string>
}

export interface WorkspaceUiStatePatch {
  pinnedWorkstreamIds?: string[]
  scratchpad?: { workstreamId: string; text: string }
  readingFiles?: { workstreamId: string; paths: string[] }
  statusNote?: { workstreamId: string; note: string }
  migrate?: Partial<Pick<WorkspaceUiState, 'pinnedWorkstreamIds' | 'scratchpadByWorkstream' | 'readingFilesByWorkstream' | 'statusNotesByWorkstream'>>
}

export interface RemoteHostProfile {
  id: string
  label: string
  target: string
  port: number
  remoteDir?: string
  ensureSidecar?: boolean
  lastOpenedAt?: string
}

export interface LocalConnectHint {
  sshTarget: string
  repoPath: string
  port: number
}

export interface WorkstreamHandoffFile {
  relativePath: string
  content: string
  kind: 'doc' | 'transcript' | 'patch'
  originalPath?: string
  title?: string
}

export interface WorkstreamHandoffBundle {
  version: 1
  exportedAt: string
  sourceHost: string
  workstream: {
    id: string
    name: string
    sourceRepoRoot: string
    branch?: string
    gitRemote?: string
    gitHead?: string
    firstStartedAt: string
    lastUpdatedAt: string
    sessionCount: number
  }
  state?: Omit<WorkstreamState, 'workstreamId'>
  document?: WorkstreamDocumentSections
  scratchpad?: string
  statusNote?: string
  pinned?: boolean
  readingFiles?: string[]
  investigations?: Array<{ title: string; question: string; createdAt: string }>
  // A revision identifies a complete snapshot, including an explicit empty
  // list after retirement. Older handoffs have neither revisions nor IDs.
  directoryFindingsRevision?: number
  directoryFindings?: Array<{ id?: string; text: string; evidence: string; verifiedAt: string }>
  files: WorkstreamHandoffFile[]
}

export interface ProjectMoveOmittedGit {
  path: string
  files: string[]
  reason?: 'sensitive' | 'linked' | 'alternates'
  alternates?: string[]
  inDataset?: boolean
}

export interface ProjectMoveExternalGit {
  path: string
  relative: string
  alternates: string[]
  missingAlternates?: string[]
  bytes: number
  inDataset?: boolean
}

export interface ProjectMovePreview {
  root: string
  members: { id: string; name: string }[]
  running: number
  code: number
  data: number
  git: number
  files: number
  dataFiles: number
  choices: { path: string; bytes: number; fingerprint: string; tracked?: boolean }[]
  excluded: string[]
  omittedGit: ProjectMoveOmittedGit[]
  externalGit?: ProjectMoveExternalGit[]
  fingerprint: string
  workingFingerprint: string
}

export interface ProjectMoveRequest {
  workstreamId: string
  fingerprint: string
  hostId: string
  target: string
  scope: 'code' | 'all'
  include?: { path: string; fingerprint: string }[]
  acceptOmittedGit?: boolean
  selfContainedGit?: boolean
}

export interface ProjectMoveResult {
  receiptId: string
  moved: { id: string; remoteId: string }[]
  target: string
}

export interface ProjectMoveProgress {
  message: string
  percent?: number
  canStop: boolean
}

export interface WorkstreamHandoffImportResult {
  workstreamId: string
  handoffDir: string
  handoffIndexPath: string
  targetRepoRoot: string
  filesWritten: number
  hasUncommittedPatch: boolean
  name: string
}

export interface HostSessionInfo {
  mode: 'local' | 'remote'
  label: string
  target?: string
  port: number
  profiles: RemoteHostProfile[]
  localConnectHint?: LocalConnectHint
}

interface WorkstreamFileInfo {
  path: string
  size: number
  modifiedAt: string
}

export interface WorkstreamTextFile extends WorkstreamFileInfo {
  kind: 'markdown' | 'html' | 'text'
  content: string
}

export interface WorkstreamImageFile extends WorkstreamFileInfo {
  kind: 'image'
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/bmp' | 'image/avif' | 'image/x-icon'
  base64: string
}

export type WorkstreamReaderFile = WorkstreamTextFile | WorkstreamImageFile

export type WorkstreamReadableFileSource =
  | 'agy_doc'
  | 'git_untracked'
  | 'git_modified'
  | 'agent_written'
  | 'agent_read'
  | 'terminal_mention'
  | 'saved'
  | 'indexed'

export interface WorkstreamReadableFile extends WorkstreamFileInfo {
  displayPath: string
  name: string
  kind: WorkstreamReaderFile['kind']
  source: WorkstreamReadableFileSource
}

export interface WorkstreamFileSearchResult extends WorkstreamReadableFile {
  saved?: boolean
}

export interface WorkstreamFileSearchResponse {
  query: string
  files: WorkstreamFileSearchResult[]
  partial?: boolean
}

export interface OverviewDigestExcerpt {
  value: string
  timestamp: string
  sessionId: string
  sessionTitle: string
}

export interface OverviewSessionDigestSummary {
  sessionId: string
  sessionTitle: string
  sessionUpdatedAt: string
  latestUpdate?: OverviewDigestExcerpt
  latestRequest?: OverviewDigestExcerpt
  latestVerification?: OverviewDigestExcerpt
}

export interface OverviewChangeMessageExcerpt {
  value: string
  when: string
  sessionId: string
}

export interface WorkstreamOverviewChangeDigest {
  check?: OverviewChangeMessageExcerpt
  latestUpdate?: OverviewChangeMessageExcerpt
  hasMessages: boolean
}

export interface WorkstreamOverviewExcerpts {
  workstreamId: string
  summaries: OverviewSessionDigestSummary[]
  changes: WorkstreamOverviewChangeDigest
  changeSessionCount: number
}

export interface WorkstreamChatResponse {
  answer: string
  replacement?: string
  section?: keyof WorkstreamDocumentSections
  sourceSessionIds: string[]
  evidenceThrough?: string
  evidenceSessionsUsed?: number
  evidenceSessionsTotal?: number
}

export interface LinkedInvestigation {
  id: string
  parentWorkstreamId: string
  title: string
  question: string
  createdAt: string
  startedAt?: string
  childWorkstreamId?: string
}

export interface WorkstreamView {
  viewedAt: string
  terminalId?: string
}

export type AttentionKind = 'needs_input' | 'agent_exited' | 'blocked'
export type AttentionPriority = 'urgent' | 'review'

export interface AttentionItem {
  id: string
  workstreamId: string
  terminalId?: string
  kind: AttentionKind
  priority: AttentionPriority
  title: string
  reason: string
  question?: string
  since: string
  agentKind?: 'claude' | 'codex' | 'agy' | 'shell'
}

export interface TerminalDecisionReceipt {
  choiceValue: string
  choiceLabel: string
  promptId: string
  sentAt: string
  outputAt?: string
  terminalStatus: 'running' | 'exited'
}

export interface TerminalDecision {
  waiting: boolean
  prompt: { id: string; excerpt: string; choices: { value: string; label: string }[] } | null
  receipt: TerminalDecisionReceipt | null
}

export interface RepositoryState {
  path: string
  isRepository: boolean
  branch?: string
  head?: string
  changedFileCount: number
  fingerprint?: string
  summary: string
}

// A Project is the user-facing unit of work: N Claude sessions on the same
// repo + branch whose time windows are within the gap threshold. Sessions are
// just Claude Code's accidental restart boundary, not meaningful on their own.
export interface Project {
  id: string
  name: string
  nameSource?: 'fallback' | 'generated' | 'manual'
  repoRoot: string
  repoId: string
  branch?: string
  sessionIds: string[]
  firstStartedAt: string
  lastUpdatedAt: string
  sessionCount: number
  keptLessonCount: number
  touchedPathCount: number
  draft?: boolean
  activeTerminalIds?: string[]
  needsInputTerminalIds?: string[]
  archivedAt?: string
  state?: WorkstreamState
  view?: WorkstreamView
  newSinceLastView?: boolean
  handoffDir?: string
  handoffSourceHost?: string
  handoffImportedAt?: string
  handoffHasPatch?: boolean
  agentUsage?: WorkstreamAgentUsageEntry[]
}

export interface ProjectDetail {
  project: Project
  sessions: SessionRecord[]
  refinedLessons: RefinedLesson[]
  touchedPaths: WorkLocationRecord[]
}

export interface SidecarSnapshot {
  projects: ProjectRecord[]
  sessions: SessionRecord[]
  artifacts: ArtifactRecord[]
  workLocations: WorkLocationRecord[]
  clusters: ClusterRecord[]
  workstreams: Project[]
}

export type DebugStepStatus = 'idle' | 'running' | 'ok' | 'error'

export interface DebugStep {
  name: string
  status: DebugStepStatus
  count?: number
  durationMs?: number
  error?: string
  detail?: string
}

export interface DebugPath {
  name: string
  path: string
  exists: boolean
  entryCount?: number
}

export interface DebugError {
  at: string
  where: string
  message: string
  path?: string
}

export interface ActivityEntry {
  at: string
  label: string
}

export interface DebugState {
  startedAt: string
  paths: DebugPath[]
  lastScan: {
    startedAt?: string
    finishedAt?: string
    durationMs?: number
    ok?: boolean
    error?: string
    inProgress: boolean
  }
  steps: DebugStep[]
  counts: {
    projects: number
    sessions: number
    artifacts: number
    workLocations: number
    clusters: number
    transcriptFiles: number
    terminalLogFiles: number
  }
  errors: DebugError[]
  lastActivity?: ActivityEntry
}

export interface HealthResponse {
  ok: boolean
  service: string
  lastActivity?: ActivityEntry
  workstreamViewRevision?: number
}
