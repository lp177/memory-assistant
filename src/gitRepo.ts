/**
 * Thin git wrapper (simple-git) for the assistant's working copy of a space.
 * - If MEMORY_REPO_URL is set, clones/pulls it (token auth via the URL).
 * - Otherwise operates on a local MEMORY_REPO_DIR (handy for tests / offline).
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { simpleGit, type SimpleGit } from 'simple-git'

export interface RepoHandle {
  dir: string
  git: SimpleGit
  hasRemote: boolean
}

export interface RepoOptions {
  /** Authenticated clone URL, e.g. http://user:<token>@host/git/<space>. */
  url?: string
  /** Local repo path (used when no url). */
  dir?: string
  /** Where to place the clone when using a url. */
  cacheDir?: string
}

export async function openRepo(opts: RepoOptions = {}): Promise<RepoHandle> {
  const url = opts.url ?? process.env.MEMORY_REPO_URL
  const localDir = opts.dir ?? process.env.MEMORY_REPO_DIR

  if (url) {
    const cacheDir = opts.cacheDir ?? path.join(os.tmpdir(), 'memory-assistant-clone')
    const exists = await pathExists(path.join(cacheDir, '.git'))
    if (exists) {
      const git = simpleGit(cacheDir)
      await git.pull().catch(() => {}) // best-effort; offline still works
      return { dir: cacheDir, git, hasRemote: true }
    }
    await fs.rm(cacheDir, { recursive: true, force: true })
    await simpleGit().clone(url, cacheDir)
    return { dir: cacheDir, git: simpleGit(cacheDir), hasRemote: true }
  }

  if (!localDir) {
    throw new Error('Set MEMORY_REPO_URL or MEMORY_REPO_DIR (no repo configured).')
  }
  await fs.mkdir(localDir, { recursive: true })
  const git = simpleGit(localDir)
  if (!(await pathExists(path.join(localDir, '.git')))) {
    await git.init(['-b', 'main'])
    await git.addConfig('user.email', process.env.MEMORY_AUTHOR_EMAIL ?? 'assistant@memory.local')
    await git.addConfig('user.name', process.env.MEMORY_AUTHOR_NAME ?? 'Memory Assistant')
  }
  return { dir: localDir, git, hasRemote: false }
}

/** Stage everything, commit if dirty, and push when a remote is configured. */
export async function commitAndPush(repo: RepoHandle, message: string): Promise<boolean> {
  await repo.git.add('-A')
  const status = await repo.git.status()
  if (status.files.length === 0) return false
  await repo.git.commit(message, undefined, {
    '--author': `${process.env.MEMORY_AUTHOR_NAME ?? 'Memory Assistant'} <${process.env.MEMORY_AUTHOR_EMAIL ?? 'assistant@memory.local'}>`,
  })
  if (repo.hasRemote) {
    await repo.git.push('origin', 'HEAD:main').catch((e) => {
      console.error('push failed (committed locally):', e instanceof Error ? e.message : e)
    })
  }
  return true
}

async function pathExists(p: string): Promise<boolean> {
  try { await fs.access(p); return true } catch { return false }
}
