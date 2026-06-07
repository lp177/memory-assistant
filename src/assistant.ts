#!/usr/bin/env -S npx tsx
/**
 * Memory assistant — drive Claude over the git-backed memory repo via MCP.
 *
 *   memory-assistant "create a person memory for Alice in Paris"
 *
 * With no argument it listens on the microphone; if no speech is detected for
 * more than ~10s it exits without doing anything (timeout).
 *
 * Env: ANTHROPIC_API_KEY, plus either MEMORY_REPO_URL (authenticated clone URL)
 * or MEMORY_REPO_DIR (local repo). See README.md / .env.example.
 */
import { query } from '@anthropic-ai/claude-agent-sdk'
import { openRepo } from './gitRepo.js'
import { buildMemoryMcp, MEMORY_MCP_NAME, memoryToolNames } from './mcp.js'
import { listen } from './voice.js'

/** Read-only mode (set by the web "ask" Q&A endpoint) exposes no mutating tools. */
const READONLY = process.env.MEMORY_READONLY === '1'

const SYSTEM_PROMPT = `You manage a personal "memory" collection stored as files in a git repository.
Use the provided memory.* tools to read and modify memories and folders. Memories use
templates: question, note, person, place, list, checklist. When the user asks a question
about their memories, search and read them, then answer concisely. When asked to add or
change something, use the create/update tools. Confirm what you did in one short sentence.`

async function getRequest(): Promise<string | null> {
  const arg = process.argv.slice(2).join(' ').trim()
  if (arg) return arg

  // No argument → listen on the mic (10s silence = timeout/no-op).
  process.stderr.write('🎙️  Listening on mic… (say your request; silence for 10s cancels)\n')
  const heard = await listen({ timeoutMs: 10_000 })
  if (!heard) {
    process.stderr.write('… no speech detected within 10s — nothing to do.\n')
    return null
  }
  process.stderr.write(`Heard: "${heard}"\n`)
  return heard
}

async function main(): Promise<void> {
  const request = await getRequest()
  if (!request) return // timeout / nothing said → do nothing

  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is not set — cannot reach Claude.')
    process.exit(1)
  }

  const repo = await openRepo()
  const memoryServer = buildMemoryMcp(repo, { readonly: READONLY })

  // Prior turns of this conversation, supplied by the web "ask" endpoint's
  // session memory (MEMORY_CONTEXT). Absent on the CLI / voice path.
  const context = process.env.MEMORY_CONTEXT?.trim()
  const prompt = context ? `${context}\n\n--- New question ---\n${request}` : request

  const response = query({
    prompt,
    options: {
      model: process.env.MEMORY_MODEL ?? 'claude-sonnet-4-6',
      systemPrompt: SYSTEM_PROMPT,
      mcpServers: { [MEMORY_MCP_NAME]: memoryServer },
      // Pre-approve exactly the memory.* tools via allowedTools rather than
      // --dangerously-skip-permissions: the engine refuses that flag as root,
      // which is how the server container runs it (and allowedTools is tighter).
      allowedTools: memoryToolNames(READONLY),
      maxTurns: READONLY ? 10 : 20,
    },
  })

  for await (const message of response) {
    if (message.type === 'assistant') {
      for (const block of message.message.content) {
        if (block.type === 'text') process.stdout.write(block.text)
      }
    } else if (message.type === 'result') {
      process.stdout.write('\n')
    }
  }
}

main().catch((err) => {
  console.error('assistant error:', err instanceof Error ? err.message : err)
  process.exit(1)
})
