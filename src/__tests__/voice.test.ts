import { describe, it, expect } from 'vitest'
import { listen, type Recorder, type Transcriber } from '../voice.js'

const transcriber: Transcriber = { transcribe: async () => 'create a note' }

describe('voice listen', () => {
  it('returns null on a silence timeout (no speech)', async () => {
    const silent: Recorder = { record: async () => null }
    const result = await listen({ timeoutMs: 10, recorder: silent, transcriber })
    expect(result).toBeNull()
  })

  it('returns the transcript when speech is captured', async () => {
    const speaking: Recorder = { record: async () => '/tmp/fake.wav' }
    const result = await listen({ timeoutMs: 10, recorder: speaking, transcriber })
    expect(result).toBe('create a note')
  })

  it('treats an empty transcript as no request', async () => {
    const speaking: Recorder = { record: async () => '/tmp/fake.wav' }
    const blank: Transcriber = { transcribe: async () => '   ' }
    const result = await listen({ timeoutMs: 10, recorder: speaking, transcriber: blank })
    expect(result).toBeNull()
  })
})
