// Focus mode's look and sound: bot colors and initials, Spanish status lines, short Web Audio
// chimes and a microphone level meter (only if Orca lets the panel open the microphone; the
// rings pulse on their own otherwise).
import type { WalkieState } from '../src/protocol.ts'

/** The hue (0-359) of a "#rrggbb" color, or null when it is not one (grays have none worth using). */
export function hueOfHex(hex: string | null): number | null {
  const m = hex ? /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex) : null
  if (!m) return null
  const [r, g, b] = [m[1], m[2], m[3]].map((x) => parseInt(x, 16) / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  if (d < 0.08) return null
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return Math.round((h * 60 + 360) % 360)
}

/** The picture scaled to `size` px square (cover) as a small data URL; null if it cannot be drawn. */
export async function scalePicture(dataUrl: string, size = 256): Promise<string | null> {
  try {
    const img = new Image()
    img.src = dataUrl
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const side = Math.min(img.naturalWidth, img.naturalHeight)
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size)
    return canvas.toDataURL('image/webp', 0.92)
  } catch {
    return null
  }
}

/** A stable hue (0-359) per bot name. */
export function hueFor(name: string): number {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) % 360
  return h
}

/** The bot's first letter or emoji, upper case. */
export function initialOf(name: string): string {
  const first = Array.from(name.trim())[0] ?? '·'
  return first.toLocaleUpperCase('es')
}

/** One short plain Spanish line for what the selected bot is doing. */
export function spanishStatus(s: WalkieState, listening: boolean): string {
  const bot = s.selected
  if (listening) return 'Escuchando… hablá ahora'
  if (!bot) return s.bots.length ? 'Elegí un bot con L1 / R1' : 'Creá un bot en Orca'
  switch (s.status) {
    case 'sending':
      return `Enviando a ${bot}`
    case 'waiting':
      return `${bot} está pensando`
    case 'speaking':
      return `${bot} está hablando · △ calla`
    case 'error':
      return `Algo salió mal: ${s.detail}`
    default:
      if (s.ask) return `${bot} espera tu decisión`
      return s.answer ? 'Listo · □ hablar · △ escuchar' : 'Listo · □ para hablar'
  }
}

export type Chime = 'open' | 'listen' | 'sent' | 'answer' | 'switch' | 'cancel'

const NOTES: Record<Chime, number[]> = {
  open: [523.25, 783.99],
  listen: [659.25, 987.77],
  sent: [783.99, 1046.5, 1318.5],
  answer: [880, 1174.66],
  switch: [1046.5],
  cancel: [659.25, 392]
}

let ctx: AudioContext | null = null

/** A short, soft sound; silent if audio is unavailable. */
export function chime(kind: Chime): void {
  try {
    ctx ??= new AudioContext()
    if (ctx.state === 'suspended') void ctx.resume()
    const t0 = ctx.currentTime + 0.01
    const step = kind === 'switch' ? 0 : 0.09
    NOTES[kind].forEach((freq, i) => {
      const osc = ctx!.createOscillator()
      const gain = ctx!.createGain()
      osc.type = 'sine'
      osc.frequency.value = freq
      const start = t0 + i * step
      const peak = kind === 'switch' ? 0.05 : 0.09
      gain.gain.setValueAtTime(0, start)
      gain.gain.linearRampToValueAtTime(peak, start + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + (kind === 'switch' ? 0.12 : 0.35))
      osc.connect(gain).connect(ctx!.destination)
      osc.start(start)
      osc.stop(start + 0.4)
    })
  } catch {
    // No sound: the screen still shows the state.
  }
}

/** Reads the default microphone's level (0..1) while listening; gives up quietly if refused. */
export class MicMeter {
  private stream: MediaStream | null = null
  private frame = 0
  private refused = false
  private token = 0

  constructor(private readonly onLevel: (level: number) => void) {}

  async start(): Promise<void> {
    if (this.refused || this.stream || !navigator.mediaDevices?.getUserMedia) return
    const token = ++this.token
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false } })
      if (token !== this.token) {
        for (const t of stream.getTracks()) t.stop()
        return
      }
      this.stream = stream
      ctx ??= new AudioContext()
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      source.connect(analyser)
      const data = new Uint8Array(analyser.fftSize)
      let smooth = 0
      const tick = () => {
        analyser.getByteTimeDomainData(data)
        let sum = 0
        for (const v of data) sum += ((v - 128) / 128) ** 2
        const rms = Math.sqrt(sum / data.length)
        smooth = smooth * 0.72 + Math.min(1, rms * 6) * 0.28
        this.onLevel(smooth)
        this.frame = requestAnimationFrame(tick)
      }
      tick()
    } catch {
      this.refused = true
    }
  }

  stop(): void {
    this.token++
    cancelAnimationFrame(this.frame)
    for (const t of this.stream?.getTracks() ?? []) t.stop()
    this.stream = null
    this.onLevel(0)
  }
}
