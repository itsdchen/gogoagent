import type { DirectoryFinding, DirectoryFindingChange, Project } from '@gogoagent/shared'

// The desktop can reconnect to an older sidecar that owns live terminals.
// Only an absent endpoint is an unsupported feature. Surface other failures.
export async function readDirectoryContext(directory: string) {
  try {
    return await window.gogoagent.workstreams.directoryContext(directory)
  } catch (error) {
    if (/(?:^|->\s*|Error:\s*)404\b/.test((error as Error).message)) return null
    throw error
  }
}

export function setupDirectoryFindings(ui: {
  project: () => Project | undefined
  openSource: (id: string) => void
  refreshPreview: () => void
}) {
  const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
  const api = window.gogoagent.workstreams
  const panel = get<HTMLDetailsElement>('directory-findings')
  const count = panel.querySelector('summary span')!
  const list = get('findings-list')
  const location = get('findings-location')
  const share = get<HTMLButtonElement>('share-finding')
  const dialog = get<HTMLDialogElement>('finding-dialog')
  const text = get<HTMLTextAreaElement>('finding-text')
  const evidence = get<HTMLInputElement>('finding-evidence')
  const submit = get<HTMLButtonElement>('finding-submit')
  const status = get('finding-status')
  let request = 0
  let activeId: string | undefined
  let saving = false

  function render(findings: DirectoryFinding[], readOnly: boolean) {
    count.textContent = findings.length ? `(${findings.length})` : ''
    list.replaceChildren()
    if (!findings.length) list.textContent = 'No findings shared yet. New and resumed agents can use what you share here.'
    for (const finding of findings) {
      const row = document.createElement('article')
      const body = document.createElement('p')
      body.textContent = finding.text
      const meta = document.createElement('p')
      meta.className = 'meta'
      meta.textContent = [finding.evidence, 'Verified ' + finding.verifiedAt.slice(0, 10)].filter(Boolean).join(' · ')
      row.append(body, meta)
      function action(label: string, click: () => void) {
        const button = document.createElement('button')
        button.className = 'link-button'
        button.textContent = label
        button.onclick = click
        row.append(button)
      }
      action('From ' + finding.sourceName, () => ui.openSource(finding.sourceWorkstreamId))
      if (!readOnly) {
        action('Edit', () => review(finding.text, finding))
        action('Retire', () => review(finding.text, finding, true))
      }
      list.append(row)
    }
  }

  async function load(project?: Project) {
    const version = ++request
    if (project?.id !== activeId) {
      activeId = project?.id
      panel.open = false
      count.textContent = ''
      location.textContent = ''
      list.replaceChildren()
      if (dialog.open) dialog.close()
    }
    share.disabled = !project || !!project.archivedAt
    if (!project) return
    try {
      const context = await readDirectoryContext(project.repoRoot)
      if (version !== request) return
      if (!context) {
        share.disabled = true
        count.textContent = ''
        list.replaceChildren()
        location.textContent = 'Update the connected sidecar to use shared findings.'
        return
      }
      location.textContent = context.host + ' · ' + context.directory
      render(context.findings, !!project.archivedAt)
    } catch (error) {
      if (version === request) location.textContent = 'Could not load findings. ' + (error as Error).message
    }
  }

  function review(draft = '', finding?: DirectoryFinding, retire = false) {
    const project = ui.project()
    if (!project || project.archivedAt || dialog.open || saving) return
    if (share.disabled) {
      panel.open = true
      panel.scrollIntoView({ block: 'center' })
      return
    }
    get('finding-title').textContent = retire ? 'Retire finding?' : finding ? 'Correct finding' : 'Review finding'
    get('finding-scope').textContent = (retire
      ? 'Future launches will omit this finding. '
      : 'New and resumed agents here can read the finding and evidence. ')
      + (finding?.sourceName ?? project.name) + ' · ' + project.repoRoot
    text.value = draft.trim()
    text.readOnly = evidence.readOnly = retire
    evidence.value = finding?.evidence ?? ''
    // Programmatically populated suggestions can exceed maxlength. Require a deliberate edit.
    let staleConflict = false
    const validate = () => {
      if (retire) {
        status.textContent = ''
        submit.disabled = staleConflict
        return
      }
      const longText = text.value.length > text.maxLength
      const longEvidence = evidence.value.length > evidence.maxLength
      status.textContent = longText
        ? 'Shorten this finding to 600 characters before sharing.'
        : longEvidence
          ? 'Shorten supporting evidence to 240 characters before sharing.'
          : ''
      submit.disabled = staleConflict || longText || longEvidence || !text.value.trim()
    }
    text.oninput = validate
    evidence.oninput = validate
    validate()
    submit.textContent = retire ? 'Retire' : finding ? 'Save correction' : 'Share with this directory'
    dialog.querySelector('form')!.onsubmit = async event => {
      event.preventDefault()
      if (submit.disabled || ui.project()?.id !== project.id) return
      const fields = { directory: project.repoRoot, text: text.value, evidence: evidence.value }
      const change: DirectoryFindingChange = finding
        ? { ...fields, action: retire ? 'retire' : 'update', id: finding.id, verifiedAt: finding.verifiedAt }
        : { ...fields, action: 'share' }
      saving = submit.disabled = true
      text.disabled = evidence.disabled = true
      try {
        await api.changeDirectoryFinding(project.id, change)
        if (ui.project()?.id !== project.id) return
        dialog.close()
        panel.open = true
        await load(project)
        ui.refreshPreview()
      } catch (error) {
        const message = (error as Error).message
        const isConflict = /(?:^|->\s*|Error:\s*)409\b|changed\./i.test(message)
        if (isConflict) staleConflict = true
        status.textContent = isConflict
          ? message + ' Close and reopen to review the latest version.'
          : message
        submit.disabled = staleConflict
        void load(project)
      } finally {
        saving = false
        text.disabled = evidence.disabled = false
      }
    }
    dialog.showModal()
    if (!retire) text.focus()
  }

  panel.ontoggle = () => { if (panel.open && !saving) void load(ui.project()) }
  share.onclick = () => review()
  get('finding-cancel').onclick = () => dialog.close()
  return { load, review }
}
