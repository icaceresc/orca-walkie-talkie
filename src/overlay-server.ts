/**
 * The overlay's page server: the same panel (panel/index.html and its modules) that Orca shows in
 * its sidebar, served to a browser window the overlay opens over other apps. It listens on
 * 127.0.0.1 only, on a random port, under a random token in every path, and lives only while the
 * overlay is open.
 *
 * - `GET /<token>/` is panel/index.html with the overlay's shim and style added; `GET /<token>/<file>`
 *   is another file of panel/ (TypeScript with its types stripped, which is all the panel needs).
 * - `GET /<token>/backdrop.png` is the picture of the screen taken when the overlay opened.
 * - `GET /<token>/events` is a Server-Sent Events stream of what the worker posts to panels.
 * - `POST /<token>/req/<name>` runs the panel request `<name>` and answers `{ output }` or `{ error }`.
 * No Orca imports: the worker hands in the handlers.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type RequestHandler = (input: unknown) => unknown | Promise<unknown>

export type OverlayServerOptions = {
  /** The panel's own requests by name (the same ones Orca's panel reaches). */
  handlers: ReadonlyMap<string, RequestHandler>
  /** The window title the helper finds the window by; set into the page. */
  title: string
  /** Orca's UI language, so the panel starts in it. */
  locale: string
  /** The picture of the screen behind the overlay (a PNG file), if one was taken. */
  backdrop?: string | null
  /** Folder of the panel files; the plugin's own `panel/` by default. */
  root?: string
  log?: (message: string) => void
}

/** Files of panel/ the page may load: plain names, never a path. */
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:ts|js|css|html|svg)$/
const MAX_BODY = 256 * 1024
const HEARTBEAT_MS = 15_000

export const PANEL_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'panel')

const TYPES: Record<string, string> = {
  '.ts': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml'
}

/** What a page may load: itself, its own data, and nothing from the network. */
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

export class OverlayServer {
  readonly token = randomBytes(24).toString('base64url')
  private readonly options: OverlayServerOptions
  private readonly root: string
  private server: http.Server | null = null
  private port = 0
  private readonly streams = new Set<http.ServerResponse>()
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private backdrop: string | null

  constructor(options: OverlayServerOptions) {
    this.options = options
    this.root = options.root ?? PANEL_ROOT
    this.backdrop = options.backdrop ?? null
  }

  get listening(): boolean {
    return this.server !== null
  }

  /** The address the window opens. */
  get url(): string {
    return `http://127.0.0.1:${this.port}/${this.token}/`
  }

  setBackdrop(file: string | null): void {
    this.backdrop = file
  }

  /** Starts listening on a free port of 127.0.0.1. */
  async start(): Promise<void> {
    if (this.server) return
    const server = http.createServer((req, res) => void this.handle(req, res))
    server.keepAliveTimeout = 5_000
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.server = server
    this.port = (server.address() as AddressInfo).port
    this.heartbeat = setInterval(() => this.write(': keep-alive\n\n'), HEARTBEAT_MS)
    this.heartbeat.unref?.()
  }

  /** What the worker posts to panels, sent to every open page. */
  broadcast(event: string, payload: unknown): void {
    this.write(`event: ${event.replace(/[^\w.-]/g, '')}\ndata: ${JSON.stringify(payload ?? null)}\n\n`)
  }

  /** Whether a page is listening (the window loaded and connected). */
  get clients(): number {
    return this.streams.size
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    for (const stream of this.streams) stream.end()
    this.streams.clear()
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  private write(chunk: string): void {
    for (const stream of this.streams) {
      try {
        stream.write(chunk)
      } catch {
        this.streams.delete(stream)
      }
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      // Only the page's own origin: a different Host (DNS rebinding) or Origin is refused.
      const host = req.headers.host ?? ''
      if (host !== `127.0.0.1:${this.port}`) return this.fail(res, 421, 'wrong host')
      const origin = req.headers.origin
      if (origin && origin !== `http://127.0.0.1:${this.port}`) return this.fail(res, 403, 'wrong origin')
      const url = new URL(req.url ?? '/', `http://${host}`)
      const prefix = `/${this.token}/`
      if (!url.pathname.startsWith(prefix)) return this.fail(res, 404, 'not found')
      const rest = url.pathname.slice(prefix.length)
      if (req.method === 'POST' && rest.startsWith('req/')) return await this.request(req, res, rest.slice(4))
      if (req.method !== 'GET') return this.fail(res, 405, 'method not allowed')
      if (rest === 'events') return this.events(res)
      if (rest === 'backdrop.png') return await this.sendBackdrop(res)
      return await this.sendFile(res, rest === '' ? 'index.html' : rest)
    } catch (error) {
      this.options.log?.(`overlay server: ${(error as Error).message}`)
      if (!res.headersSent) this.fail(res, 500, 'error')
      else res.end()
    }
  }

  private fail(res: http.ServerResponse, status: number, message: string): void {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(message)
  }

  private headers(type: string): http.OutgoingHttpHeaders {
    return {
      'content-type': type,
      'cache-control': 'no-store',
      'content-security-policy': CSP,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer'
    }
  }

  private events(res: http.ServerResponse): void {
    res.writeHead(200, { ...this.headers('text/event-stream'), connection: 'keep-alive' })
    res.write(': connected\n\n')
    this.streams.add(res)
    res.on('close', () => this.streams.delete(res))
  }

  private async sendBackdrop(res: http.ServerResponse): Promise<void> {
    if (!this.backdrop) return this.fail(res, 404, 'no backdrop')
    const bytes = await readFile(this.backdrop)
    res.writeHead(200, this.headers('image/png'))
    res.end(bytes)
  }

  private async sendFile(res: http.ServerResponse, name: string): Promise<void> {
    if (!FILE.test(name)) return this.fail(res, 404, 'not found')
    const ext = path.extname(name)
    let text: string
    try {
      text = await readFile(path.join(this.root, name), 'utf8')
    } catch {
      return this.fail(res, 404, 'not found')
    }
    if (ext === '.ts') text = stripTypeScriptTypes(text)
    if (name === 'index.html') text = this.page(text)
    res.writeHead(200, this.headers(TYPES[ext] ?? 'application/octet-stream'))
    res.end(text)
  }

  /** The panel's page with the overlay's pieces: its title, shim and style, and `overlay` on <html>. */
  page(html: string): string {
    const title = escapeHtml(this.options.title)
    const locale = escapeHtml(this.options.locale)
    return html
      .replace(/<html\b([^>]*)>/, `<html$1 data-overlay="true" data-locale="${locale}">`)
      .replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`)
      .replace('</head>', '    <link rel="stylesheet" href="./overlay.css" />\n    <script src="./overlay-shim.js"></script>\n  </head>')
      .replace('<div class="backdrop" aria-hidden="true">', '<div class="screen-backdrop" aria-hidden="true"></div>\n    <div class="backdrop" aria-hidden="true">')
  }

  private async request(req: http.IncomingMessage, res: http.ServerResponse, name: string): Promise<void> {
    const handler = /^[\w.]+$/.test(name) ? this.options.handlers.get(name) : undefined
    if (!handler) return this.fail(res, 404, 'unknown request')
    if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return this.fail(res, 415, 'JSON only')
    let size = 0
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > MAX_BODY) return this.fail(res, 413, 'too large')
      chunks.push(chunk as Buffer)
    }
    let input: unknown
    try {
      const text = Buffer.concat(chunks).toString('utf8')
      input = text ? (JSON.parse(text) as { input?: unknown }).input : undefined
    } catch {
      return this.fail(res, 400, 'bad JSON')
    }
    let body: { output: unknown } | { error: string }
    try {
      body = { output: (await handler(input)) ?? null }
    } catch (error) {
      body = { error: (error as Error).message }
    }
    res.writeHead(200, this.headers('application/json; charset=utf-8'))
    res.end(JSON.stringify(body))
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}
