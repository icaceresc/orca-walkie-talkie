/**
 * The overlay: the panel in a window over whatever is in front (a game, say), the picture of that
 * screen blurred and darkened behind it. Orca-free: the worker hands in the ports.
 *
 * Opening: a picture of the monitor the front window is on (the helper that got the hotkey takes
 * it, so it is the screen as it was), the page server (src/overlay-server.ts), a browser window
 * on its address, then the helper puts that window on top and in front. Closing: the server
 * stops, the browser process the overlay started is stopped by its own PID, the picture is
 * deleted and the window that was in front gets focus back. The browser uses its own profile
 * folder, never the person's.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { OverlayServer, type OverlayServerOptions, type RequestHandler } from './overlay-server.ts'
import type { ScreenBounds } from './hotkey.ts'

/** What the overlay needs from the helper that owns the hotkey. */
export type OverlayHelper = {
  capture(hwnd: string, file: string): Promise<ScreenBounds | null>
  place(marker: string): Promise<boolean>
  front(hwnd: string): Promise<boolean>
}

export type BrowserProcess = {
  readonly pid: number | undefined
  onExit(listener: () => void): void
  /** Stops this process and the ones it started, and nothing else. */
  kill(): void
}

export type ServerPort = {
  readonly url: string
  readonly clients: number
  start(): Promise<void>
  stop(): Promise<void>
  broadcast(event: string, payload: unknown): void
  setBackdrop(file: string | null): void
}

export type OverlayDeps = {
  helper: OverlayHelper
  /** The panel's requests by name, shared with Orca's panel. */
  handlers: ReadonlyMap<string, RequestHandler>
  /** Where the overlay keeps its picture and the browser's profile; made if missing. */
  dir: string
  locale: () => string
  log?: (message: string) => void
  /** Told when the overlay is gone (closed by a key, the window or the server), with the window to give focus back to. */
  onClosed?: (previous: string | null) => void
  makeServer?: (options: OverlayServerOptions) => ServerPort
  launch?: (url: string, profile: string, bounds: ScreenBounds | null) => BrowserProcess | null
  /** Waits before the next try (tests pass an instant one). */
  sleep?: (ms: number) => Promise<void>
  /** How long the page and the window get to appear. */
  readyMs?: number
}

export type OpenResult = 'opened' | 'already' | 'busy' | 'failed'

const BROWSERS = [
  ['ProgramFiles(x86)', 'Microsoft/Edge/Application/msedge.exe'],
  ['ProgramFiles', 'Microsoft/Edge/Application/msedge.exe'],
  ['ProgramFiles', 'Google/Chrome/Application/chrome.exe'],
  ['ProgramFiles(x86)', 'Google/Chrome/Application/chrome.exe'],
  ['LOCALAPPDATA', 'Google/Chrome/Application/chrome.exe']
] as const

/** The worker's environment with the usual Program Files folders filled in when it does not carry them. */
function browserEnv(): NodeJS.ProcessEnv {
  return { ProgramFiles: 'C:/Program Files', 'ProgramFiles(x86)': 'C:/Program Files (x86)', ...process.env }
}

/** The browser the overlay uses: Edge (always there on Windows 11), else Chrome; null when neither is. */
export function findBrowser(env: NodeJS.ProcessEnv = browserEnv(), exists: (file: string) => boolean = existsSync): string | null {
  const lower = new Map(Object.entries(env).map(([key, value]) => [key.toLowerCase(), value]))
  for (const [variable, rest] of BROWSERS) {
    const root = env[variable] ?? lower.get(variable.toLowerCase())
    if (!root) continue
    const file = path.win32.join(root, ...rest.split('/'))
    if (exists(file)) return file
  }
  return null
}

/** The browser's arguments: its own profile, no first-run or sync, a full-screen window on the monitor. */
export function browserArgs(url: string, profile: string, bounds: ScreenBounds | null): string[] {
  return [
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    '--disable-infobars',
    // Without these Edge treats the window as hidden behind the game and never paints it.
    '--disable-features=Translate,msEdgeSidebarV2,msUndersideButton,msShoreline,CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--autoplay-policy=no-user-gesture-required',
    ...(bounds ? [`--window-position=${bounds.x + 40},${bounds.y + 40}`] : []),
    '--kiosk',
    '--edge-kiosk-type=fullscreen',
    url
  ]
}

const launchBrowser = (url: string, profile: string, bounds: ScreenBounds | null): BrowserProcess | null => {
  const exe = findBrowser()
  if (!exe) return null
  const child = spawn(exe, browserArgs(url, profile, bounds), { stdio: 'ignore', windowsHide: false })
  return {
    pid: child.pid,
    onExit: (listener) => void child.once('exit', listener),
    kill: () => {
      if (child.pid === undefined) return
      // The whole tree of the process this overlay started, by its PID; nothing selected by name.
      try {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).unref()
      } catch {
        try {
          child.kill()
        } catch {}
      }
    }
  }
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export class Overlay {
  private readonly deps: OverlayDeps
  private readonly log: (message: string) => void
  private readonly sleep: (ms: number) => Promise<void>
  private server: ServerPort | null = null
  private browser: BrowserProcess | null = null
  private previous: string | null = null
  private picture: string | null = null
  private state: 'closed' | 'opening' | 'open' | 'closing' = 'closed'
  private generation = 0

  constructor(deps: OverlayDeps) {
    this.deps = deps
    this.log = deps.log ?? (() => {})
    this.sleep = deps.sleep ?? realSleep
  }

  get isOpen(): boolean {
    return this.state === 'open' || this.state === 'opening'
  }

  /** What the worker posts to panels also goes to the overlay's page. */
  broadcast(event: string, payload: unknown): void {
    this.server?.broadcast(event, payload)
  }

  /** Opens the overlay over the window `foreground` (a window handle in decimal). */
  async open(foreground: string): Promise<OpenResult> {
    if (this.state === 'open') return 'already'
    if (this.state !== 'closed') return 'busy'
    this.state = 'opening'
    const mine = ++this.generation
    const marker = `WalkieOverlay${randomBytes(4).toString('hex')}`
    const id = marker.slice(-8)
    try {
      mkdirSync(path.join(this.deps.dir, 'profile'), { recursive: true })
      const file = path.join(this.deps.dir, `backdrop-${id}.png`)
      const bounds = await this.deps.helper.capture(foreground, file).catch(() => null)
      this.picture = bounds ? file : null
      if (!bounds) this.log('overlay: no picture of the screen; the backdrop is plain')
      this.previous = foreground !== '0' ? foreground : null
      const makeServer = this.deps.makeServer ?? ((options: OverlayServerOptions) => new OverlayServer(options) as unknown as ServerPort)
      const server = makeServer({ handlers: this.deps.handlers, title: marker, locale: this.deps.locale(), backdrop: this.picture, log: this.log })
      this.server = server
      await server.start()
      const launch = this.deps.launch ?? launchBrowser
      const browser = launch(server.url, path.join(this.deps.dir, 'profile'), bounds)
      if (!browser) {
        this.log('overlay: neither Edge nor Chrome was found')
        await this.teardown(mine, false)
        return 'failed'
      }
      this.browser = browser
      browser.onExit(() => {
        if (this.browser === browser && this.generation === mine && this.state !== 'closing') {
          this.log('overlay: the window was closed')
          void this.close()
        }
      })
      // The page connects (its events stream), the window exists: then it goes on top.
      const ready = await this.waitFor(async () => server.clients > 0, mine)
      const placed = ready && (await this.waitFor(() => this.deps.helper.place(marker), mine))
      if (this.generation !== mine || this.state !== 'opening') return 'busy'
      if (!ready || !placed) {
        this.log(`overlay: ${!ready ? 'the page never connected' : 'the window could not be put in front'}`)
        await this.teardown(mine, true)
        return 'failed'
      }
      this.state = 'open'
      this.log(`overlay: open over window ${foreground}`)
      return 'opened'
    } catch (error) {
      this.log(`overlay: could not open: ${(error as Error).message}`)
      await this.teardown(mine, true)
      return 'failed'
    }
  }

  /** Closes the overlay and gives focus back to the window it opened over. */
  async close(): Promise<boolean> {
    if (this.state === 'closed' || this.state === 'closing') return false
    const mine = this.generation
    const previous = this.previous
    this.log('overlay: closing')
    await this.teardown(mine, true)
    this.deps.onClosed?.(previous)
    return true
  }

  /** Stops everything the overlay started; `restore` gives focus back afterwards. */
  private async teardown(mine: number, restore: boolean): Promise<void> {
    if (this.generation !== mine && this.state === 'closed') return
    this.state = 'closing'
    const server = this.server
    const browser = this.browser
    const picture = this.picture
    const previous = this.previous
    this.server = null
    this.browser = null
    this.picture = null
    this.previous = null
    this.generation++
    try {
      browser?.kill()
    } catch (error) {
      this.log(`overlay: the window did not stop: ${(error as Error).message}`)
    }
    await server?.stop().catch(() => {})
    if (picture) {
      try {
        rmSync(picture, { force: true })
      } catch {}
    }
    if (restore && previous) await this.deps.helper.front(previous).catch(() => false)
    this.state = 'closed'
  }

  /** Tries `check` until it says yes, for at most `readyMs`; stops early when the overlay was closed meanwhile. */
  private async waitFor(check: () => Promise<boolean>, mine: number): Promise<boolean> {
    const until = Date.now() + (this.deps.readyMs ?? 8_000)
    for (;;) {
      if (this.generation !== mine || this.state !== 'opening') return false
      if (await check().catch(() => false)) return true
      if (Date.now() >= until) return false
      await this.sleep(150)
    }
  }
}
