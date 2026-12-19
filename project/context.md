# Walkie Talkie for Orca: context

Orca plugin (trusted-worker + HTML panel, TypeScript, no build step) to talk to Orca Bots with your
voice: pick a bot, dictate with local Whisper, send, hear the answer read aloud; from the keyboard
(F13-F19) or a DualSense. Windows only. MIT (two files derived from edge-tts are LGPL-3.0-only), public at https://github.com/icacerescai/orca-walkie-talkie.

Where things are: `src/core.ts` (cycle logic, no Orca imports), `src/worker.ts` (Orca adapter),
`panel/` (HTML panel), `scripts/` (installers and the DualSense helper source), `test/`.
Checks: `orca plugin types .` once, then `npx tsc -p .`, `npm test`, `orca plugin test .`,
`orca plugin validate .`, `orca plugin check .`.

active_plan: none
