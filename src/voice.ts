/**
 * Microphone capture + speech-to-text with a silence timeout.
 *
 * Per the spec: when invoked with no request we listen on the mic; if no speech
 * is detected for more than ~10s we do nothing (timeout). The pieces are
 * injectable so the timeout logic is unit-testable without real audio hardware.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'

export interface Recorder {
  /** Capture an utterance to a wav file. Resolve null if no speech within timeoutMs. */
  record(timeoutMs: number): Promise<string | null>
}

export interface Transcriber {
  transcribe(wavPath: string): Promise<string>
}

export interface ListenOptions {
  timeoutMs?: number
  recorder?: Recorder
  transcriber?: Transcriber
}

/**
 * Returns the transcribed request, or null on a silence timeout (the caller
 * should then do nothing, per the spec).
 */
export async function listen(opts: ListenOptions = {}): Promise<string | null> {
  const timeoutMs = opts.timeoutMs ?? 10_000
  const recorder = opts.recorder ?? new SoxRecorder()
  const transcriber = opts.transcriber ?? new WhisperTranscriber()

  const wav = await recorder.record(timeoutMs)
  if (!wav) return null // no speech within the window → timeout
  const text = (await transcriber.transcribe(wav)).trim()
  return text || null
}

// ─── Default recorder: sox/arecord + a "no speech started" timeout ─────────────

export class SoxRecorder implements Recorder {
  async record(timeoutMs: number): Promise<string | null> {
    const out = path.join(os.tmpdir(), `memory-utterance-${Date.now()}.wav`)
    const bin = process.env.REC_BIN ?? 'sox'
    // sox: record from default device, auto-stop after 1.5s of trailing silence,
    // max 30s. We separately enforce the "no speech started" timeout below.
    const args = bin === 'sox'
      ? ['-d', '-q', out, 'silence', '1', '0.1', '2%', '1', '1.5', '2%', 'trim', '0', '30']
      : ['-q', '-f', 'cd', '-t', 'wav', out] // arecord fallback (no auto-stop)

    return new Promise<string | null>((resolve) => {
      const child = spawn(bin, args, { stdio: 'ignore' })
      let settled = false
      const finish = (value: string | null) => {
        if (settled) return
        settled = true
        try { child.kill('SIGTERM') } catch { /* already gone */ }
        resolve(value)
      }

      // Poll the file: if nothing meaningful was captured by timeoutMs, treat as
      // a silence timeout. A near-empty wav (~44 byte header) means no speech.
      const started = Date.now()
      const poll = setInterval(async () => {
        let size = 0
        try { size = (await fs.stat(out)).size } catch { /* not created yet */ }
        if (Date.now() - started > timeoutMs && size < 2048) {
          clearInterval(poll)
          finish(null)
        }
      }, 250)

      child.on('error', () => { clearInterval(poll); finish(null) })
      child.on('close', async () => {
        clearInterval(poll)
        let size = 0
        try { size = (await fs.stat(out)).size } catch { /* missing */ }
        finish(size >= 2048 ? out : null)
      })
    })
  }
}

// ─── Default transcriber: whisper.cpp ──────────────────────────────────────────

export class WhisperTranscriber implements Transcriber {
  async transcribe(wavPath: string): Promise<string> {
    const bin = process.env.WHISPER_BIN ?? 'whisper-cli'
    const model = process.env.WHISPER_MODEL ?? path.join(os.homedir(), '.whisper', 'ggml-base.en.bin')
    const outBase = wavPath.replace(/\.wav$/, '')
    await run(bin, ['-m', model, '-f', wavPath, '-otxt', '-of', outBase, '-nt'])
    try {
      return await fs.readFile(`${outBase}.txt`, 'utf8')
    } catch {
      return ''
    }
  }
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'ignore' })
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))))
  })
}
