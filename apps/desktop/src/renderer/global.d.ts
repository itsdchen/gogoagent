export {}

type TerminalKind = 'shell' | 'claude' | 'codex' | 'agy'

interface TerminalSessionRecord {
  id: string
  kind: TerminalKind
  title: string
  cwd: string
  workstreamId?: string
  gitBranch?: string
  resumeSessionId?: string
  command: string
  status: 'running' | 'exited'
  userInteracted?: boolean
  needsInput?: boolean
  bracketedPasteMode?: boolean
  contextStatus?: import('@gogoagent/shared').TerminalContextStatus
  altScreenMode?: boolean
  exitCode?: number
  startedAt: string
  lastActivityAt?: string
  endedAt?: string
  logPath?: string
  logBytes: number
  logError?: string
}

interface TerminalLogReplay {
  data: string
  bytes: number
  truncated: boolean
  logPath?: string
}

interface MobileGatewayStatus {
  running: boolean
  pairingCode?: string
  pairingTokenExpiresAt?: string
  pairedDevices?: number
  connections: Array<{ url: string; label: string; pairingUrl: string; qrDataUrl: string }>
  error?: string
}

declare global {
  interface FitAddonInstance {
    activate: (terminal: unknown) => void
    fit: () => void
    proposeDimensions: () => { cols: number; rows: number } | undefined
    dispose: () => void
  }

  interface Unicode11AddonInstance {
    activate: (terminal: unknown) => void
    dispose: () => void
  }

  interface WebglAddonInstance {
    activate: (terminal: unknown) => void
    onContextLoss: (callback: () => void) => { dispose: () => void }
    dispose: () => void
  }

  interface TerminalLinkRange {
    start: { x: number; y: number }
    end: { x: number; y: number }
  }

  interface TerminalLink {
    range: TerminalLinkRange
    text: string
    decorations?: { pointerCursor: boolean; underline: boolean }
    activate: (event: MouseEvent, text: string) => void
    hover?: (event: MouseEvent, text: string) => void
    leave?: (event: MouseEvent, text: string) => void
  }

  interface TerminalLinkProvider {
    provideLinks: (bufferLineNumber: number, callback: (links: TerminalLink[] | undefined) => void) => void
  }

  interface TerminalBufferLine {
    readonly isWrapped: boolean
    readonly length: number
    translateToString: (trimRight?: boolean, startColumn?: number, endColumn?: number) => string
  }

  interface Window {
    Terminal: new (options?: Record<string, unknown>) => {
      open: (element: HTMLElement) => void
      write: (data: string) => void
      paste?: (data: string) => void
      onData: (callback: (data: string) => void) => { dispose: () => void }
      attachCustomKeyEventHandler?: (handler: (event: KeyboardEvent) => boolean) => void
      registerLinkProvider?: (provider: TerminalLinkProvider) => { dispose: () => void }
      buffer?: {
        active: {
          readonly length: number
          readonly baseY: number
          readonly viewportY: number
          getLine: (y: number) => TerminalBufferLine | undefined
        }
      }
      focus: () => void
      resize: (cols: number, rows: number) => void
      refresh?: (start: number, end: number) => void
      scrollToBottom?: () => void
      hasSelection?: () => boolean
      getSelection?: () => string
      clearSelection?: () => void
      clear: () => void
      dispose?: () => void
      cols: number
      rows: number
      unicode?: {
        activeVersion: string
      }
      loadAddon?: (addon: FitAddonInstance | Unicode11AddonInstance | WebglAddonInstance) => void
    }
    FitAddon?: {
      FitAddon: new () => FitAddonInstance
    }
    Unicode11Addon?: {
      Unicode11Addon: new () => Unicode11AddonInstance
    }
    WebglAddon?: {
      WebglAddon: new () => WebglAddonInstance
    }
    gogoagent: {
      system: {
        homeDirectory: string
        remote: boolean
        initialWorkstream?: string
      }
      getHealth: () => Promise<import('@gogoagent/shared').HealthResponse>
      getSnapshot: () => Promise<import('@gogoagent/shared').SidecarSnapshot>
      getAttention: () => Promise<import('@gogoagent/shared').AttentionItem[]>
      searchMessages: (
        query: string,
        options?: { workstreamId?: string; sessionId?: string },
      ) => Promise<import('@gogoagent/shared').MessageSearchResponse>
      projects: {
        list: (options?: { archived?: boolean }) => Promise<import('@gogoagent/shared').Project[]>
        get: (projectId: string) => Promise<import('@gogoagent/shared').ProjectDetail>
        listEditors: () => Promise<import('../electron/localEditors.js').LocalEditorOption[]>
        openInEditor: (projectId: string, editor: import('../electron/localEditors.js').LocalEditor) => Promise<void>
        markViewed: (projectId: string, terminalId?: string) => Promise<{ view: import('@gogoagent/shared').WorkstreamView; revision?: number }>
        suggestTitle: (projectId: string) => Promise<{ name: string; summary: string }>
      }
      sessions: {
        get: (
          sessionId: string,
          options?: { full?: boolean; aroundMessageId?: string; aroundTimestamp?: string },
        ) => Promise<import('@gogoagent/shared').SessionDetail>
      }
      files: {
        completeDirectory: (input: string) => Promise<{ input: string; completions: string[]; error?: string }>
        inspectDirectory: (input: string) => Promise<{ input: string; path: string; exists: boolean; isDirectory: boolean; error?: string }>
        inspectRepository: (repoPath: string) => Promise<import('@gogoagent/shared').RepositoryState>
        selectDirectory: (defaultPath?: string) => Promise<string | null>
      }
      frames: {
        registerSandboxedHtml: (input: { html: string; kind: 'hud' | 'preview-static' | 'preview-scripts' }) => Promise<string>
      }
      debug: {
        getState: () => Promise<import('@gogoagent/shared').DebugState>
        rescan: () => Promise<import('@gogoagent/shared').DebugState>
      }
      mobile: {
        getStatus: () => Promise<MobileGatewayStatus>
        start: () => Promise<MobileGatewayStatus>
        stop: () => Promise<MobileGatewayStatus>
      }
      workspaceUi: {
        get: () => Promise<import('@gogoagent/shared').WorkspaceUiState>
        patch: (patch: import('@gogoagent/shared').WorkspaceUiStatePatch) => Promise<import('@gogoagent/shared').WorkspaceUiState>
      }
      hosts: {
        list: () => Promise<import('@gogoagent/shared').HostSessionInfo>
        save: (input: {
          id?: string
          label?: string
          target: string
          port?: number
          remoteDir?: string
          ensureSidecar?: boolean
        }) => Promise<import('@gogoagent/shared').HostSessionInfo>
        remove: (id: string) => Promise<import('@gogoagent/shared').HostSessionInfo>
        openWindow: (id: string, workstreamId?: string) => Promise<{ ok: true }>
        previewMove: (workstreamId: string) => Promise<import('@gogoagent/shared').ProjectMovePreview>
        moveProject: (input: import('@gogoagent/shared').ProjectMoveRequest) => Promise<import('@gogoagent/shared').ProjectMoveResult>
        confirmMoveShortcuts: (receiptId: string, saved: boolean) => void
        stopMove: () => Promise<void>
        onMoveProgress: (callback: (progress: import('@gogoagent/shared').ProjectMoveProgress) => void) => () => void
        sendWorkstream: (input: {
          workstreamId: string
          hostId: string
          targetRepoRoot: string
          includeUncommittedPatch?: boolean
        }) => Promise<import('@gogoagent/shared').WorkstreamHandoffImportResult>
      }
      workstreams: {
        rename: (id: string, name: string) => Promise<{ project: import('@gogoagent/shared').Project }>
        archive: (id: string) => Promise<{ project: import('@gogoagent/shared').Project }>
        restore: (id: string) => Promise<{ project: import('@gogoagent/shared').Project }>
        directoryContext: (directory: string) => Promise<import('@gogoagent/shared').DirectoryContext>
        changeDirectoryFinding: (id: string, input: import('@gogoagent/shared').DirectoryFindingChange) =>
          Promise<{ findings: import('@gogoagent/shared').DirectoryFinding[] }>
        updateState: (
          id: string,
          state: Partial<Omit<import('@gogoagent/shared').WorkstreamState, 'workstreamId' | 'updatedAt'>>,
        ) => Promise<{ project: import('@gogoagent/shared').Project }>
        getDocument: (id: string) => Promise<import('@gogoagent/shared').WorkstreamDocument>
        listReadableFiles: (id: string) => Promise<{ files: import('@gogoagent/shared').WorkstreamReadableFile[]; partial?: boolean } | import('@gogoagent/shared').WorkstreamReadableFile[]>
        searchFiles?: (id: string, query: string, limit?: number) => Promise<import('@gogoagent/shared').WorkstreamFileSearchResponse>
        getOverviewExcerpts: (id: string, since?: string) => Promise<import('@gogoagent/shared').WorkstreamOverviewExcerpts>
        readFile: (id: string, filePath: string, terminalId?: string) => Promise<
          | import('@gogoagent/shared').WorkstreamReaderFile
          | (Omit<import('@gogoagent/shared').WorkstreamImageFile, 'base64'> & { bytes: Uint8Array })
        >
        draftDocument: (id: string) => Promise<import('@gogoagent/shared').WorkstreamDocument>
        saveDocument: (id: string, document: import('@gogoagent/shared').WorkstreamDocument) => Promise<import('@gogoagent/shared').WorkstreamDocument>
        dismissPendingDocumentDraft: (id: string) => Promise<import('@gogoagent/shared').WorkstreamDocument>
        getAutoDocumentSettings: () => Promise<import('@gogoagent/shared').AutoDocumentSettings>
        setAutoDocumentEnabled: (enabled: boolean) => Promise<import('@gogoagent/shared').AutoDocumentSettings>
        askOverview: (id: string, input: {
          question: string
          mode: 'answer' | 'rewrite'
          section?: keyof import('@gogoagent/shared').WorkstreamDocumentSections
          history: Array<{ role: 'user' | 'assistant'; text: string }>
        }) => Promise<import('@gogoagent/shared').WorkstreamChatResponse>
        listInvestigations: (id: string) => Promise<{ items: import('@gogoagent/shared').LinkedInvestigation[]; parent?: import('@gogoagent/shared').LinkedInvestigation; parentName?: string }>
        addInvestigation: (id: string, input: { title: string; question: string }) => Promise<{ item: import('@gogoagent/shared').LinkedInvestigation }>
        removeInvestigation: (id: string, itemId: string) => Promise<{ removed: true }>
        startInvestigation: (id: string, itemId: string, kind: 'claude' | 'codex' | 'agy') => Promise<{ item: import('@gogoagent/shared').LinkedInvestigation; terminal: Awaited<ReturnType<Window['gogoagent']['terminals']['create']>> }>
        prepareCrossCheckDossier: (id: string, kind?: import('@gogoagent/shared').AgentHarnessKind) => Promise<{ preview: import('@gogoagent/shared').CrossCheckDossierPreview; prompt: string }>
        startCrossCheck: (id: string, kind: import('@gogoagent/shared').AgentHarnessKind, options?: { cols?: number; rows?: number }) => Promise<{ preview: import('@gogoagent/shared').CrossCheckDossierPreview; terminal: Awaited<ReturnType<Window['gogoagent']['terminals']['create']>>; prompt: string }>
        getCrossCheckFindings: (id: string) => Promise<{ findings: import('@gogoagent/shared').CrossCheckFindingsReport | null }>
        getHud: (id: string) => Promise<import('@gogoagent/shared').WorkstreamSupervisorHudState>
        runHudDeepCheck: (id: string, input?: { kind?: import('@gogoagent/shared').AgentHarnessKind; trigger?: 'manual' | 'auto_risky_turn'; fingerprint?: string }) => Promise<{ deepCheck: import('@gogoagent/shared').SupervisorHudDeepCheckState }>
        label: (input: { projectIds?: string[]; force?: boolean }) => Promise<import('@gogoagent/shared').RefineJobStatus>
        getLabelStatus: (jobId: string) => Promise<import('@gogoagent/shared').RefineJobStatus>
      }
      lessons: {
        refine: (input: { projectId?: string; sessionIds?: string[]; force?: boolean; dryRun?: boolean }) => Promise<import('@gogoagent/shared').RefineJobStatus>
        getRefineStatus: (jobId: string) => Promise<import('@gogoagent/shared').RefineJobStatus>
      }
      terminals: {
        availableAgents: () => Promise<import('@gogoagent/shared').AgentHarnessKind[] | null>
        create: (input: {
          kind?: TerminalKind
          cwd?: string
          title?: string
          workstreamId?: string
          gitBranch?: string
          resumeSessionId?: string
          task?: string
          branchFrom?: string
          handoff?: string
          directoryContextReviewed?: boolean
          reviewedContext?: string
          cols?: number
          rows?: number
        }) => Promise<TerminalSessionRecord>
        list: () => Promise<TerminalSessionRecord[]>
        readLog: (id: string, maxBytes?: number) => Promise<TerminalLogReplay>
        getDecision: (id: string) => Promise<import('@gogoagent/shared').TerminalDecision>
        respondDecision: (id: string, input: { text: string; choice?: boolean; decisionId?: string; submit?: boolean }) => Promise<{ ok: boolean; submitted: boolean; receipt: import('@gogoagent/shared').TerminalDecisionReceipt | null }>
        pasteContext: (id: string, directory: string, text: string) => Promise<void>
        write: (id: string, data: string) => Promise<void>
        resize: (id: string, cols: number, rows: number, options?: { forceRedraw?: boolean }) => Promise<void>
        kill: (id: string) => Promise<void>
        close: (id: string) => Promise<void>
        onCreated: (callback: (record: TerminalSessionRecord) => void) => () => void
        onData: (callback: (payload: { id: string; data: string; logBytes?: number; lastActivityAt?: string; needsInput?: boolean; needsInputChanged?: boolean; contextStatus?: import('@gogoagent/shared').TerminalContextStatus }) => void) => () => void
        onExit: (callback: (payload: { id: string; record: TerminalSessionRecord }) => void) => () => void
        onClosed: (callback: (payload: { id: string }) => void) => () => void
      }
    }
  }
}
