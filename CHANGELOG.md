# Changelog

## 1.0.1

Renamed to Walkie Talkie for Orca (the catalog reserves display names that start with "Orca"); the
repository is now `icaceresc/orca-walkie-talkie`. The id (`walkie`) and your settings do not change.

## 1.0.0

First public release.

- Pick a bot, talk, send and hear the answer read aloud, from the keyboard (F13-F19) or a DualSense.
- Local Whisper (large-v3-turbo, Spanish and English) turns your voice into text on your PC.
- One step at a time in the panel (Escuchando, Transcribiendo, Pensando, Hablando) with one colour
  per step, the same on the controller's light.
- A voice per bot, Edge neural voices with offline fallbacks, answers to a bot's questions with Cross.
- Direct DualSense input over HID with vibration and light feedback (optional helper, built by
  `scripts\install-pad.ps1`).
- Whisper loop guard, vibration strength setting, Circle that names its action.
