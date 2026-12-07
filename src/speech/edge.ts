// SPDX-License-Identifier: LGPL-3.0-only
// Microsoft Edge neural voices ("Read aloud" service) over Node's built-in WebSocket.
// The socket handshake and framing are adapted from Read Aloud for Orca
// (https://github.com/shu-vro/orca-read-aloud, src/tts.ts, Copyright (c) 2026 Shirshen, MIT), a
// port of rany2/edge-tts (licensed LGPLv3). Out of caution this file stays under the GNU Lesser
// General Public License, version 3: licenses/LGPL-3.0.txt, licenses/GPL-3.0.txt and
// THIRD_PARTY_NOTICES.md. The rest of Walkie Talkie for Orca is MIT. This file was modified for Walkie Talkie for Orca
// on 2026-12-07 (a small adaptation of the socket code, tests and options). The Sec-MS-GEC token
// comes from ./gec.ts.
import { randomUUID } from 'node:crypto'
import { secMsGec } from './gec.ts'

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const GEC_VERSION = '2-143.0.3650.75'
const ENDPOINT = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1'
const HEADERS = {
  Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
  Pragma: 'no-cache',
  'Cache-Control': 'no-cache'
}

/** The part of a WebSocket this module uses; tests pass a fake. */
export type SocketLike = {
  binaryType: string
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: ((event: { code?: number; reason?: string }) => void) | null
  send(data: string): void
  close(): void
}
export type SocketFactory = (url: string, headers: Record<string, string>) => SocketLike

const defaultSocket: SocketFactory = (url, headers) =>
  // Node's WebSocket (undici) takes extra handshake headers as its second argument.
  new (WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => SocketLike)(url, { headers })

export class EdgeError extends Error {}

const id = () => randomUUID().replaceAll('-', '')

export function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c] as string)
}

/** SSML for one piece of text; `rate` in percent (0 = normal). */
export function ssml(text: string, voice: string, rate: number): string {
  const lang = /^([a-z]{2,3}-[A-Z]{2})/.exec(voice)?.[1] ?? 'en-US'
  const r = `${rate >= 0 ? '+' : ''}${Math.round(rate)}%`
  return (
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${lang}'>` +
    `<voice name='${escapeXml(voice)}'><prosody rate='${r}'>${escapeXml(text)}</prosody></voice></speak>`
  )
}

/** MP3 audio (24 kHz, 48 kbit/s mono) of `text` read by an Edge neural `voice`. */
export function synthesize(
  text: string,
  options: { voice: string; rate?: number; signal?: AbortSignal; timeoutMs?: number; socket?: SocketFactory; now?: number }
): Promise<Buffer> {
  const { voice, rate = 0, signal, timeoutMs = 20_000, socket = defaultSocket } = options
  const url = `${ENDPOINT}?TrustedClientToken=${TOKEN}&Sec-MS-GEC=${secMsGec(options.now)}&Sec-MS-GEC-Version=${GEC_VERSION}&ConnectionId=${id()}`
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let done = false
    let ws: SocketLike
    const finish = (error: Error | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try {
        ws.close()
      } catch {}
      if (error) reject(error)
      else if (!chunks.length) reject(new EdgeError('the Edge voice service sent no audio'))
      else resolve(Buffer.concat(chunks))
    }
    const onAbort = () => finish(new EdgeError('cancelled'))
    const timer = setTimeout(() => finish(new EdgeError('the Edge voice service did not answer in time')), timeoutMs)
    try {
      ws = socket(url, HEADERS)
    } catch (error) {
      clearTimeout(timer)
      reject(new EdgeError(`could not reach the Edge voice service: ${(error as Error).message}`))
      return
    }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => {
      ws.send(
        'Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n' +
          '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}'
      )
      ws.send(`X-RequestId:${id()}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n${ssml(text, voice, rate)}`)
    }
    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        if (event.data.includes('Path:turn.end')) finish(null)
        return
      }
      const buf = Buffer.from(event.data as ArrayBuffer)
      if (buf.length < 2) return
      const headerLength = buf.readUInt16BE(0)
      const header = buf.subarray(2, 2 + headerLength).toString('utf8')
      if (header.includes('Path:audio') && buf.length > 2 + headerLength) chunks.push(buf.subarray(2 + headerLength))
    }
    ws.onerror = () => finish(new EdgeError('the Edge voice service refused the connection or is offline'))
    ws.onclose = (event) => {
      if (!done) finish(chunks.length ? null : new EdgeError(`the Edge voice service closed the connection${event?.code ? ` (${event.code})` : ''}`))
    }
  })
}
