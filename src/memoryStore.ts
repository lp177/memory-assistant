/**
 * Read/write memory files in a checked-out space repo. The on-disk format is
 * identical to the server's (memory-server/src/git): folders are directories
 * with a `.folder.json`, memories are markdown files with frontmatter + body,
 * so the assistant, the web app, and a human editor all share the same files.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export type FieldType =
  | 'text' | 'markdown' | 'image' | 'phone' | 'country' | 'city' | 'checkbox-list' | 'number'

/** Built-in template fields, mirrored from the server (templates.rs / data-model.ts). */
export const TEMPLATES: Record<string, Array<[string, string, FieldType]>> = {
  question: [
    ['question', 'Question', 'markdown'],
    ['answer', 'Answer', 'markdown'],
    ['image', 'Image', 'image'],
    ['description', 'Notes', 'markdown'],
  ],
  note: [
    ['content', 'Content', 'markdown'],
    ['image', 'Image', 'image'],
  ],
  person: [
    ['photo', 'Photo', 'image'],
    ['firstName', 'First name', 'text'],
    ['lastName', 'Last name', 'text'],
    ['phone', 'Phone', 'phone'],
    ['country', 'Country', 'country'],
    ['city', 'City', 'city'],
    ['description', 'Description', 'markdown'],
  ],
  place: [
    ['photo', 'Photo', 'image'],
    ['name', 'Name', 'text'],
    ['country', 'Country', 'country'],
    ['city', 'City', 'city'],
    ['description', 'Description', 'markdown'],
  ],
  list: [
    ['title', 'Title', 'text'],
    ['items', 'Items', 'markdown'],
    ['image', 'Image', 'image'],
  ],
  checklist: [
    ['title', 'List name', 'text'],
    ['items', 'Items', 'checkbox-list'],
  ],
}

export interface Memory {
  id: string
  folderId: string
  templateId: string
  title: string
  tags: string[]
  fields: Record<string, unknown>
  quiz: Record<string, unknown>
  sortOrder: number
  version: number
  createdAt: number
  updatedAt: number
}

export interface FolderMeta {
  id: string
  name: string
  parentId: string | null
}

// ─── Naming ───────────────────────────────────────────────────────────────────

export function slugify(s: string): string {
  const out = s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return out || 'untitled'
}
export function shortId(id: string): string {
  return id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)
}

// ─── Serialize (memory → markdown) ─────────────────────────────────────────────

export function serializeMemory(m: Memory): string {
  const defs = TEMPLATES[m.templateId] ?? []
  const imageKeys = new Set(defs.filter(([, , t]) => t === 'image').map(([k]) => k))

  let out = '---\n'
  out += `id: ${m.id}\n`
  out += `template: ${m.templateId}\n`
  out += `title: ${m.title}\n`
  out += `tags: ${(m.tags ?? []).join(', ')}\n`
  out += `sortOrder: ${m.sortOrder ?? 0}\n`
  out += `version: ${m.version ?? 1}\n`
  out += `folderId: ${m.folderId ?? ''}\n`
  out += `createdAt: ${m.createdAt ?? 0}\n`
  out += `updatedAt: ${m.updatedAt ?? 0}\n`
  out += `quiz: ${JSON.stringify(m.quiz ?? {})}\n`
  for (const k of imageKeys) {
    const v = m.fields?.[k]
    if (typeof v === 'string' && v) out += `img.${k}: ${v}\n`
  }
  out += '---\n\n'

  const written = new Set<string>()
  for (const [key, label, type] of defs) {
    if (type === 'image') continue
    written.add(key)
    out += `## ${label}\n\n${renderValue(m.fields?.[key], type)}\n\n`
  }
  for (const [k, v] of Object.entries(m.fields ?? {})) {
    if (written.has(k) || imageKeys.has(k)) continue
    out += `## ${k}\n\n${renderValue(v, 'markdown')}\n\n`
  }
  return out.trimEnd() + '\n'
}

function renderValue(value: unknown, type: FieldType): string {
  if (type === 'checkbox-list' && Array.isArray(value)) {
    return value
      .map((it) => `- [${(it as { checked?: boolean }).checked ? 'x' : ' '}] ${(it as { label?: string }).label ?? ''}`)
      .join('\n')
  }
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return JSON.stringify(value)
}

// ─── Parse (markdown → memory) ─────────────────────────────────────────────────

export function parseMemory(text: string): Memory | null {
  if (!text.startsWith('---\n')) return null
  const rest = text.slice(4)
  const end = rest.indexOf('\n---')
  if (end < 0) return null
  const frontmatter = rest.slice(0, end)
  const body = rest.slice(end + 4).replace(/^\n+/, '')

  const mem: Memory = {
    id: '', folderId: '', templateId: 'note', title: '', tags: [],
    fields: {}, quiz: {}, sortOrder: 0, version: 1, createdAt: 0, updatedAt: 0,
  }

  for (const line of frontmatter.split('\n')) {
    const idx = line.indexOf(':')
    if (idx < 0) continue
    const key = line.slice(0, idx).trim()
    const value = line.slice(idx + 1).trim()
    switch (key) {
      case 'id': mem.id = value; break
      case 'template': mem.templateId = value; break
      case 'title': mem.title = value; break
      case 'folderId': mem.folderId = value; break
      case 'tags': mem.tags = value.split(',').map((s) => s.trim()).filter(Boolean); break
      case 'sortOrder': mem.sortOrder = Number(value) || 0; break
      case 'version': mem.version = Number(value) || 1; break
      case 'createdAt': mem.createdAt = Number(value) || 0; break
      case 'updatedAt': mem.updatedAt = Number(value) || 0; break
      case 'quiz': try { mem.quiz = JSON.parse(value) } catch { mem.quiz = {} } break
      default:
        if (key.startsWith('img.')) mem.fields[key.slice(4)] = value
    }
  }

  const defs = TEMPLATES[mem.templateId] ?? []
  const labelToKey = new Map(defs.map(([k, l, t]) => [l.toLowerCase(), { key: k, type: t }] as const))
  const keyType = new Map(defs.map(([k, , t]) => [k, t] as const))

  let curKey: string | null = null
  let curType: FieldType = 'markdown'
  let buf: string[] = []
  const flush = () => {
    if (!curKey) return
    const content = buf.join('\n').replace(/^\n+|\n+$/g, '')
    if (curType === 'checkbox-list') {
      mem.fields[curKey] = content
        .split('\n')
        .filter((l) => l.trim().startsWith('- ['))
        .map((l) => {
          const checked = /^- \[[xX]\]/.test(l.trim())
          const label = l.trim().replace(/^- \[[ xX]\]\s?/, '')
          return { label, checked }
        })
    } else if (curType === 'number') {
      const n = Number(content)
      mem.fields[curKey] = Number.isNaN(n) ? content : n
    } else {
      mem.fields[curKey] = content
    }
  }

  for (const line of body.split('\n')) {
    if (line.startsWith('## ')) {
      flush()
      const heading = line.slice(3).trim()
      const match = labelToKey.get(heading.toLowerCase())
      curKey = match?.key ?? heading
      curType = match?.type ?? keyType.get(curKey) ?? 'markdown'
      buf = []
    } else {
      buf.push(line)
    }
  }
  flush()
  return mem
}

// ─── Repo I/O ──────────────────────────────────────────────────────────────────

const SKIP_DIRS = new Set(['.git', '.memory'])

async function walk(dir: string, onFile: (full: string, name: string) => Promise<void>, onDir: (full: string) => Promise<void>): Promise<void> {
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue
      await onDir(full)
      await walk(full, onFile, onDir)
    } else {
      await onFile(full, e.name)
    }
  }
}

export async function listMemories(repoDir: string): Promise<Memory[]> {
  const out: Memory[] = []
  await walk(repoDir, async (full, name) => {
    if (name.endsWith('.md') && name !== 'README.md') {
      const text = await fs.readFile(full, 'utf8')
      const m = parseMemory(text)
      if (m) out.push(m)
    }
  }, async () => {})
  return out
}

export async function listFolders(repoDir: string): Promise<FolderMeta[]> {
  const out: FolderMeta[] = []
  await walk(repoDir, async () => {}, async (full) => {
    try {
      const meta = JSON.parse(await fs.readFile(path.join(full, '.folder.json'), 'utf8'))
      out.push({ id: meta.id, name: meta.name, parentId: meta.parentId ?? null })
    } catch { /* not a folder dir */ }
  })
  return out
}

export async function readMemory(repoDir: string, id: string): Promise<{ memory: Memory; file: string } | null> {
  let found: { memory: Memory; file: string } | null = null
  await walk(repoDir, async (full, name) => {
    if (found || !name.endsWith('.md') || name === 'README.md') return
    const m = parseMemory(await fs.readFile(full, 'utf8'))
    if (m && m.id === id) found = { memory: m, file: full }
  }, async () => {})
  return found
}

/** Map a folderId to its on-disk directory (or repo root for '' / unknown). */
async function folderDir(repoDir: string, folderId: string): Promise<string> {
  if (!folderId) return repoDir
  let dir = repoDir
  await walk(repoDir, async () => {}, async (full) => {
    try {
      const meta = JSON.parse(await fs.readFile(path.join(full, '.folder.json'), 'utf8'))
      if (meta.id === folderId) dir = full
    } catch { /* ignore */ }
  })
  return dir
}

export async function createMemory(
  repoDir: string,
  input: { templateId?: string; title: string; fields?: Record<string, unknown>; tags?: string[]; folderId?: string },
): Promise<Memory> {
  const now = Date.now()
  const mem: Memory = {
    id: randomUUID(),
    folderId: input.folderId ?? '',
    templateId: input.templateId ?? 'note',
    title: input.title,
    tags: input.tags ?? [],
    fields: input.fields ?? {},
    quiz: { easiness: 2.5, interval: 1, repetitions: 0, nextReviewAt: 0, lastReviewedAt: 0 },
    sortOrder: 0, version: 1, createdAt: now, updatedAt: now,
  }
  const dir = await folderDir(repoDir, mem.folderId)
  const file = path.join(dir, `${slugify(mem.title)}__${shortId(mem.id)}.md`)
  await fs.writeFile(file, serializeMemory(mem))
  return mem
}

export async function updateMemory(repoDir: string, id: string, changes: Partial<Memory>): Promise<Memory | null> {
  const existing = await readMemory(repoDir, id)
  if (!existing) return null
  const merged: Memory = {
    ...existing.memory,
    ...changes,
    fields: { ...existing.memory.fields, ...(changes.fields ?? {}) },
    version: existing.memory.version + 1,
    updatedAt: Date.now(),
  }
  await fs.writeFile(existing.file, serializeMemory(merged))
  return merged
}

export async function deleteMemory(repoDir: string, id: string): Promise<boolean> {
  const existing = await readMemory(repoDir, id)
  if (!existing) return false
  await fs.rm(existing.file)
  return true
}

export async function createFolder(repoDir: string, name: string, parentId: string | null = null): Promise<FolderMeta> {
  const id = randomUUID()
  const parentDir = parentId ? await folderDir(repoDir, parentId) : repoDir
  const dir = path.join(parentDir, `${slugify(name)}__${shortId(id)}`)
  await fs.mkdir(dir, { recursive: true })
  const meta: FolderMeta = { id, name, parentId }
  await fs.writeFile(path.join(dir, '.folder.json'), JSON.stringify(meta, null, 2))
  return meta
}

/** Naive full-text search across titles + field values. */
export async function search(repoDir: string, query: string): Promise<Memory[]> {
  const q = query.toLowerCase()
  const all = await listMemories(repoDir)
  return all.filter((m) => {
    if (m.title.toLowerCase().includes(q)) return true
    return Object.values(m.fields).some((v) => typeof v === 'string' && v.toLowerCase().includes(q))
  })
}
