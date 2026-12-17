# Changelog

## 1.3.0

The whole conversation from the controller, with no keyboard. It needs Orca 1.4.311 or newer. The DualSense helper did not change: there is nothing to reinstall, and going back to 1.2.7 works with the same one.

- **The panel shows what the bot says, word for word.** Your words go straight into the bot's chat as a message of yours, with nothing added, and the panel shows the last text the bot wrote in that chat, whole, with its format (headings, lists, tables, code; never HTML, and a link shows where it goes). The setting that asked bots for a short answer is gone.
- **Each chat shows its own last text**, also one you never spoke to from here: it is read when the panel opens and when you change bot or chat, and it stays up to date while you look at it. While it is read the panel says so and never shows the text of another chat. Changing chat says its title; Triangle reads its text. An answer you wait for from another chat still arrives, and says which one it is from.
- **Your answer to a question goes straight into the chat that asked it**, as a message of yours, and what you see and hear is what the bot writes there. It goes by mail only if that chat is closed or Orca does not list it. Once answered, the question does not come back while the bot leaves its item as it was.
- **The whole text is read aloud**, however long. Triangle silences it; Triangle again starts it over.
- A bot that ends without writing anything is reported, and so is a message that can no longer be followed (its chat was replaced, or you took it out of the queue in Orca).
- **Presses are safe.** A press only answers the question on screen: with the panel closed, or when the question changed or has just appeared, it answers nothing. The same press arriving as a button and as a key acts once, also when it is held.
- **Circle held** (0.6 s) says no to the question on screen, with its own vibration and colour. A short press never does.
- **Options held** (0.6 s) stops an agent that runs in a terminal. Orca gives plugins no way to stop a bot chat, so its agent is asked to stop and wait, in the language of the chat. The panel says "I asked it to stop", and that it stopped only once Orca shows it.
- After an answer the next question shows at once, with its place ("1 of 3 pending").
- **L2 and R2** change the chat of the bot. Its title is shown and said, and the message goes there. The panel always opens on the main chat.
- Two bots with the same name are told apart: each keeps its voice, its answer and its questions. The questions of a bot on a paired server are read and answered on that server.
- **Words keep who they are for.** The bot, the chat and the question are fixed when you start to talk and stay with the words until they are sent or deleted. Changing bot or chat meanwhile, a server that drops out, or a question that closes never sends them somewhere else: they stay, and the panel says who they are for. With a question on screen Cross answers that question, and words that lost theirs wait aside.
- What is being sent is apart from the box: the next message does not mix with it, and a failed one comes back. For 0.6 s after it comes back no press sends or deletes it. One that cannot reach its bot waits aside, named, and leaves the buttons to the bot on screen.
- If Orca may have received a message, it is looked for in the bot's chat, also after a restart: if it arrived its answer is waited for, and it never goes out twice.
- A bot that says "on it" and writes the result later is heard both times, for one hour after its last answer. The small reply tab opens only for the first message to a bot with no chat yet, or to answer a question whose chat is closed or not listed.
- **Recording starts at once**, also the first time: what is said while the voice model loads is kept, and the panel and the controller say it is loading.
- Triangle and Circle silence the reading first; an unsent message stays.
- Reading speed in the panel: 1, 1.25, 1.5 and 2 times.
- The panel's icon in Orca's sidebar is the real outline of the logo, no longer a drawing made of small squares. At that size the four buttons are one hole, so it stays sharp.
- In a narrow sidebar (from 200 px) the button map is one column and fits whole, and every button keeps its name, also Circle with nothing to do.
- The request to stop is written in the language the person last used in that chat, and an answer whose text does not tell its language (numbers, code) is read in the language of what the person said.
- The button in Orca's bottom status bar no longer shows. The panel says the bot and what it is doing, and the Talk command stays. The plugin still declares the item, hidden as soon as it starts: Orca needs it to start the plugin on its own and keep the controller working with the panel closed.
- The panel shows the microphone in use, how long a slow bot has been working, and a map of the buttons ("?").
- A bot on a paired server can have its picture: put a copy in `%LOCALAPPDATA%\walkie\avatars\<name>@<server>.png` (or jpg, webp).
- **The setting that sets the controller apart while the overlay is open covers more** (still off by default): also a DualSense by USB without DSX, and, once you give permission with `scripts/install-padlock.ps1`, the programs that already had the controller open. A small process gives the controller back if Orca closes, crashes or hangs. The panel says what is not covered.
- Fix: when Orca started in the tray, or its window took long to appear, the open key and the touchpad stayed dead until the plugin was restarted. It now looks for the window again until it is there.
- Fix: with Orca just minimized, the open key could bring Orca back in place of opening the overlay over the desktop.
- Fix: a controller that disconnects, or a microphone that is unplugged, closes the recording and keeps the words. A recording never passes two minutes. A microphone that does not open is named.

## 1.2.7

The bots never depend on `orca bot list`.

- Fix: when `orca bot list` took a minute or never answered (a paired Orca server that does not respond), the panel said "No bots". The bots are now read at start from their own folders (`~/.orca/bots/<name>/bot.json`), the last good list is kept on disk, and `orca bot list` only completes or updates it in the background (an empty answer never wipes a known list).
- Fix: the worker tells the panel the known bots at once, the panel asks for the state again every four seconds while it has none, and its refresh request no longer waits for the Orca command.

## 1.2.6

HidHide is safe by default: a real Xbox controller is never hidden.

- The setting **Controller while the overlay is open** is now off by default (turn it on to hide DSX's virtual pad from a game while the overlay is open).
- When on, the plugin only hides a pad that Windows says hangs off DSX's virtual USB hub (ViGEm). A real Xbox 360 controller has the same vendor and product ids as DSX's virtual pad; before, both would have been hidden. If Windows cannot tell, nothing is hidden.

## 1.2.5

The open questions of every bot show up and survive a slow Orca.

- Fix: only the selected bot's questions ("Needs you") were read, so another bot's question showed only after selecting it. Each poll now also reads two of the other bots in turn (paused bots are skipped), and the bot list is read again every five minutes.
- A read that fails or is slow keeps what was known, and the last known bots and questions are saved, so the panel shows them at once on the next start while Orca answers.

## 1.2.4

A long wait is not an error.

- Fix: a bot that worked longer than 15 minutes made the card show "No answer from <bot> after 15 minutes". The plugin now waits up to 6 hours and, if that passes, stops waiting without showing an error (the answer is still in the bot's chat).

## 1.2.3

Answers are no longer lost when the reply mailbox disappears.

- Fix: when the mailbox terminal is gone while a question waits (its workspace was removed, Orca restarted), the bot's reply failed with `terminal_not_found` and nobody saw it. The plugin now notices, opens a new mailbox and asks the waiting question again from there (at most twice); the question text is kept in the journal for that.

## 1.2.2

The worker is ready at once, even when Orca is slow.

- Fix: the worker waited for `orca bot list` before saying it was ready; with Orca's CLI taking over 10 seconds, Orca killed it three times and marked the plugin errored. The bot list now loads in the background (and is retried every 15 seconds if it fails).

## 1.2.1

The logo is the HD vector everywhere, never a pixelated copy.

- The corner mark in the panel and the overlay now draws the full vector logo (`panel/logo.svg`) instead of the 32 px pixel-grid drawing, which is removed.
- Plugin icon (`assets/icon.png`) rebuilt from the final HD logo; `panel/logo.svg` and `docs/logo-claro.svg` refreshed from it.

## 1.2.0

Answer a bot's questions with the D-pad, pick several options, answer by voice, and a quiet game
behind the overlay. The final logo.

- **D-pad on a question** (only with the panel or the overlay open; with it closed the D-pad does
  nothing, so it never bothers a game): left / right change to another question of the card, with a
  counter ("1 of 2"); up / down move between the options; Cross chooses the highlighted one. The
  recommended option starts highlighted; with none marked, Cross asks you to move first instead of
  choosing blind. The last question sends the whole answer to the chat where it was asked.
- **Several options.** Orca's questions can allow several answers (`--multi`); then Cross ticks and
  unticks, and Triangle (or the panel's Confirm button) sends the ticked set.
- **Answer by voice.** Square answers the question on screen. Changed: while a question is open,
  words sent from the box now answer it (in its chat, with its title); before they went as a plain
  message beside it.
- **The game does not hear the controller while the overlay is open.** Only for that time, DSX's
  virtual Xbox 360 pad is hidden from the game with HidHide, and shown again when the overlay
  closes (or at the next start). Nothing is changed for good in DSX or HidHide. New setting
  **Controller while the overlay is open**. Limit, tried live: a program that opens the pad while
  the overlay is open finds none; one that already had it open keeps reading it, so a game already
  running may still hear the buttons.
- The answer reaches the bot as a message in the question's chat; Orca keeps the item in Needs you
  until the bot moves it (no command was found for a plugin to answer the card itself).
- The final logo: plugin icon, panel and overlay, READMEs and the social preview.
- Command title: Cross chooses the highlighted option instead of accepting the recommended one.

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
