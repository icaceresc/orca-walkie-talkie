/**
 * One-time hand-over of settings from an earlier build: a JSON file at
 * `%LOCALAPPDATA%\walkie\import.json` (`{ v: 1, settings, storage: { selected, voices } }`) is read on
 * the first start of a fresh install (its own storage has no `selected`, no `journal` and no import
 * mark; an import that began and was interrupted resumes). Only known keys with valid values are taken; nothing is ever written back or deleted, and a
 * file that is missing, linked, larger than 64 KB or not version 1 is ignored. Orca-free: the worker
 * passes the I/O.
 */
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isVoice } from './voices.ts'

const BASE = process.env.LOCALAPPDATA
/** Only a fully qualified base (`C:\...`) is trusted; a missing or relative one means no import. */
export const IMPORT_FILE: string | undefined = BASE && /^[A-Za-z]:[\\/]/.test(BASE) ? join(BASE, 'walkie', 'import.json') : undefined
const MAX_BYTES = 64 * 1024
export const IMPORTED_KEY = 'imported'
/** Set before the first choice is written, so an interrupted import resumes whatever the install looks like. */
export const IMPORTING_KEY = 'importing'

const ENUMS: Record<string, readonly string[]> = {
  chat: ['home', 'dedicated'],
  dictation: ['local', 'windows'],
  dictationLanguage: ['auto', 'es', 'en'],
  engine: ['edge', 'windows'],
  padFeedback: ['both', 'vibration', 'light', 'off'],
  padIntensity: ['soft', 'medium', 'strong']
}
const BOOLS = ['autoRead', 'spokenHint'] as const
const RANGES: Record<string, [number, number]> = { rate: [-50, 100], volume: [0, 100] }

const isBotName = (name: unknown): name is string => typeof name === 'string' && name.trim() !== '' && name.length <= 80 && !/[\u0000-\u001f]/.test(name)

export type Imported = { settings: Record<string, string | number | boolean>; selected: string | null; voices: Record<string, string> }

/** The valid part of an import file's JSON; null when it is not one. */
export function parseImport(raw: unknown): Imported | null {
  if (!raw || typeof raw !== 'object') return null
  const { v, settings, storage } = raw as { v?: unknown; settings?: unknown; storage?: unknown }
  if (v !== 1) return null
  const out: Imported = { settings: {}, selected: null, voices: {} }
  const all = (settings && typeof settings === 'object' ? settings : {}) as Record<string, unknown>
  for (const [key, allowed] of Object.entries(ENUMS)) {
    const value = all[key]
    if (typeof value === 'string' && allowed.includes(value)) out.settings[key] = value
  }
  for (const key of BOOLS) if (typeof all[key] === 'boolean') out.settings[key] = all[key] as boolean
  for (const [key, [lo, hi]] of Object.entries(RANGES)) {
    const value = all[key]
    if (typeof value === 'number' && Number.isInteger(value) && value >= lo && value <= hi) out.settings[key] = value
  }
  const kept = (storage && typeof storage === 'object' ? storage : {}) as { selected?: unknown; voices?: unknown }
  if (isBotName(kept.selected)) out.selected = kept.selected
  if (kept.voices && typeof kept.voices === 'object' && !Array.isArray(kept.voices)) {
    for (const [bot, voice] of Object.entries(kept.voices as Record<string, unknown>)) if (isBotName(bot) && isVoice(voice)) out.voices[bot] = voice
  }
  return out
}

const hasKeys = (value: unknown): boolean => !!value && typeof value === 'object' && Object.keys(value).length > 0

export type ImportIo = {
  readFile?: (path: string) => Promise<string>
  getStorage: (key: string) => Promise<unknown>
  setStorage: (key: string, value: unknown) => Promise<void>
  setSetting: (key: string, value: string | number | boolean) => Promise<void>
  log: (message: string) => void
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** Reads a small ordinary file (no link on the file or above it) through one open handle: what is checked is what is read. */
async function readSmallFile(path: string): Promise<string> {
  const info0 = await lstat(path)
  if (!info0.isFile() || info0.isSymbolicLink()) throw new Error('not an ordinary file')
  const dir = dirname(path)
  if (!same(await realpath(dir), dir) || !same(await realpath(path), join(dir, basename(path)))) throw new Error('the path goes through a link')
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_BYTES) throw new Error('not a small regular file')
    const buffer = Buffer.alloc(MAX_BYTES + 1)
    const { bytesRead } = await handle.read(buffer, 0, MAX_BYTES + 1, 0)
    if (bytesRead > MAX_BYTES) throw new Error('file grew past the limit')
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

/** Imports the file into a fresh install, once; returns how many settings were taken (0 when nothing to do). */
export async function importOnce(file: string, io: ImportIo): Promise<number> {
  try {
    if ((await io.getStorage(IMPORTED_KEY)) === true) return 0
    const resuming = (await io.getStorage(IMPORTING_KEY)) === true
    if (!resuming && ((await io.getStorage('selected')) || hasKeys(await io.getStorage('journal')))) return 0
    let text: string
    try {
      text = await (io.readFile ?? readSmallFile)(file)
    } catch {
      return 0 // no file: a fresh install
    }
    const found = parseImport(JSON.parse(text))
    if (!found) {
      io.log('import file ignored: not a version 1 file')
      return 0
    }
    if (!resuming) await io.setStorage(IMPORTING_KEY, true)
    let taken = 0
    for (const [key, value] of Object.entries(found.settings)) {
      await io.setSetting(key, value)
      taken++
    }
    // Any failure from here on leaves `importing` set: the next start resumes (and overwrites) the same import.
    if (Object.keys(found.voices).length) await io.setStorage('voices', found.voices)
    if (found.selected) await io.setStorage('selected', found.selected)
    await io.setStorage(IMPORTED_KEY, true)
    io.log(`imported ${taken} settings, ${Object.keys(found.voices).length} voices`)
    return taken
  } catch (error) {
    io.log(`import failed: ${(error as Error).message}`)
    return 0
  }
}
