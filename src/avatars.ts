/**
 * The bots' avatars, the same pictures Orca shows. Orca keeps each bot in `~/.orca/bots/<dir>/`
 * with a `bot.json` (name, `avatar: "upload:<id>"`, `avatarColor`) and the uploaded picture as
 * `avatar.png`. This reads only those two files, of the bot asked for, and only plain files that
 * really live inside that folder (a link that points elsewhere is ignored); the bot's name is
 * only compared with the names in the `bot.json` files, never used as a path. The folder index is
 * kept for a short while so asking for eight pictures scans the folder once.
 * The folder of a bot of a paired server is on that server: its picture here is a copy the person
 * puts in `%LOCALAPPDATA%\walkie\avatars\<name>@<server>.png` (or jpg, jpeg, webp), read with the same care.
 */
import { open, readdir, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export type AvatarInfo = {
  /** The bot's own color in Orca (e.g. "#c9b8e8"), when it has one. */
  color: string | null
  /** The picture as a data URL; null when the bot has no uploaded picture. */
  image: string | null
}

const MAX_PICTURE = 6 * 1024 * 1024
const MAX_META = 64 * 1024
const PICTURES = ['avatar.png', 'avatar.jpg', 'avatar.jpeg', 'avatar.webp']
const COPIES = ['.png', '.jpg', '.jpeg', '.webp']
const HEX = /^#[0-9a-fA-F]{6}$/
const INDEX_TTL_MS = 30_000

type Entry = { dir: string; meta: Record<string, unknown> }
const indexes = new Map<string, { at: number; byName: Map<string, Entry> }>()

/** The person's copies of the pictures of bots on servers. */
export const copiesRoot = (): string | null => (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'walkie', 'avatars') : null)

/** Orca's folder of bots. */
export const botsRoot = (): string => path.join(os.homedir(), '.orca', 'bots')

function mimeOf(bytes: Buffer): string | null {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes.toString('latin1', 1, 4) === 'PNG') return 'image/png'
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes.length > 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

/** Reads a plain file of at most `max` bytes that lives inside `dir` (after resolving links), else null. */
async function readInside(dir: string, file: string, max: number): Promise<Buffer | null> {
  try {
    const full = path.join(dir, file)
    const [real, base] = await Promise.all([realpath(full), realpath(dir)])
    if (path.dirname(real).toLowerCase() !== base.toLowerCase()) return null
    const info = await stat(real)
    if (!info.isFile() || info.size > max) return null
    const handle = await open(real, 'r')
    try {
      // Never more than `max`, whatever the file grows to meanwhile.
      const buffer = Buffer.alloc(Math.min(info.size, max))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      return buffer.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/** bot.json name (lower case) -> folder and metadata, for every bot folder under `root`. */
async function indexOf(root: string): Promise<Map<string, Entry>> {
  const cached = indexes.get(root)
  if (cached && Date.now() - cached.at < INDEX_TTL_MS) return cached.byName
  const byName = new Map<string, Entry>()
  try {
    const dirs = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => path.join(root, d.name))
    for (const dir of dirs) {
      const raw = await readInside(dir, 'bot.json', MAX_META)
      if (!raw) continue
      try {
        const meta = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
        if (meta && typeof meta.name === 'string') byName.set(meta.name.toLowerCase(), { dir, meta })
      } catch {}
    }
  } catch {}
  indexes.set(root, { at: Date.now(), byName })
  return byName
}

/** Forgets the folder index (tests, or after the bots changed). */
export function forgetAvatarIndex(): void {
  indexes.clear()
}

/**
 * The bots Orca keeps on this computer, read from their folders (name and id from each `bot.json`):
 * a list that needs no Orca command, for when `orca bot list` is slow or does not answer. Whether a
 * bot is paused and what it is for are not in the folder; the command fills those in when it answers.
 */
export async function readLocalBots(root = botsRoot()): Promise<{ name: string; id: string; paused: boolean; specialty: string }[]> {
  indexes.delete(root)
  const found = [...(await indexOf(root)).values()]
  return found
    .map(({ meta }) => ({ name: String(meta.name), id: typeof meta.id === 'string' && meta.id ? meta.id : String(meta.name), paused: false, specialty: '' }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** The picture of the bot `name` of a paired server, which has these `servers` names (as shown, and as Orca addresses it). */
export async function readServerAvatar(name: string, servers: readonly string[], root = copiesRoot()): Promise<AvatarInfo> {
  const none = { color: null, image: null }
  if (!root) return none
  const files = await readdir(root).catch(() => [] as string[])
  for (const server of servers) {
    for (const ending of COPIES) {
      // Compared with the files there are: the names never make a path.
      const wanted = `${name}@${server}${ending}`.toLowerCase()
      const file = files.find((f) => f.toLowerCase() === wanted)
      const bytes = file ? await readInside(root, file, MAX_PICTURE) : null
      const mime = bytes ? mimeOf(bytes) : null
      if (bytes && mime) return { color: null, image: `data:${mime};base64,${bytes.toString('base64')}` }
    }
  }
  return none
}

/** The avatar of the bot called `name`; nothing found gives `{ color: null, image: null }`. */
export async function readAvatar(name: string, root = botsRoot()): Promise<AvatarInfo> {
  const found = (await indexOf(root)).get(name.toLowerCase())
  if (!found) return { color: null, image: null }
  const color = typeof found.meta.avatarColor === 'string' && HEX.test(found.meta.avatarColor) ? found.meta.avatarColor : null
  const uploaded = typeof found.meta.avatar === 'string' && found.meta.avatar.startsWith('upload:')
  if (!uploaded) return { color, image: null }
  for (const file of PICTURES) {
    const bytes = await readInside(found.dir, file, MAX_PICTURE)
    const mime = bytes ? mimeOf(bytes) : null
    if (bytes && mime) return { color, image: `data:${mime};base64,${bytes.toString('base64')}` }
  }
  return { color, image: null }
}
