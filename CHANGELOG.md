# Changelog

## 1.1.0

An overlay over other apps.

- With a game or another app in front, the open/close key (F13, the DualSense touchpad) shows the
  panel as an overlay on top of it, on a blurred and darkened picture of that screen. Pick a bot,
  talk, send, hear the answer and answer a bot's questions from there; the key, Esc or the close
  button return to the app. The picture is deleted when the overlay closes.
- New setting **Open key with another app in front** (overlay, or bring Orca forward as before).
- A game in true exclusive full screen cannot be drawn over; the key then brings Orca forward.
- Tried with Minecraft (window, borderless, F11 full screen). Edge is started so that it keeps
  painting while a game covers the screen, and the picture behind the card is a little lighter.

## 1.0.3

The step names in the panel are no longer clipped below the baseline (the "g" of Listening).

## 1.0.2

The interface is bilingual: English and Spanish.

- The panel, its buttons and help, the status bar, the plugin's messages and what it says by itself
  (voice samples, "no answer yet") follow Orca's language; a new setting, **Interface language**,
  forces one.
- Command titles and the settings page stay in English (Orca does not translate a plugin's manifest).
- Reasons of an error that come from Orca or Windows are shown as they arrive.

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
