/**
 * The voices a bot can have. Each option is a Spanish Edge neural voice paired with an English one
 * of the same gender for English answers, so a voice choice never makes an English voice read
 * Spanish: the language of the text picks the half of the pair. Every bot starts with a voice
 * picked from its name; the panel lets the person change it.
 */
import { t } from '../panel/i18n.ts'
import type { Lang } from './text.ts'

export type VoiceOption = {
  /** The Spanish Edge voice id; it identifies the option. */
  id: string
  /** Short name shown in the panel, e.g. "Elena · Argentina". */
  label: string
  gender: 'f' | 'm'
  /** The English voice used for English text. */
  en: string
}

export const VOICES: readonly VoiceOption[] = [
  { id: 'es-AR-ElenaNeural', label: 'Elena · Argentina', gender: 'f', en: 'en-US-AvaNeural' },
  { id: 'es-AR-TomasNeural', label: 'Tomás · Argentina', gender: 'm', en: 'en-US-AndrewNeural' },
  { id: 'es-MX-DaliaNeural', label: 'Dalia · México', gender: 'f', en: 'en-US-EmmaNeural' },
  { id: 'es-MX-JorgeNeural', label: 'Jorge · México', gender: 'm', en: 'en-US-BrianNeural' },
  { id: 'es-ES-ElviraNeural', label: 'Elvira · España', gender: 'f', en: 'en-US-JennyNeural' },
  { id: 'es-ES-AlvaroNeural', label: 'Álvaro · España', gender: 'm', en: 'en-US-ChristopherNeural' },
  { id: 'es-US-PalomaNeural', label: 'Paloma · EE. UU.', gender: 'f', en: 'en-US-AriaNeural' },
  { id: 'es-US-AlonsoNeural', label: 'Alonso · EE. UU.', gender: 'm', en: 'en-US-GuyNeural' },
  { id: 'es-UY-ValentinaNeural', label: 'Valentina · Uruguay', gender: 'f', en: 'en-US-MichelleNeural' },
  { id: 'es-UY-MateoNeural', label: 'Mateo · Uruguay', gender: 'm', en: 'en-US-EricNeural' },
  { id: 'es-CO-SalomeNeural', label: 'Salomé · Colombia', gender: 'f', en: 'en-US-AvaNeural' },
  { id: 'es-CO-GonzaloNeural', label: 'Gonzalo · Colombia', gender: 'm', en: 'en-US-AndrewNeural' },
  { id: 'es-CL-CatalinaNeural', label: 'Catalina · Chile', gender: 'f', en: 'en-US-EmmaNeural' },
  { id: 'es-CL-LorenzoNeural', label: 'Lorenzo · Chile', gender: 'm', en: 'en-US-BrianNeural' }
]

export const isVoice = (id: unknown): id is string => typeof id === 'string' && VOICES.some((v) => v.id === id)

/** The voice a bot starts with: one picked from its name, always the same for the same name. */
export function defaultVoiceFor(bot: string): string {
  let h = 0
  for (const ch of bot) h = (h * 31 + ch.codePointAt(0)!) % VOICES.length
  return VOICES[h].id
}

/** The bot's voice id: its saved choice if valid (`key`; else the one saved by its `name`), else its starting voice. */
export function voiceFor(key: string, chosen: Record<string, string>, name = key): string {
  const own = [chosen[key], chosen[name]].find(isVoice)
  return own ?? defaultVoiceFor(name)
}

/** The Edge voice for `lang` in the bot's voice pair. */
export function edgeVoice(voiceId: string, lang: Lang): string {
  const option = VOICES.find((v) => v.id === voiceId) ?? VOICES[0]
  return lang === 'es' ? option.id : option.en
}

/** What the bot says when its voice is tried out. */
export const sampleFor = (bot: string, lang: Lang): string => t(lang, 'say.sample', { bot })
