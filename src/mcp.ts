/**
 * In-process MCP server exposing git-backed memory operations to Claude via the
 * Agent SDK. Every mutating tool commits (and pushes, if a remote is set) so the
 * repo and the web app stay in sync.
 */
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import * as store from './memoryStore.js'
import { commitAndPush, type RepoHandle } from './gitRepo.js'

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] })

export const MEMORY_MCP_NAME = 'memory'

export interface McpBuildOptions {
  /** When true, only read tools are exposed (for the web "ask" Q&A chat). */
  readonly?: boolean
}

export function buildMemoryMcp(repo: RepoHandle, opts: McpBuildOptions = {}) {
  const dir = repo.dir

  const listFolders = tool(
    'list_folders',
    'List all memory folders (id, name, parentId).',
    {},
    async () => ok(JSON.stringify(await store.listFolders(dir), null, 2)),
  )

  const listMemories = tool(
    'list_memories',
    'List memories. Optionally filter by folderId.',
    { folderId: z.string().optional().describe('Only memories in this folder') },
    async ({ folderId }) => {
      let mems = await store.listMemories(dir)
      if (folderId) mems = mems.filter((m) => m.folderId === folderId)
      return ok(JSON.stringify(mems.map((m) => ({ id: m.id, title: m.title, templateId: m.templateId, folderId: m.folderId })), null, 2))
    },
  )

  const readMemory = tool(
    'read_memory',
    'Read one memory by id (full fields).',
    { id: z.string() },
    async ({ id }) => {
      const found = await store.readMemory(dir, id)
      return found ? ok(JSON.stringify(found.memory, null, 2)) : ok(`No memory with id ${id}`)
    },
  )

  const searchMemories = tool(
    'search_memories',
    'Full-text search across memory titles and field values.',
    { query: z.string() },
    async ({ query }) => {
      const hits = await store.search(dir, query)
      return ok(JSON.stringify(hits.map((m) => ({ id: m.id, title: m.title })), null, 2))
    },
  )

  const createMemory = tool(
    'create_memory',
    'Create a memory. templateId is one of question|note|person|place|list|checklist. fields is a JSON object keyed by the template field keys.',
    {
      title: z.string(),
      templateId: z.string().optional(),
      fields: z.record(z.unknown()).optional(),
      tags: z.array(z.string()).optional(),
      folderId: z.string().optional(),
    },
    async ({ title, templateId, fields, tags, folderId }) => {
      const mem = await store.createMemory(dir, { title, templateId, fields, tags, folderId })
      await commitAndPush(repo, `Assistant: create memory "${title}"`)
      return ok(`Created memory ${mem.id} ("${title}")`)
    },
  )

  const updateMemory = tool(
    'update_memory',
    'Update a memory by id. Provide any of title, fields (merged), tags, folderId.',
    {
      id: z.string(),
      title: z.string().optional(),
      fields: z.record(z.unknown()).optional(),
      tags: z.array(z.string()).optional(),
      folderId: z.string().optional(),
    },
    async ({ id, ...changes }) => {
      const mem = await store.updateMemory(dir, id, changes)
      if (!mem) return ok(`No memory with id ${id}`)
      await commitAndPush(repo, `Assistant: update memory "${mem.title}"`)
      return ok(`Updated memory ${id}`)
    },
  )

  const deleteMemory = tool(
    'delete_memory',
    'Delete a memory by id.',
    { id: z.string() },
    async ({ id }) => {
      const removed = await store.deleteMemory(dir, id)
      if (removed) await commitAndPush(repo, `Assistant: delete memory ${id}`)
      return ok(removed ? `Deleted memory ${id}` : `No memory with id ${id}`)
    },
  )

  const createFolder = tool(
    'create_folder',
    'Create a folder. Optionally nest under parentId.',
    { name: z.string(), parentId: z.string().optional() },
    async ({ name, parentId }) => {
      const folder = await store.createFolder(dir, name, parentId ?? null)
      await commitAndPush(repo, `Assistant: create folder "${name}"`)
      return ok(`Created folder ${folder.id} ("${name}")`)
    },
  )

  const readTools = [listFolders, listMemories, readMemory, searchMemories]
  const writeTools = [createMemory, updateMemory, deleteMemory, createFolder]

  return createSdkMcpServer({
    name: MEMORY_MCP_NAME,
    version: '0.1.0',
    tools: opts.readonly ? readTools : [...readTools, ...writeTools],
  })
}

const READ_TOOLS = ['list_folders', 'list_memories', 'read_memory', 'search_memories']
const WRITE_TOOLS = ['create_memory', 'update_memory', 'delete_memory', 'create_folder']

/** Tool names as Claude sees them (mcp__<server>__<tool>), for the allow-list. */
export function memoryToolNames(readonly = false): string[] {
  const names = readonly ? READ_TOOLS : [...READ_TOOLS, ...WRITE_TOOLS]
  return names.map((t) => `mcp__${MEMORY_MCP_NAME}__${t}`)
}

export const MEMORY_TOOL_NAMES = memoryToolNames(false)
