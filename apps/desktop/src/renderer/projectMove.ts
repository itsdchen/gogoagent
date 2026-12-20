import type { Project, ProjectMovePreview } from '@gogoagent/shared'

type DesktopLink = { hostId: string; label: string; remoteId: string; root: string }
const linksKey = 'gogoagent.desktopProjects.v1'

function readLinks(): Map<string, DesktopLink> {
  if (window.gogoagent.system.remote) return new Map()
  try {
    const entries = JSON.parse(localStorage.getItem(linksKey) ?? '[]') as [string, DesktopLink][]
    return new Map(entries.filter(([id, value]) => typeof id === 'string' && value?.hostId && value.remoteId && value.label))
  } catch {
    return new Map()
  }
}

export function setupProjectMoves(ui: {
  find: (id: string) => Project | undefined
  openLocal: (id: string) => void
  launch: (project: Project, branch: boolean) => void
  related: (project: Project) => void
  canArchive: (project: Project) => boolean
  archive: (project: Project) => void
  refresh: (ids: string[]) => void
  save: (ids: string[]) => Promise<void>
  notice: (message: string) => void
  bytes: (value: number) => string
  compact: (value: string) => string
}) {
  const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
  const dialog = get<HTMLDialogElement>('move-dialog')
  const menu = get('project-menu')
  const action = get('move-action')
  const host = get<HTMLSelectElement>('move-host')
  const target = get<HTMLInputElement>('move-target')
  const form = get<HTMLFormElement>('move-form')
  const submit = get<HTMLButtonElement>('move-submit')
  const status = get('move-status')
  const progress = get<HTMLProgressElement>('move-progress')
  const task = get('move-task')
  const stop = get<HTMLButtonElement>('move-stop')
  const scan = get<HTMLButtonElement>('move-rescan')
  const close = get('move-close')
  const open = get('move-open')
  const omitGit = get<HTMLInputElement>('move-omit-git')
  const selfContainedGit = get<HTMLInputElement>('move-self-contained-git')
  const omitExternalGit = get<HTMLInputElement>('move-omit-external-git')
  let links = readLinks()
  window.addEventListener('storage', event => {
    if (event.key !== linksKey) return
    links = readLinks()
    ui.refresh([])
  })
  const api = window.gogoagent.hosts
  let menuId = ''
  let id = ''
  let preview: ProjectMovePreview | undefined
  const included = new Set<string>()
  let busy = false
  let scanning = false

  function persist(next: Map<string, DesktopLink>) {
    try {
      localStorage.setItem(linksKey, JSON.stringify([...next]))
      links = next
      return true
    } catch {
      return false
    }
  }

  async function openLink(link: DesktopLink) {
    try {
      ui.notice('Opening ' + link.label + ' in a remote window…')
      await api.openWindow(link.hostId, link.remoteId)
    } catch (error) {
      ui.notice('Could not open ' + link.label + '. Check Host settings or right-click to open the local copy. ' + (error as Error).message)
    }
  }

  function route(projectId: string) {
    const link = links.get(projectId)
    if (!link) return false
    void openLink(link)
    return true
  }

  function showMenu(card: HTMLElement, x: number, y: number) {
    const project = ui.find(card.dataset.projectId ?? '')
    if (!project || project.archivedAt) return
    menuId = project.id
    const link = links.get(menuId)
    action.textContent = link ? 'Open on ' + link.label : busy || scanning ? 'View project transfer' : 'Move to desktop…'
    action.classList.toggle('hidden', window.gogoagent.system.remote)
    get('project-editors').classList.toggle('hidden', !!link)
    const archive = get('project-archive')
    archive.classList.toggle('hidden', !!link || !ui.canArchive(project))
    archive.onclick = () => {
      menu.hidePopover()
      ui.archive(project)
    }
    for (const id of ['project-new-here', 'project-branch', 'project-related']) {
      const button = get(id)
      button.classList.toggle('hidden', !!link)
      button.onclick = () => {
        menu.hidePopover()
        if (id === 'project-related') ui.related(project)
        else ui.launch(project, id === 'project-branch')
      }
    }
    get('move-local').classList.toggle('hidden', !link)
    get('move-unlink').classList.toggle('hidden', !link)
    menu.showPopover()
    menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 6)) + 'px'
    menu.style.top = Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 6)) + 'px'
    const firstAction = link ? action : get('project-new-here')
    firstAction.focus()
  }

  const list = get('projects-list')
  list.addEventListener('contextmenu', event => {
    const card = (event.target as Element).closest<HTMLElement>('.project-card:not(.archived)')
    if (!card) return
    event.preventDefault()
    showMenu(card, event.clientX, event.clientY)
  })
  list.addEventListener('keydown', event => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
    const card = (event.target as Element).closest<HTMLElement>('.project-card:not(.archived)')
    if (!card) return
    event.preventDefault()
    const rect = card.getBoundingClientRect()
    showMenu(card, rect.left + 20, rect.top + 25)
  })
  get('move-local').onclick = () => { menu.hidePopover(); ui.openLocal(menuId) }
  get('move-unlink').onclick = () => {
    menu.hidePopover()
    const link = links.get(menuId)
    if (!link) return
    const next = new Map(links)
    for (const [key, other] of links) {
      if (other.root === link.root && other.hostId === link.hostId) next.delete(key)
    }
    if (!persist(next)) return ui.notice('Could not save the local shortcut. The desktop shortcut is still active.')
    ui.refresh([])
    ui.notice('Using the local folder again. Changes on the desktop have not been copied back.')
  }

  function message(text: string, error = false) {
    status.classList.toggle('error', error)
    status.textContent = text
  }

  function nonAlternateOmittedGit(plan: ProjectMovePreview | undefined) {
    return (plan?.omittedGit ?? []).filter(repo => repo.reason !== 'alternates')
  }

  function hasMissingExternalAlternates(plan: ProjectMovePreview | undefined) {
    return (plan?.externalGit ?? []).some(repo => (repo.missingAlternates?.length ?? 0) > 0)
  }

  function wantsSelfContainedGit(plan: ProjectMovePreview | undefined) {
    return Boolean(plan?.externalGit?.length) && !hasMissingExternalAlternates(plan) && selfContainedGit.checked
  }

  function updateSubmit() {
    const needsOmitConfirm = nonAlternateOmittedGit(preview).length > 0
      || (Boolean(preview?.externalGit?.length) && !wantsSelfContainedGit(preview) && !omitExternalGit.checked)
    submit.disabled = busy || scanning || !preview || preview.running > 0 || !host.value || !target.value.trim() ||
      (needsOmitConfirm && !omitGit.checked)
  }

  async function loadHosts() {
    const previous = host.value
    try {
      const { profiles } = await api.list()
      host.replaceChildren(...profiles.map(p => {
        const option = new Option(p.label === p.target ? p.target : p.label + ' · ' + p.target, p.id)
        option.dataset.label = p.label
        return option
      }))
      if (profiles.some(p => p.id === previous)) host.value = previous
      else if (profiles.length > 1) {
        host.prepend(new Option('Choose a desktop…', ''))
        host.value = ''
      }
      if (!profiles.length) host.add(new Option('Add a desktop in Manage hosts', ''))
      host.disabled = profiles.length === 0
    } catch (error) {
      host.replaceChildren()
      message((error as Error).message, true)
    }
    updateSubmit()
  }

  function renderPreview(plan: ProjectMovePreview, previous?: ProjectMovePreview) {
    const { code, data, files, members, git, choices, excluded, dataFiles } = plan
    get('move-summary').textContent = (members.length === 1 ? '1 workstream' : members.length + ' workstreams will move together') +
      ' · ' + files.toLocaleString() + ' files · ' + ui.bytes(code + data) + ' total' +
      (dataFiles ? ' · ' + ui.bytes(data) + ' in likely datasets and large files' : '')
    omitGit.checked = false
    const sensitiveOrLinkedOmitted = nonAlternateOmittedGit(plan)
    get('move-git-warning').hidden = !sensitiveOrLinkedOmitted.length
    if (sensitiveOrLinkedOmitted.length) {
      const paths = sensitiveOrLinkedOmitted.flatMap(repo => repo.files.length ? repo.files : [repo.path])
      const names = paths.slice(0, 3).join(', ') + (paths.length > 3 ? ' and ' + (paths.length - 3) + ' more' : '')
      get('move-git-sensitive').textContent = 'Git stores potentially sensitive files or linked metadata including ' + names +
        '. The affected Git folders will stay on this machine. Unstaging alone can leave copies in Git.'
    }
    const extRepos = plan.externalGit ?? []
    const missingAlt = hasMissingExternalAlternates(plan)
    get('move-external-git-warning').hidden = !extRepos.length
    if (extRepos.length) {
      const extBytes = extRepos.reduce((sum, repo) => sum + repo.bytes, 0)
      const extNames = extRepos.map(repo => repo.path).slice(0, 3).join(', ')
      get('move-external-git-message').textContent = missingAlt
        ? 'Shared Git metadata (' + extNames + ') references an external object store that is currently missing on this machine. Its Git history will be omitted.'
        : 'Shared Git metadata (' + extNames + ') depends on an external object store on this machine. Choose a self-contained copy so Git history stays readable when this laptop is offline, or omit Git history.'
      selfContainedGit.disabled = missingAlt
      selfContainedGit.checked = !missingAlt
      omitExternalGit.checked = missingAlt
      get('move-self-contained-git-label').textContent = 'Copy shared Git objects into a self-contained desktop repository' +
        (extBytes > 0 ? ' (+' + ui.bytes(extBytes) + ')' : '')
    }
    get('move-all-size').textContent = ui.bytes(code + data)
    get('move-options').hidden = !dataFiles
    const rows = get('move-examples')
    const details = get('move-details')
    const summary = details.querySelector('summary')!
    const prior = new Map(previous?.choices.map(item => [item.path, included.has(item.path)]))
    included.clear()
    const tracked = choices.filter(choice => choice.tracked)
    let extraBytes = 0
    for (const choice of choices) {
      if (prior.get(choice.path) ?? choice.tracked) {
        included.add(choice.path)
        extraBytes += choice.bytes
      }
    }
    let limit = 40
    function updateSize() {
      get('move-code-size').textContent = ui.bytes(code + extraBytes)
      summary.textContent = dataFiles ? 'Review files and exclusions' : 'What travels with the project?'
      if (included.size && !all.checked) summary.textContent += ' · ' + included.size + ' selected'
    }
    const all = form.querySelector<HTMLInputElement>('input[value="all"]')!
    function renderRows() {
      updateSize()
      rows.replaceChildren()
      if (choices.length) {
        const hint = document.createElement('p')
        hint.textContent = all.checked ? 'All of these are included.' : tracked.length
          ? 'Git-tracked files start checked. Unchecking one will show it as deleted on the desktop.'
          : 'Check any datasets or large files you want to bring along.'
        rows.append(hint)
      }
      for (const choice of choices.slice(0, limit)) {
        const row = document.createElement('div')
        const label = document.createElement('label')
        label.className = 'settings-checkbox'
        const box = document.createElement('input')
        box.type = 'checkbox'
        box.disabled = all.checked
        box.checked = all.checked || included.has(choice.path)
        box.onchange = () => {
          if (box.checked) included.add(choice.path)
          else included.delete(choice.path)
          extraBytes += box.checked ? choice.bytes : -choice.bytes
          updateSize()
        }
        const name = document.createElement('span')
        name.textContent = choice.path + (choice.tracked ? ' · Tracked' : '')
        label.append(box, name)
        const size = document.createElement('strong')
        size.textContent = ui.bytes(choice.bytes)
        row.append(label, size)
        rows.append(row)
      }
      if (choices.length > limit) {
        const more = document.createElement('button')
        more.type = 'button'
        more.className = 'link-button'
        more.textContent = 'Show more (' + (choices.length - limit).toLocaleString() + ' remaining)'
        more.onclick = () => { limit += 40; renderRows() }
        rows.append(more)
      }
      if (excluded.length) {
        const fixed = document.createElement('details')
        const title = document.createElement('summary')
        title.textContent = 'Always excluded (' + excluded.length.toLocaleString() + ')'
        const list = document.createElement('p')
        list.style.whiteSpace = 'pre-wrap'
        list.textContent = excluded.join('\n')
        fixed.append(title, list)
        rows.append(fixed)
      }
    }
    get('move-options').onchange = renderRows
    renderRows()
    get('move-breakdown').textContent = [
      members.length > 1 ? members.map(m => m.name).join(', ') + '.' : '',
      git ? 'Git accounts for ' + ui.bytes(git) + '.' : '',
      ...plan.omittedGit.map(repo =>
        repo.reason === 'alternates'
          ? 'Shared Git metadata ' + repo.path + ' relies on an external object store.'
          : repo.reason === 'linked'
            ? 'Leaving linked Git metadata ' + repo.path + ' on this machine.'
            : 'Leaving ' + repo.path + ' here because Git tracks ' + repo.files.join(', ') + '.',
      ),
      dataFiles ? 'Unchecked items stay out of the desktop working tree.' : '',
      'Environment templates such as .env.example travel with the project.',
    ].filter(Boolean).join(' ')
    get('move-preview').hidden = false
    message(plan.running ? 'Finish or close running terminals in this folder, then scan again. Nothing has been moved.' : '', !!plan.running)
  }

  async function scanProject() {
    if (busy || scanning) return
    const previous = preview
    preview = undefined
    scanning = true
    get('move-preview').hidden = true
    scan.disabled = true
    progress.hidden = false
    progress.removeAttribute('value')
    message('Checking folder size and running terminals…')
    updateSubmit()
    try {
      preview = await api.previewMove(id)
      renderPreview(preview, previous?.root === preview.root ? previous : undefined)
    } catch (error) {
      message((error as Error).message, true)
    } finally {
      scan.disabled = false
      progress.hidden = true
      scanning = false
      updateSubmit()
    }
  }

  action.onclick = () => {
    menu.hidePopover()
    if (route(menuId)) return
    if (busy || scanning) { dialog.showModal(); return }
    const project = ui.find(menuId)
    if (!project) return
    id = project.id
    preview = undefined
    form.reset()
    form.classList.remove('hidden')
    get<HTMLDetailsElement>('move-details').open = false
    get('move-title').textContent = 'Move to desktop'
    get('move-source').textContent = project.name + ' · ' + ui.compact(project.repoRoot)
    const path = ui.compact(project.repoRoot).replace(/[\\/]+$/, '')
    const baseName = path.split(/[\\/]/).filter(Boolean).pop() || 'project'
    target.value = path.startsWith('~/') ? path : '~/code/' + baseName
    close.textContent = 'Cancel'
    task.classList.add('hidden')
    open.classList.add('hidden')
    submit.classList.remove('hidden')
    scan.classList.remove('hidden')
    host.replaceChildren()
    dialog.showModal()
    void loadHosts()
    void scanProject()
  }
  get('move-manage').onclick = () => {
    get('hosts-dialog').addEventListener('close', () => void loadHosts(), { once: true })
    get('hosts-toggle').click()
  }
  omitGit.onchange = updateSubmit
  selfContainedGit.onchange = updateSubmit
  omitExternalGit.onchange = updateSubmit
  host.onchange = updateSubmit
  target.oninput = updateSubmit
  scan.onclick = () => void scanProject()
  close.onclick = () => dialog.close()
  task.onclick = () => dialog.showModal()
  dialog.addEventListener('close', () => {
    if (!busy) task.classList.add('hidden')
  })
  open.onclick = () => { dialog.close(); route(id) }
  form.onsubmit = async event => {
    event.preventDefault()
    if (submit.disabled || !preview) return
    const plan = preview
    const label = host.selectedOptions[0]?.dataset.label ?? host.value
    const hostId = host.value
    const scope = new FormData(form).get('scope') === 'all' ? 'all' : 'code'
    const selected = scope === 'code' ? plan.choices.filter(choice => included.has(choice.path)) : []
    const include = selected.map(({ path, fingerprint }) => ({ path, fingerprint }))
    const fingerprint = scope === 'code' ? plan.workingFingerprint : plan.fingerprint
    const bytes = plan.code + (scope === 'all' ? plan.data : selected.reduce((sum, item) => sum + item.bytes, 0))
    busy = true
    form.classList.add('hidden')
    submit.classList.add('hidden')
    scan.classList.add('hidden')
    stop.classList.remove('hidden')
    stop.disabled = true
    let stopping = false
    stop.onclick = () => {
      stopping = true
      stop.disabled = true
      message('Stopping transfer…')
      void api.stopMove()
    }
    close.textContent = 'Hide'
    task.classList.remove('hidden')
    task.textContent = 'Moving to ' + label
    progress.hidden = false
    progress.removeAttribute('value')
    message('Checking the project again…')
    const unsubscribe = api.onMoveProgress(update => {
      if (stopping) return
      if (update.percent === undefined) progress.removeAttribute('value')
      else progress.value = update.percent
      message(update.message + (update.percent === undefined ? '…' : ' · ' + update.percent + '%'))
      stop.disabled = !update.canStop
    })
    try {
      await ui.save(plan.members.map(m => m.id))
      const useSelfContained = wantsSelfContainedGit(plan)
      const acceptOmitted = omitGit.checked || (Boolean(plan.externalGit?.length) && omitExternalGit.checked && nonAlternateOmittedGit(plan).length === 0)
      const result = await api.moveProject({
        workstreamId: id,
        fingerprint,
        hostId,
        target: target.value,
        scope,
        include,
        acceptOmittedGit: acceptOmitted,
        selfContainedGit: useSelfContained,
      })
      const next = new Map(links)
      for (const entry of result.moved) next.set(entry.id, { hostId, label, remoteId: entry.remoteId, root: plan.root })
      const saved = persist(next)
      api.confirmMoveShortcuts(result.receiptId, saved)
      if (!saved) throw Error('The desktop copy is ready, but the shortcuts could not be saved. Retry with the same folder and choices to reconnect.')
      ui.refresh(result.moved.map(m => m.id))
      task.textContent = 'Moved to ' + label
      get('move-title').textContent = task.textContent
      open.classList.remove('hidden')
      message('Verified ' + ui.bytes(bytes) + ' at ' + result.target +
        '. Your sidebar now opens the desktop copy. Right-click to access the original.')
    } catch (error) {
      task.textContent = 'Check project transfer'
      form.classList.remove('hidden')
      scan.classList.remove('hidden')
      submit.classList.remove('hidden')
      message((error as Error).message, true)
    } finally {
      unsubscribe()
      close.textContent = 'Close'
      busy = false
      progress.hidden = true
      stop.classList.add('hidden')
      updateSubmit()
    }
  }
  function addEditorAction(label: string, open: (projectId: string) => void) {
    const button = document.createElement('button')
    button.type = 'button'
    button.role = 'menuitem'
    button.textContent = label
    button.onclick = () => {
      menu.hidePopover()
      open(menuId)
    }
    get('project-editors').append(button)
    return button
  }

  return { route, label: (projectId: string) => links.get(projectId)?.label, addEditorAction }
}
