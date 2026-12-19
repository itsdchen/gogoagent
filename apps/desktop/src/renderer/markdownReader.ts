function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] ?? character)
}

function slugifyHeading(text: string) {
  return text
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'section'
}

function parseMarkdownLink(text: string, start: number): { label: string; target: string; end: number } | null {
  if (text[start] !== '[') return null
  let bracketDepth = 0
  let labelEnd = -1
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index]
    if (ch === '`') {
      const closeTick = text.indexOf('`', index + 1)
      if (closeTick === -1) break
      index = closeTick
      continue
    }
    if (ch === '[') bracketDepth += 1
    else if (ch === ']') {
      bracketDepth -= 1
      if (bracketDepth === 0) {
        labelEnd = index
        break
      }
    }
  }
  if (labelEnd < 0 || text[labelEnd + 1] !== '(') return null
  let parenDepth = 0
  let targetEnd = -1
  for (let index = labelEnd + 1; index < text.length; index += 1) {
    const ch = text[index]
    if (ch === '(') parenDepth += 1
    else if (ch === ')') {
      parenDepth -= 1
      if (parenDepth === 0) {
        targetEnd = index
        break
      }
    }
  }
  if (targetEnd <= labelEnd + 2) return null
  const label = text.slice(start + 1, labelEnd)
  const rawTarget = text.slice(labelEnd + 2, targetEnd).trim()
    .replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, '')
    .replace(/^<(.+)>$/, '$1')
    .trim()
  if (!rawTarget) return null
  return { label, target: rawTarget, end: targetEnd + 1 }
}

function inline(text: string, depth = 0): string {
  if (depth > 8) return escapeHtml(text)
  let result = ''
  for (let index = 0; index < text.length;) {
    const marker = text[index]
    if (marker === '`') {
      const end = text.indexOf('`', index + 1)
      if (end > index + 1) {
        result += `<code>${escapeHtml(text.slice(index + 1, end))}</code>`
        index = end + 1
        continue
      }
    }
    const image = marker === '!' && text[index + 1] === '['
    if (marker === '[' || image) {
      const link = parseMarkdownLink(text, image ? index + 1 : index)
      if (link) {
        const renderedLabel = inline(link.label || (image ? 'View image' : 'Open link'), depth + 1)
        const normalizedTarget = link.target.replace(/[\u0000-\u0020]+/g, '')
        if (/^(?:javascript|data|vbscript):/i.test(normalizedTarget)) {
          result += renderedLabel
        } else if (link.target.startsWith('#')) {
          const anchor = `reader-heading-${slugifyHeading(link.target.slice(1))}`
          result += `<a class="reader-anchor-link" href="#${escapeHtml(anchor)}">${renderedLabel}</a>`
        } else if (/^(?:https?:|mailto:)/i.test(normalizedTarget)) {
          result += `<span class="reader-external-link" title="${escapeHtml(link.target)}">${renderedLabel}</span>`
        } else {
          result += `<button type="button" class="reader-file-link" data-reader-href="${escapeHtml(link.target)}" title="Open ${escapeHtml(link.target)} in Reader">${renderedLabel}</button>`
        }
        index = link.end
        continue
      }
    }
    if (text.startsWith('**', index)) {
      const end = text.indexOf('**', index + 2)
      if (end > index + 2) {
        result += `<strong>${inline(text.slice(index + 2, end), depth + 1)}</strong>`
        index = end + 2
        continue
      }
    }
    if (marker === '*' || marker === '_') {
      const prevChar = index > 0 ? text[index - 1] : ''
      const afterOpen = index + 1 < text.length ? text[index + 1] : ''
      if (marker === '_' && (/[A-Za-z0-9_]/.test(prevChar) || afterOpen === '_')) {
        result += escapeHtml(marker)
        index += 1
        continue
      }
      let searchFrom = index + 1
      let end = -1
      while (searchFrom < text.length) {
        const candidate = text.indexOf(marker, searchFrom)
        if (candidate === -1) break
        const beforeClose = candidate > 0 ? text[candidate - 1] : ''
        const nextChar = candidate + 1 < text.length ? text[candidate + 1] : ''
        if (marker === '_' && (/[A-Za-z0-9_]/.test(nextChar) || beforeClose === '_')) {
          searchFrom = candidate + 1
          continue
        }
        end = candidate
        break
      }
      if (end > index + 1) {
        result += `<em>${inline(text.slice(index + 1, end), depth + 1)}</em>`
        index = end + 1
        continue
      }
    }
    result += escapeHtml(marker)
    index += 1
  }
  return result
}

function tableCells(line: string) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
}

function isTableRule(line: string) {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)
}

function isBlockStart(lines: string[], index: number) {
  const line = lines[index] ?? ''
  return /^\s*(?:#{1,6}\s|```|~~~|>|[-*+]\s|\d+[.)]\s|---+\s*$|\*\*\*+\s*$)/.test(line)
    || (line.includes('|') && isTableRule(lines[index + 1] ?? ''))
}

export function renderMarkdownReader(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: string[] = []
  const headingSlugCounts = new Map<string, number>()
  for (let index = 0; index < lines.length;) {
    const line = lines[index]
    if (!line.trim()) { index += 1; continue }
    const fence = line.match(/^\s*(```+|~~~+)(.*)$/)
    if (fence) {
      const marker = fence[1][0]
      const width = fence[1].length
      const code: string[] = []
      index += 1
      while (index < lines.length && !new RegExp(`^\\s*${marker}{${width},}\\s*$`).test(lines[index])) code.push(lines[index++])
      if (index < lines.length) index += 1
      blocks.push(`<div class="reader-code-block"><button type="button" class="secondary-button small-button reader-code-copy" data-copy-code aria-label="Copy code block">Copy</button><pre><code>${escapeHtml(code.join('\n'))}</code></pre></div>`)
      continue
    }
    const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (heading) {
      const level = heading[1].length
      const rawHeading = heading[2]
      const renderedHeading = inline(rawHeading)
      if (level === 1) {
        blocks.push(`<h1>${renderedHeading}</h1>`)
      } else {
        const baseSlug = slugifyHeading(rawHeading)
        const count = (headingSlugCounts.get(baseSlug) ?? 0) + 1
        headingSlugCounts.set(baseSlug, count)
        const id = count === 1 ? `reader-heading-${baseSlug}` : `reader-heading-${baseSlug}-${count}`
        if (level === 2 || level === 3) {
          const plainHeading = rawHeading.replace(/[`*_~]/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim()
          blocks.push(`<div class="reader-heading-row" data-section-level="${level}"><h${level} id="${escapeHtml(id)}" data-section-heading="${escapeHtml(plainHeading)}">${renderedHeading}</h${level}><button type="button" class="secondary-button small-button reader-section-action" data-reader-section-action title="Work on this section with an agent">Ask / branch</button></div>`)
        } else {
          blocks.push(`<h${level} id="${escapeHtml(id)}">${renderedHeading}</h${level}>`)
        }
      }
      index += 1
      continue
    }
    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) {
      blocks.push('<hr>')
      index += 1
      continue
    }
    if (line.includes('|') && isTableRule(lines[index + 1] ?? '')) {
      const headers = tableCells(line)
      const rows: string[] = []
      index += 2
      while (index < lines.length && lines[index].trim() && lines[index].includes('|')) {
        const cells = tableCells(lines[index++])
        rows.push(`<tr>${headers.map((_, cell) => `<td>${inline(cells[cell] ?? '')}</td>`).join('')}</tr>`)
      }
      blocks.push(`<div class="reader-table-scroll"><table><thead><tr>${headers.map((cell) => `<th>${inline(cell)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`)
      continue
    }
    if (/^\s*>/.test(line)) {
      const quote: string[] = []
      while (index < lines.length && /^\s*>/.test(lines[index])) quote.push(lines[index++].replace(/^\s*>\s?/, ''))
      blocks.push(`<blockquote>${quote.map((part) => inline(part)).join('<br>')}</blockquote>`)
      continue
    }
    const list = line.match(/^\s*([-*+]|\d+[.)])\s+(.+)$/)
    if (list) {
      const ordered = /^\d/.test(list[1])
      const items: string[] = []
      while (index < lines.length) {
        const item = lines[index].match(/^\s*([-*+]|\d+[.)])\s+(.+)$/)
        if (!item || /^\d/.test(item[1]) !== ordered) break
        items.push(`<li>${inline(item[2])}</li>`)
        index += 1
      }
      const tag = ordered ? 'ol' : 'ul'
      blocks.push(`<${tag}>${items.join('')}</${tag}>`)
      continue
    }
    const paragraph = [line.trim()]
    index += 1
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines, index)) paragraph.push(lines[index++].trim())
    blocks.push(`<p>${inline(paragraph.join(' '))}</p>`)
  }
  return `<article class="reader-markdown">${blocks.join('')}</article>`
}
