# Walkie Talkie for Orca 1.0

Objective: publish the plugin as open source (id `walkie`), version
1.0.0 (released as "Orca Walkie") and 1.0.1 (renamed), listed in Orca's community catalog.

status: completed
commits: authorized

- [x] Rename the product everywhere (id, settings folder, helper, README, scripts): tsc 0, 188 unit tests pass
- [x] One-time import of an earlier build's settings (`src/importer.ts`, fresh installs only): unit tests
- [x] README in English and Spanish, MIT licence (plus LGPL-3.0-only for two files), notices (the two edge-tts derived files stay LGPL-3.0-only): `LICENSE`, `licenses/`, `THIRD_PARTY_NOTICES.md`
- [x] Audit before publishing, three passes by a separate reviewer (secrets, personal data, binaries, catalog rules): findings fixed
- [x] `orca plugin test`, `validate` and `check` pass; the plugin ran locally with its own id
- [x] Renamed to "Walkie Talkie for Orca" in 1.0.1 (the catalog reserves display names that start with "Orca"): repo `orca-walkie-talkie`, tag `v1.0.1`
- [x] 1.0.2: bilingual interface (English and Spanish, follows Orca's language, setting `language` forces one): `panel/i18n.ts`, `test/unit/i18n.test.ts`, 199 unit tests
- [x] 1.1.0: overlay over other apps (blurred picture of the screen, the panel in a kiosk Edge window, keys and DualSense act while it is open): `src/overlay.ts`, `src/overlay-server.ts`, `panel/overlay-shim.js`, `panel/overlay.css`, 220+ tests; tried live over Minecraft (window, borderless, F11 full screen) and a plain window: open, talk, switch bot, cancel, Esc and F13 close, focus back to the game
- [x] 1.2.0: questions with the D-pad (change question, move between options, Cross chooses), several options (`--multi`: Cross ticks, Triangle confirms), voice answer routed to the question, the game does not hear the pad while the overlay is open (`src/padlock.ts`, HidHide, setting `overlayPadLock`), final logo (`panel/logo*.svg`, `assets/`): `test/unit/padlock.test.ts` and more, 234 unit tests; tried live: a real two-question card (one multiple) shows the counter, the ticks and Confirm, and the answer reached the bot (Orca keeps the item in Needs you); the panel stops its visibility pings when hidden (the D-pad then does nothing); the pad lock hides the virtual pad only while the overlay is open for a program that opens the pad afterwards, not for one that already held it open; not tried: the physical D-pad, Minecraft with the lock
- [x] 1.2.1: the logo is the HD vector everywhere (panel and overlay corner mark, `assets/icon.png`, READMEs); the 32 px pixel-grid copy `panel/logo-32.svg` is removed and `test/unit/logo.test.ts` guards it. Released as v1.2.1; `local.walkie` 1.2.1 running; 235 unit tests, 19 plugin test files, validate and check ok.
- [x] 1.2.2: the worker is ready at once (the bot list loads in the background, retried every 15 s): `orca bot list` took over a minute, Orca killed the worker three times and marked the plugin errored. Item 206. Unit and plugin tests, validate, check.
- [x] 1.2.3: a vanished reply mailbox (`terminal_not_found` / `terminal_handle_stale` while a question waits) is replaced and its questions are asked again from the new one (at most twice): `src/mailbox.ts`, `test/unit/mailbox.test.ts`.
- [x] 1.2.4: a long wait ends quietly (6 h, no "No answer" error): `ANSWER_TIMEOUT_MS`, `expired(..., quiet)`.
- [x] 1.2.5: every bot's open questions are read (round robin, two per poll), the bot list is refreshed every five minutes, and the last known bots and questions are saved so a slow Orca does not leave the panel empty.
- [x] 1.2.6: the pad lock is off by default and, when on, hides only a pad that hangs off DSX's ViGEm virtual hub (`viGEmConfirm`, checked live: the virtual pad is confirmed, a DualSense and an unknown path are not); a real Xbox 360 pad has the same ids and is never hidden.
- [x] 1.2.7: the bots are read from `~/.orca/bots/*/bot.json` at start (`readLocalBots`), kept as last known, and `bot list` only updates them; the panel is told the bots at once and re-asks while it has none. Cause measured by Punky: `orca bot list` takes 60 s because a paired server (ws://127.0.0.1:62083) does not answer; that is Orca configuration, not touched.
- [x] Single initial commit tagged `v1.0.0`, GitHub release, topic `orca-plugin` (the catalog lists a public repo that has the topic and a `vX.Y.Z` tag, no form)

The catalog listing itself is automatic and outside this plan: check
https://orca.dev/plugins/icaceresc/orca-walkie-talkie for its status.
