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

export interface SessionRecord {
  id: string
  projectId: string
  agentKind?: 'claude' | 'codex' | 'agy' | 'shell'
  workstreamId?: string
  title: string
  cwd: string
  transcriptPath: string
  metadataOnly?: boolean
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
}

export interface MessageSearchResult {
  sessionId: string
  messageId: string
  role: 'user' | 'assistant' | 'system' | 'terminal'
  timestamp: string
  snippet: string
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
  files: WorkstreamHandoffFile[]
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

export interface WorkstreamTextFile {
  path: string
  content: string
  kind: 'markdown' | 'html' | 'text'
  size: number
  modifiedAt: string
}

export type WorkstreamReadableFileSource =
  | 'agy_doc'
  | 'git_untracked'
  | 'git_modified'
  | 'agent_written'
  | 'agent_read'
  | 'terminal_mention'

export interface WorkstreamReadableFile {
  path: string
  displayPath: string
  name: string
  kind: 'markdown' | 'html' | 'text'
  source: WorkstreamReadableFileSource
  size: number
  modifiedAt: string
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
