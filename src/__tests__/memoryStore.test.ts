import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  serializeMemory, parseMemory, createMemory, readMemory, updateMemory,
  deleteMemory, createFolder, listMemories, search, type Memory,
} from '../memoryStore.js'

function sampleMemory(): Memory {
  return {
    id: 'mem-1', folderId: '', templateId: 'question', title: 'Capital of France',
    tags: ['geo'], fields: { question: 'Capital of France?', answer: 'Paris' },
    quiz: { easiness: 2.5, interval: 1 }, sortOrder: 0, version: 3,
    createdAt: 1000, updatedAt: 2000,
  }
}

describe('memory serialization', () => {
  it('round-trips a memory through markdown', () => {
    const text = serializeMemory(sampleMemory())
    expect(text).toContain('## Question')
    expect(text).toContain('Paris')
    const parsed = parseMemory(text)!
    expect(parsed.id).toBe('mem-1')
    expect(parsed.title).toBe('Capital of France')
    expect(parsed.fields.answer).toBe('Paris')
    expect(parsed.tags).toEqual(['geo'])
    expect(parsed.version).toBe(3)
  })

  it('round-trips checklist items', () => {
    const m = { ...sampleMemory(), templateId: 'checklist', fields: { title: 'Packing', items: [{ label: 'Passport', checked: true }, { label: 'Charger', checked: false }] } }
    const parsed = parseMemory(serializeMemory(m as Memory))!
    const items = parsed.fields.items as Array<{ label: string; checked: boolean }>
    expect(items).toHaveLength(2)
    expect(items[0]).toEqual({ label: 'Passport', checked: true })
    expect(items[1].checked).toBe(false)
  })
})

describe('repo operations', () => {
  let dir: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'memstore-'))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('creates, reads, updates, searches and deletes memories', async () => {
    const folder = await createFolder(dir, 'Travel')
    const mem = await createMemory(dir, { title: 'Eiffel', templateId: 'note', fields: { content: 'tall tower in Paris' }, folderId: folder.id })

    const all = await listMemories(dir)
    expect(all).toHaveLength(1)

    const read = await readMemory(dir, mem.id)
    expect(read?.memory.title).toBe('Eiffel')

    const hits = await search(dir, 'paris')
    expect(hits.map((m) => m.id)).toContain(mem.id)

    const updated = await updateMemory(dir, mem.id, { title: 'Eiffel Tower' })
    expect(updated?.title).toBe('Eiffel Tower')
    expect(updated?.version).toBe(2)

    expect(await deleteMemory(dir, mem.id)).toBe(true)
    expect(await listMemories(dir)).toHaveLength(0)
  })
})
