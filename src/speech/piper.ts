// A local Spanish voice (Piper, neural, offline) for when the Edge voices are unreachable and
// Windows has no Spanish voice of its own. It is installed by scripts/install-stt.ps1 next to the
// transcriber (same Python environment); without it the Narrator skips Spanish instead of
// reading it with an English voice.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { STT_PYTHON, STT_ROOT } from '../stt.ts'
import type { Synthesize } from './index.ts'

export const PIPER_VOICE = path.join(STT_ROOT, 'voices', 'es_AR-daniela-high.onnx')

/** Piper needs the voice model and its JSON config side by side. */
export const piperInstalled = (): boolean => existsSync(STT_PYTHON) && existsSync(PIPER_VOICE) && existsSync(`${PIPER_VOICE}.json`)

/** Writes `text` read by the local voice to the WAV file `out`. */
export type RunPiper = (text: string, out: string, lengthScale: number, signal: AbortSignal) => Promise<void>

export const runPiper: RunPiper = (text, out, lengthScale, signal) =>
  new Promise((resolve, reject) => {
    // `-I` ignores PYTHONUTF8, so UTF-8 on the pipe is asked for with -X.
    const child = spawn(STT_PYTHON, ['-I', '-X', 'utf8', '-m', 'piper', '-m', PIPER_VOICE, '-f', out, '--length-scale', String(lengthScale)], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore']
    })
    const onAbort = () => {
      try {
        child.kill()
      } catch {}
      reject(new Error('cancelled'))
    }
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.on('exit', (code) => {
      signal.removeEventListener('abort', onAbort)
      if (code === 0) resolve()
      else reject(new Error(`the local voice stopped (${code})`))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(`${text.replace(/\s+/g, ' ').trim()}\n`, 'utf8')
  })

/** Piper's length scale for a speaking rate in percent (0 normal, +50 faster). */
export const lengthScale = (rate: number): number => Math.min(2, Math.max(0.5, 1 / (1 + rate / 100)))

/** A `Synthesize` for EdgeEngine's file-and-play machinery: WAV bytes of the local voice. */
export function piperSynth(run: RunPiper = runPiper, parent = os.tmpdir()): Synthesize {
  return async (text, options) => {
    const dir = mkdtempSync(path.join(parent, 'walkie-piper-'))
    try {
      const out = path.join(dir, 'speech.wav')
      await run(text, out, lengthScale(options.rate ?? 0), options.signal ?? new AbortController().signal)
      return readFileSync(out)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
