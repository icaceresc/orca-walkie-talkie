/**
 * Two speech engines behind one interface, and the Narrator that picks one: Edge neural voices
 * (default; online) with Windows voices as the offline fallback and option.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { t } from '../../panel/i18n.ts'
import { chunk, type Lang } from '../text.ts'
import type { Speaker } from '../speaker.ts'
import { synthesize as edgeSynthesize } from './edge.ts'

export type VoiceSettings = {
  engine: 'edge' | 'windows'
  voiceEs: string
  voiceEn: string
  /** Percent; 0 is normal speed. */
  rate: number
  /** 0-100. */
  volume: number
  /** The language of the notices it raises; English when absent. */
  ui?: Lang
}

export interface SpeechEngine {
  /** Reads `text` (already speakable); resolves when done or stopped. */
  speak(text: string, lang: Lang, settings: VoiceSettings, signal: AbortSignal): Promise<void>
  dispose?(): void
}

export type Synthesize = typeof edgeSynthesize

export class EdgeEngine implements SpeechEngine {
  private readonly speaker: Pick<Speaker, 'play'>
  private readonly synthesize: Synthesize
  private readonly parent: string
  private dir: string | null = null
  /** MP3 files this engine wrote and has not deleted yet. */
  readonly files = new Set<string>()
  /** Files whose deletion failed (Windows may still hold them open); retried later. */
  private readonly stale = new Set<string>()
  /** Deletes files with a path; injectable for tests. */
  unlink: (file: string) => void = unlinkSync

  private readonly ext: string

  /** `parent`: where this instance makes its own private folder (the system temp folder). */
  constructor(speaker: Pick<Speaker, 'play'>, synthesize: Synthesize = edgeSynthesize, parent = os.tmpdir(), ext = 'mp3') {
    this.speaker = speaker
    this.synthesize = synthesize
    this.parent = parent
    this.ext = ext
  }

  async speak(text: string, lang: Lang, settings: VoiceSettings, signal: AbortSignal): Promise<void> {
    const voice = lang === 'es' ? settings.voiceEs : settings.voiceEn
    const pieces = chunk(text, 600)
    if (!pieces.length) return
    // Fetch the next piece while the current one plays; every fetch is awaited and its file
    // deleted before this returns, however it ends.
    const fetches: Promise<string | null>[] = []
    const fetchAt = (i: number) => (fetches[i] ??= this.fetch(pieces[i], voice, settings.rate, signal).catch((error) => {
      if (signal.aborted) return null
      throw error
    }))
    try {
      for (let i = 0; i < pieces.length; i++) {
        const file = await fetchAt(i)
        if (i + 1 < pieces.length) void fetchAt(i + 1).catch(() => null)
        if (!file || signal.aborted) return
        try {
          const { stopped } = await this.speaker.play(file, settings.volume)
          if (stopped || signal.aborted) return
        } finally {
          this.remove(file)
          this.retryStale()
        }
      }
    } finally {
      for (const pending of fetches) {
        const file = await pending.catch(() => null)
        if (file) this.remove(file)
      }
    }
  }

  /** Deletes this instance's files and its folder (deactivate; call after the helper stopped). */
  dispose(retryMs = 1_000): void {
    for (const file of [...this.files]) this.remove(file)
    const dir = this.dir
    const removeDir = () => {
      if (!dir) return
      try {
        rmdirSync(dir)
      } catch {}
    }
    if (!this.stale.size) return removeDir()
    // A helper that was just killed may hold its file a moment longer: try once more.
    setTimeout(() => {
      this.retryStale()
      removeDir()
    }, retryMs).unref?.()
  }

  private async fetch(text: string, voice: string, rate: number, signal: AbortSignal): Promise<string | null> {
    const audio = await this.synthesize(text, { voice, rate, signal })
    if (signal.aborted) return null
    this.dir ??= mkdtempSync(path.join(this.parent, 'walkie-'))
    const file = path.join(this.dir, `${randomUUID()}.${this.ext}`)
    this.files.add(file)
    writeFileSync(file, audio)
    return file
  }

  /** Deletes a file; one that cannot be deleted yet stays tracked and is retried. */
  private remove(file: string): void {
    try {
      this.unlink(file)
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') {
        this.stale.add(file)
        return
      }
    }
    this.files.delete(file)
    this.stale.delete(file)
  }

  /** Retries files whose deletion failed (after a playback ended, the helper let them go). */
  private retryStale(): void {
    for (const file of [...this.stale]) this.remove(file)
  }
}

/** Windows has no voice for the language: the text is not read (an English voice would garble it). */
export class NoVoiceError extends Error {}

export class WindowsEngine implements SpeechEngine {
  /** The last voice used for each language, and whether it matched that language. */
  readonly used = new Map<Lang, { voice: string; matched: boolean }>()
  private readonly speaker: Speaker
  private installed: Promise<string[]> | null = null

  constructor(speaker: Speaker) {
    this.speaker = speaker
  }

  /** Cultures of the enabled Windows voices; unknown (the helper could not list them) counts as "any". */
  private async cultures(): Promise<string[] | null> {
    const list = (this.speaker as Partial<Speaker>).voices
    if (!list) return null
    this.installed ??= list.call(this.speaker).then((voices) => voices.filter((v) => v.enabled).map((v) => v.culture.toLowerCase()))
    try {
      return await this.installed
    } catch {
      this.installed = null
      return null
    }
  }

  async speak(text: string, lang: Lang, settings: VoiceSettings, signal: AbortSignal): Promise<void> {
    if (lang !== 'en') {
      const cultures = await this.cultures()
      if (cultures && !cultures.some((c) => c.startsWith(lang))) throw new NoVoiceError(`no Windows voice for ${lang}`)
    }
    for (const piece of chunk(text, 1500)) {
      if (signal.aborted) return
      const { stopped, voice, matched } = await this.speaker.say(lang, piece, settings.rate, settings.volume)
      this.used.set(lang, { voice, matched })
      if (stopped) return
    }
  }
}

/**
 * Speaks one thing at a time: a new `speak` stops the current one. Falls back from Edge to
 * Windows voices when Edge fails, and reports why through `onNotice` (once per kind of problem).
 */
export class Narrator {
  private current: AbortController | null = null
  private readonly noticed = new Set<string>()
  private readonly speaker: Pick<Speaker, 'stop' | 'dispose'>
  private readonly edge: SpeechEngine
  private readonly windows: WindowsEngine
  private readonly onNotice: (message: string) => void
  private readonly local: { engine: SpeechEngine; available(): boolean } | null
  private readonly retryMs: number

  /**
   * `local`: the offline Spanish voice (Piper). `retryMs`: pause before the one retry of a failed
   * Edge request (a network blip must not turn into another voice).
   */
  constructor(
    speaker: Pick<Speaker, 'stop' | 'dispose'>,
    edge: SpeechEngine,
    windows: WindowsEngine,
    onNotice: (message: string) => void,
    local: { engine: SpeechEngine; available(): boolean } | null = null,
    retryMs = 700
  ) {
    this.speaker = speaker
    this.edge = edge
    this.windows = windows
    this.onNotice = onNotice
    this.local = local
    this.retryMs = retryMs
  }

  get speaking(): boolean {
    return this.current !== null
  }

  /** Resolves true when it read to the end, false when stopped or replaced. */
  async speak(text: string, lang: Lang, settings: VoiceSettings): Promise<boolean> {
    this.stop()
    const controller = new AbortController()
    this.current = controller
    try {
      if (settings.engine === 'edge') {
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            await this.edge.speak(text, lang, settings, controller.signal)
            return !controller.signal.aborted
          } catch (error) {
            if (controller.signal.aborted) return false
            if (attempt === 1) {
              await new Promise((resolve) => setTimeout(resolve, this.retryMs))
              if (controller.signal.aborted) return false
              continue
            }
            this.notice('edge', t(settings.ui ?? 'en', 'notice.edgeFailed', { error: (error as Error).message }))
          }
        }
      }
      // Offline: a local Spanish voice if installed, else a Windows voice of the language. Never
      // an English voice reading Spanish.
      if (lang === 'es' && this.local?.available()) {
        try {
          await this.local.engine.speak(text, lang, settings, controller.signal)
          return !controller.signal.aborted
        } catch (error) {
          if (controller.signal.aborted) return false
          this.notice('local', t(settings.ui ?? 'en', 'notice.localVoiceFailed', { error: (error as Error).message }))
        }
      }
      try {
        await this.windows.speak(text, lang, settings, controller.signal)
      } catch (error) {
        if (!(error instanceof NoVoiceError)) throw error
        this.notice('no-es', t(settings.ui ?? 'en', 'notice.noSpanishVoice'))
        return false
      }
      return !controller.signal.aborted
    } finally {
      if (this.current === controller) this.current = null
    }
  }

  stop(): void {
    if (!this.current) return
    this.current.abort()
    this.current = null
    this.speaker.stop()
  }

  /** Stops and deletes what the engines keep (deactivate). */
  dispose(): void {
    this.stop()
    // The helper first, so it lets go of the audio file it was playing; then the files.
    this.speaker.dispose()
    this.edge.dispose?.()
    this.local?.engine.dispose?.()
  }

  private notice(kind: string, message: string): void {
    if (this.noticed.has(kind)) return
    this.noticed.add(kind)
    this.onNotice(message)
  }
}
