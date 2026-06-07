#!/usr/bin/env -S npx tsx
/**
 * Bulk-import files/folders into your Memory storage as AI-structured memories.
 *
 *   memory-import <scan-src> <memory-path> <suggested-type>
 *   memory-import --suggested-type person --scan-src ./contacts --memory-path People
 *
 * Positional args (in this order) and flags (any order) both work:
 *   --scan-src        file or folder to read
 *   --memory-path     destination folder path inside your personal storage
 *   --suggested-type  template hint (note, question, person, place, list, checklist)
 *   --dry-run         list what would be imported, without calling Claude or pushing
 *
 * Client-side AI: each file is read and Claude produces a structured memory of the
 * suggested type; everything is committed and pushed to your space over git.
 *
 * Credentials are asked once and saved (0600) to ~/.config/memory-import/config.json:
 *   - Memory git URL  → app Settings → Tokens → "copy git clone command"
 *   - Anthropic key   → https://console.anthropic.com/settings/keys
 * If either stops authenticating, you're prompted to renew it.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { simpleGit } from 'simple-git'

import { openRepo, commitAndPush } from './gitRepo.js'
import { createMemory, createFolder, listFolders, TEMPLATES } from './memoryStore.js'

const CONFIG_DIR = path.join(os.homedir(), '.config', 'memory-import')
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json')
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages'
const MODEL = process.env.MEMORY_IMPORT_MODEL ?? 'claude-sonnet-4-6'
const MAX_FILE_BYTES = 200_000
const TOKENS_LINK = 'your Memory app → Settings → Tokens → "copy git clone command"'
const ANTHROPIC_LINK = 'https://console.anthropic.com/settings/keys'

interface Config {
  repoUrl: string
  anthropicKey: string
}

// ─── args: positional [scan-src, memory-path, suggested-type] OR flags ──────────
interface Args {
  scanSrc?: string
  memoryPath?: string
  suggestedType?: string
  dryRun: boolean
}
function parseArgs(argv: string[]): Args {
  const out: Args = { dryRun: false }
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const val = (): string | undefined => {
      const eq = a.indexOf('=')
      return eq >= 0 ? a.slice(eq + 1) : argv[++i]
    }
    if (a === '--dry-run') out.dryRun = true
    else if (a === '--scan-src' || a.startsWith('--scan-src=')) out.scanSrc = val()
    else if (a === '--memory-path' || a.startsWith('--memory-path=')) out.memoryPath = val()
    else if (a === '--suggested-type' || a.startsWith('--suggested-type=')) out.suggestedType = val()
    else if (!a.startsWith('--')) positionals.push(a)
  }
  out.scanSrc ??= positionals[0]
  out.memoryPath ??= positionals[1]
  out.suggestedType ??= positionals[2]
  return out
}

// ─── credentials (saved once; validated over HTTP; renewable) ───────────────────
async function loadConfig(): Promise<Config> {
  try {
    return JSON.parse(await fs.readFile(CONFIG_FILE, 'utf8'))
  } catch {
    return { repoUrl: '', anthropicKey: '' }
  }
}
async function saveConfig(c: Config): Promise<void> {
  await fs.mkdir(CONFIG_DIR, { recursive: true })
  await fs.writeFile(CONFIG_FILE, JSON.stringify(c, null, 2), { mode: 0o600 })
}
async function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input, output })
  try {
    return (await rl.question(question)).trim()
  } finally {
    rl.close()
  }
}

/** True if the git URL authenticates (a cheap `git ls-remote`). */
async function repoUrlValid(url: string): Promise<boolean> {
  if (!url) return false
  try {
    await simpleGit().listRemote([url])
    return true
  } catch {
    return false
  }
}
/** True unless Anthropic actively rejects the key (401/403). */
async function anthropicKeyValid(key: string): Promise<boolean> {
  if (!key) return false
  try {
    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    })
    return res.status !== 401 && res.status !== 403
  } catch {
    return false // network error → treat as not-yet-valid; user can retry
  }
}

/** Ensure both credentials are present + valid, prompting (with links) and saving. */
async function ensureCredentials(): Promise<Config> {
  const cfg = await loadConfig()

  while (!(await repoUrlValid(cfg.repoUrl))) {
    if (cfg.repoUrl) process.stderr.write('⚠️  Memory access is invalid or expired — please renew it.\n')
    process.stderr.write(`🔑 Paste your Memory git URL (from ${TOKENS_LINK}):\n`)
    cfg.repoUrl = await ask('   git URL> ')
    if (await repoUrlValid(cfg.repoUrl)) {
      process.stderr.write('   ✓ Memory access OK\n')
    } else {
      process.stderr.write('   ✗ could not authenticate to that URL\n')
    }
  }

  while (!(await anthropicKeyValid(cfg.anthropicKey))) {
    if (cfg.anthropicKey) process.stderr.write('⚠️  Anthropic API key was rejected — please renew it.\n')
    process.stderr.write(`🔑 Paste your Anthropic API key (create one at ${ANTHROPIC_LINK}):\n`)
    cfg.anthropicKey = await ask('   anthropic key> ')
    if (await anthropicKeyValid(cfg.anthropicKey)) {
      process.stderr.write('   ✓ Anthropic key OK\n')
    } else {
      process.stderr.write('   ✗ key rejected\n')
    }
  }

  await saveConfig(cfg)
  return cfg
}

// ─── destination folder (create the memory-path tree, return the leaf id) ───────
async function ensureFolderPath(repoDir: string, p: string | undefined): Promise<string> {
  const segs = (p ?? '').split('/').map((s) => s.trim()).filter(Boolean)
  let parentId: string | null = null
  const folders = await listFolders(repoDir)
  for (const seg of segs) {
    let f = folders.find((x) => x.name === seg && x.parentId === parentId)
    if (!f) {
      f = await createFolder(repoDir, seg, parentId)
      folders.push(f)
    }
    parentId = f.id
  }
  return parentId ?? ''
}

// ─── file discovery (recurse, skip dotfiles + big/binary) ───────────────────────
async function listFiles(src: string): Promise<string[]> {
  const st = await fs.stat(src)
  if (st.isFile()) return [src]
  const out: string[] = []
  for (const e of await fs.readdir(src, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue
    const full = path.join(src, e.name)
    if (e.isDirectory()) out.push(...(await listFiles(full)))
    else out.push(full)
  }
  return out
}
async function readTextFile(file: string): Promise<string | null> {
  try {
    const st = await fs.stat(file)
    if (st.size === 0 || st.size > MAX_FILE_BYTES) return null
    const buf = await fs.readFile(file)
    if (buf.includes(0)) return null // crude binary check
    return buf.toString('utf8')
  } catch {
    return null
  }
}

// ─── AI: turn one file into {title, fields} for the suggested template ───────────
function knownType(type: string | undefined): string {
  const t = (type ?? 'note').toLowerCase()
  return t in TEMPLATES ? t : 'note'
}

interface Generated {
  title: string
  fields: Record<string, unknown>
}
async function generateMemory(key: string, type: string, filename: string, content: string): Promise<Generated | 'auth' | null> {
  const defs = TEMPLATES[type]
  const fieldList = defs.filter(([, , ft]) => ft !== 'image').map(([k, label, ft]) => `${k} (${label}, ${ft})`).join(', ')
  const body = {
    model: MODEL,
    max_tokens: 1500,
    tools: [
      {
        name: 'make_memory',
        description: `Create a "${type}" memory from a file. Field keys: ${fieldList}. For checkbox-list fields use an array of {"label":string,"checked":bool}.`,
        input_schema: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'A short title for the memory.' },
            fields: { type: 'object', description: "Values keyed by the template's field keys." },
          },
          required: ['title', 'fields'],
        },
      },
    ],
    tool_choice: { type: 'tool', name: 'make_memory' },
    messages: [
      {
        role: 'user',
        content:
          `Create a "${type}" memory from this file. Only use the listed field keys; don't invent facts. ` +
          `The title must describe the subject (e.g. a person's name, a place, the note's topic) — NOT the file name "${filename}".\n\n` +
          `<file>\n${content.slice(0, 20000)}\n</file>`,
      },
    ],
  }
  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.status === 401 || res.status === 403) return 'auth'
  if (!res.ok) {
    process.stderr.write(`   (skip ${filename}: anthropic ${res.status})\n`)
    return null
  }
  const data = (await res.json()) as { content?: Array<{ type: string; input?: Generated }> }
  const tool = data.content?.find((b) => b.type === 'tool_use')?.input
  if (!tool || typeof tool.title !== 'string') return null
  return { title: tool.title || filename, fields: validateFields(type, tool.fields ?? {}, content) }
}

/** Keep only keys belonging to the template; coerce to inert data. */
function validateFields(type: string, fields: Record<string, unknown>, rawContent: string): Record<string, unknown> {
  const defs = TEMPLATES[type]
  const out: Record<string, unknown> = {}
  for (const [key, , ft] of defs) {
    const v = (fields as Record<string, unknown>)[key]
    if (ft === 'image') continue
    if (ft === 'checkbox-list') {
      if (Array.isArray(v)) {
        const items = v
          .map((it) => (it && typeof it === 'object' ? (it as Record<string, unknown>) : null))
          .filter((it): it is Record<string, unknown> => !!it && typeof it.label === 'string')
          .map((it) => ({ label: it.label as string, checked: it.checked === true }))
        if (items.length) out[key] = items
      }
    } else if (typeof v === 'string' && v.trim()) {
      out[key] = v.trim()
    }
  }
  // A note with nothing extracted still keeps the source text so nothing is lost.
  if (type === 'note' && !out.content) out.content = rawContent.slice(0, 20000)
  return out
}

function usage(): never {
  process.stderr.write(
    'Usage: memory-import <scan-src> <memory-path> <suggested-type> [--dry-run]\n' +
      '   or: memory-import --scan-src <path> --memory-path <folder> --suggested-type <type> [--dry-run]\n' +
      `   types: ${Object.keys(TEMPLATES).join(', ')}\n`,
  )
  process.exit(2)
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (!args.scanSrc) usage()
  const type = knownType(args.suggestedType)
  if (args.suggestedType && type !== args.suggestedType.toLowerCase()) {
    process.stderr.write(`⚠️  unknown type "${args.suggestedType}" — using "note".\n`)
  }

  const files = await listFiles(args.scanSrc).catch(() => {
    process.stderr.write(`✗ cannot read ${args.scanSrc}\n`)
    process.exit(1)
  })
  process.stderr.write(`Found ${files.length} file(s) under ${args.scanSrc} → type "${type}", folder "${args.memoryPath ?? '(root)'}"\n`)

  if (args.dryRun) {
    for (const f of files) process.stderr.write(`  • ${f}\n`)
    process.stderr.write('(dry run — nothing imported)\n')
    return
  }

  const cfg = await ensureCredentials()
  process.stderr.write('Cloning your space…\n')
  const repo = await openRepo({ url: cfg.repoUrl })
  await repo.git.addConfig('user.email', 'import@memory.local')
  await repo.git.addConfig('user.name', 'Memory Import')
  const folderId = await ensureFolderPath(repo.dir, args.memoryPath)

  let made = 0
  for (const file of files) {
    const content = await readTextFile(file)
    if (content === null) {
      process.stderr.write(`  ↷ skip ${path.basename(file)} (empty/too large/binary)\n`)
      continue
    }
    let gen = await generateMemory(cfg.anthropicKey, type, path.basename(file), content)
    if (gen === 'auth') {
      process.stderr.write('⚠️  Anthropic key was rejected mid-run — renew it.\n')
      cfg.anthropicKey = ''
      const renewed = await ensureCredentials()
      gen = await generateMemory(renewed.anthropicKey, type, path.basename(file), content)
    }
    if (!gen || gen === 'auth') continue
    await createMemory(repo.dir, { templateId: type, title: gen.title, fields: gen.fields, folderId })
    made++
    process.stderr.write(`  ✓ ${gen.title}\n`)
  }

  if (made === 0) {
    process.stderr.write('No memories created.\n')
    return
  }
  process.stderr.write(`Pushing ${made} memories to your space…\n`)
  const pushed = await commitAndPush(repo, `import: ${made} memories from ${path.basename(args.scanSrc)}`)
  process.stderr.write(pushed ? `✅ Imported ${made} memories.\n` : '⚠️  Nothing to push.\n')
}

main().catch((err) => {
  process.stderr.write(`import error: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
