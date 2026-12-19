<p align="center">
  <img src="docs/flags/gb.svg" height="14" alt="United Kingdom flag"> <b>English</b> &nbsp;·&nbsp; <img src="docs/flags/py.svg" height="14" alt="Paraguay flag"> <a href="README.es.md">Español</a>
</p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="panel/logo.svg"><img src="docs/logo-claro.svg" width="96" height="96" alt="Walkie Talkie for Orca logo"></picture></p>

<h1 align="center">Walkie Talkie for Orca</h1>

<p align="center"><b>Talk to your Orca Bots with your voice, and hear them answer.</b><br>
Pick a bot, speak, send, listen: from the keyboard or from a game controller.<br>
Windows · local Whisper · optional DualSense</p>

<p align="center">
  <a href="https://github.com/icacerescai/orca-walkie-talkie/releases/latest"><img alt="Latest version" src="https://img.shields.io/github/v/release/icacerescai/orca-walkie-talkie?sort=semver&style=flat-square&label=version&color=0078D4"></a>
  <a href="LICENSE"><img alt="MIT license (two files LGPL-3.0-only)" src="https://img.shields.io/badge/license-MIT%20%2B%20LGPL--3.0--only%20(2%20files)-6e7781?style=flat-square"></a>
</p>

Walkie Talkie for Orca is a plugin for [Orca](https://orca.dev). It puts a walkie-talkie for your Bots in the
right sidebar: the microphone records, Whisper turns your voice into text on your own PC, the text
goes to the bot you picked as a message in its chat, and the answer is read aloud in the bot's own
voice. The panel shows what the bot wrote there, word for word.

## The cycle

1. **Pick a bot** with ◀ ▶ (paused bots are skipped). Its name is said aloud and its picture is the
   one Orca shows.
2. **Talk** (Square): the microphone starts. The words appear in the message box as you speak.
   Whatever a bot was reading is cut at that instant.
3. **Send** (Square again): the recording becomes text and goes to the bot. Cross also sends words
   already in the box. Triangle while recording stops and keeps the text without sending.
4. **Circle** always names what it does right now: *Discard* while recording, *Silence* while an
   answer is read, *Delete* with an unsent message. With nothing to do it is dimmed.
5. **Listen**: the answer is read aloud when it arrives (Auto-read), whole, or again on demand:
   Triangle silences it, and again starts it over. The panel sets the speed. On screen there is
   always the last text of the chat you are on, whole and with its format, also if you never spoke
   to it from here. Changing bot or chat shows it without reading it aloud.
6. **Answer a bot's question with the D-pad and Cross.** When a bot asks you something in Orca,
   the panel shows the options and reads the question aloud (with Auto-read on). The recommended
   option starts highlighted. **Up / down** move between the options, **left / right** change to
   another question of the same card (with its counter, "1 of 2"), and **Cross** chooses the
   highlighted option; after the last question the answer goes to the bot's chat. If the bot allows
   several options, Cross ticks and unticks and **Triangle** confirms the ticked set. If no option
   is marked as recommended, Cross asks you to move first: nothing is chosen blind.
   **Square** answers the question on screen by voice: whatever you say goes as the answer to that
   question, in the chat where it was asked. **Circle held** for 0.6 seconds says no. Only the
   question on screen can be answered: with the panel closed no press answers anything. The bot receives the answer as a message in that chat, and what
   it writes there is what you see and hear; Orca keeps the item in *Needs you* until the bot itself moves it (no command was found for a plugin
   to answer the card as the owner does with its quick replies).

The panel shows one step at a time (Escuchando, Transcribiendo, Pensando, Hablando) with one colour
per step; the controller's light follows the same family of colours (see DualSense below). The panel itself is in Spanish; the answers
are read in Spanish or English, whichever language they are written in.

### What each button does

| Button | While you record | The rest of the time |
| --- | --- | --- |
| □ Square | send | start talking |
| ✕ Cross | send | send the words in the box, or choose the highlighted option of a bot's question |
| △ Triangle | stop, keep the text | listen to the answer again / stop reading; confirm the ticked options of a multiple question |
| D-pad ↑ ↓ | nothing | move between a question's options (only with the panel open) |
| D-pad ← → | nothing | change question (only with the panel open) |
| ○ Circle | throw the audio away | stop reading / delete the words in the box |
| ○ Circle, held 0.6 s | throw the audio away | say no to the question on screen |
| Options, held 0.6 s | stop the agent | stop the agent; the one of a chat is asked to stop |
| L1 / R1 | previous / next bot | previous / next bot |
| L2 / R2 | nothing | previous / next chat of the bot: Home and the ones with a tab (only with the panel open) |
| Touchpad | open / close the panel | open / close the panel (from any window) |

**Which chats L2 and R2 go through.** The bot's main chat first, then the chats you have a tab for, not
every chat that still takes messages. Orca tells plugins no list of tabs, so the plugin takes the chats
`orca agent list` names. That can differ from your tabs: a chat that runs without a tab shows too, and one
that Orca has no status for can be missing. If `agent list` does not answer, only the Home Chat is there and
the panel says why.

**Stopping an agent.** Orca lets a plugin interrupt an agent that runs in a terminal, not the chat of
a bot. The agent of a chat is asked to: if Orca shows it working, it gets a short message, in the language
of the chat, to stop and wait. The panel says "I asked it to stop", and that it stopped only when Orca shows
it. If it goes on for two minutes the panel says that too: use the Stop button of that chat in Orca.

**Who your words are for.** The bot, the chat and the question are fixed when you start to talk (or type) and stay with
those words until they are sent or deleted: L1 / R1 while you talk changes what you see, not who hears it. When the
box holds words for something other than what is on screen, a line over it says who they are for, and a button there
makes them for what you see. If the question or the chat closed, nothing is sent and the panel says so. While another
question is on screen those words wait aside and Cross answers the question. With no question on screen, the Cross
after that notice sends them to the same bot as a message; a restart, or another bot, chat or question, makes the panel
tell you again first. A message that could not be sent comes back to the box, and for 0.6 seconds no press sends or
deletes it. If Orca did not confirm it, the plugin looks for it in the bot's chat: if it is there, its answer is
waited for; if it is not, you can send it again. While Orca cannot tell, the panel says so and it does not go out again.

Conditions: all the buttons except the touchpad act only while Orca is in front (L1 and R1 too). Pressing the touchpad while recording stops the recording and keeps what was heard in the message box. The touchpad needs
the open/close key (F13 or the free one the panel names) to be registered. Cross answers a bot's
question only when the answer can be sent to the chat where it was asked. The D-pad does nothing
while the panel is closed (or hidden), so it never gets in the way in a game; with the panel open
it acts like the other buttons.

### The controller and the game behind the overlay

**A game that already had the controller open keeps hearing the buttons while the overlay is open:
pause it first.** An optional setting hides the controller only from programs that open it meanwhile.

With the overlay open over a game, a button pressed on the panel would also reach the game. With
the setting on, and only while the overlay is open, the plugin hides DSX's virtual Xbox 360 pad with
[HidHide](https://github.com/nefarius/HidHide), and shows it again when the overlay closes (also at
the next start, if Orca was closed in between). Nothing is changed for good in DSX or HidHide.
Limits: it needs HidHide installed with its hiding switched on (otherwise it does nothing and the
game keeps the controller). Tried live with a program that is not in HidHide's list: one that opens
the pad while the overlay is open finds no controller, and gets it back when the overlay closes; but
a program that already had the pad open before the overlay opened keeps reading it (Windows keeps
its open handle), so a game that is already running still hears the buttons. A pad that does not
go through DSX's virtual pad is not hidden, and neither is a real Xbox controller (it has the same
vendor and product ids, so the plugin asks Windows whether each pad hangs off DSX's virtual USB hub
and hides only the ones that do). It is **off by default**: the setting **Controller while the
overlay is open** turns it on.

## Requirements

- **Windows 10 or 11** with Windows PowerShell 5.1 (built in).
- **Orca 1.4.311 or newer** (desktop app) with at least one Orca Bot.
- **Python 3.10 or newer**, for the local engines (see Install).
- **Whisper, local**: large-v3-turbo through [faster-whisper](https://github.com/SYSTRAN/faster-whisper),
  about 1.6 GB. It runs on an NVIDIA GPU with 6 GB or more, or on the CPU. With it, your voice is
  turned into text on your PC and is not sent anywhere. Without it (not installed, or the setting
  chosen) Talk falls back to Windows voice typing (Win+H), which Microsoft documents as online
  speech recognition (Azure Speech): your voice is sent to Microsoft.
- **Internet** for the natural Edge voices. Offline, Spanish is read by a local Piper voice if it is
  installed (else it is skipped, never read by an English voice) and English by the Windows voices.
  The setting *Windows voices* also tries the Piper voice first for Spanish.
- **Optional, a DualSense** (USB or Bluetooth): the plugin reads it directly and answers with a
  vibration and a light colour. **Optional, [DSX](https://dsx.paliverse.com)**: if you prefer it
  to map buttons to keys, every action has a key (below).

## Install

**From Orca's plugin catalog**: open Orca's plugins, find *Walkie Talkie for Orca* and install it. Until it
shows there, or to try it from source:

```powershell
git clone https://github.com/icacerescai/orca-walkie-talkie
cd orca-walkie-talkie
orca plugin dev load .
```

Installed from the catalog before 19 December 2026? Orca has it as `icaceresc.walkie`, from the former
name of its GitHub account, and treats the new name, `icacerescai.walkie`, as another plugin. Yours keeps
working, with its settings, but stops getting new versions. To move, uninstall it and install it again
from the catalog once it shows there under the new name: Orca deletes the old install's settings, so you
choose them again. The local engines and the DualSense helper stay.

The scripts below (local engines, DualSense helper) are not part of what the catalog installs: run
them from a clone of this repository (the command above), whichever way you installed the plugin.

Approve what it prints. It asks for its own storage and settings, `workspace:read` to open its
reply mailbox (only for a bot or a question with no open chat) in the workspace in front, and `workspace:write` to hide the right sidebar when the
open/close key closes the panel. Open the **Walkie Talkie for Orca** panel (bot icon) in the right sidebar.

Then, once, install the local engines (Whisper and the offline voice):

```powershell
powershell -NoProfile -File scripts\install-stt.ps1
```

They go to `%LOCALAPPDATA%\walkie\stt`, never into the repository (pip also keeps its usual
download cache elsewhere). Without them, Talk falls back to Windows voice typing (Win+H), which
is online speech recognition by Microsoft.

For the DualSense, once (and again after updating the plugin, with the plugin stopped):

```powershell
powershell -NoProfile -File scripts\install-pad.ps1
```

See [DualSense](#dualsense) for exactly what it changes.

## Shortcuts

All keys are F13-F19 with no modifier, owned by the plugin Windows-wide (`RegisterHotKey`) once
they are registered (the log says so), so a press never reaches the window in front. F14-F19 act
only while Orca is in front.

- **F13** open / close the panel, from any window (a borderless game included)
- **F14** previous bot · **F15** next bot
- **F16** talk · **F17** send · **F18** listen / stop · **F19** Circle

F-keys type nothing anywhere and few keyboards have them, so a tool such as DSX can map controller
buttons to them. If another program already owns F13, open/close takes the first free key of
F20-F24 and the panel says which. The actions are also in Orca's command palette.

## DualSense

The helper `walkie-pad.exe` is built by `scripts\install-pad.ps1` from `scripts\pad\walkie-pad.cs`
with the C# compiler that ships with Windows (no download). It reads the controller over HID and
lets the plugin answer on it:

- **Input is passive**: the helper reads its own copy of each report, so other programs and games
  see exactly what they saw before.
- **Output only as an answer**: a few reports, well under a second of vibration, the light handed
  back afterwards; with the plugin idle nothing is written. Over Bluetooth the helper writes only
  once the controller is already in full mode.
- Light colours: blue listening, cyan transcribing, violet thinking, green when an answer has
  arrived (briefly, it gives way to the next step), red Circle, amber "nothing to do". Square, Cross,
  Triangle and Circle act only while Orca is in front (or the overlay is open); the touchpad works from any window. Setting **DualSense feedback** (vibration and light, vibration only, light
  only, off) and **vibration strength** (soft, medium, strong).

If [HidHide](https://github.com/nefarius/HidHide) hides your controller, the installer adds
**that one program** to HidHide's application list and changes nothing else. To check it, run
`HidHideCLI.exe --app-list`; to undo, disable the plugin and run `scripts\uninstall-pad.ps1`, which
runs `--app-unreg` for that file, deletes the `.exe` and removes the pad folder if it is empty. Without the helper, or with no controller
connected, the plugin works as before. Reports follow the Linux `hid-playstation` driver as a
specification; no code was copied.

## Overlay over other apps

With a game or any other app in front, the open/close key (**F13**, or the **DualSense touchpad**)
shows the panel as an **overlay on top of that app**, on a blurred and darkened picture of the
screen it opened over, like a console's guide button. From there you pick a bot, talk, send, hear
and read the answer and answer a bot's questions, with the same keys and buttons as in Orca. Press
the key again (or **Esc**, or the close button) and you are back in the game, with its window in
front again.

- It is the same panel, shown in a window of Microsoft Edge (Chrome if there is no Edge) that the
  plugin opens with its own profile folder, so your browser's profile, cookies and extensions are
  never touched. The window is served by the plugin on `127.0.0.1` only, on a random port behind a
  random token, and only while the overlay is open; nothing leaves your PC.
- **The picture of the screen** is taken when you press the key, kept as a file in
  `%LOCALAPPDATA%\walkie\overlay`, shown behind the panel and **deleted when the overlay closes**.
  It is still, not live: the game keeps running behind it.
- While it is open, F14-F19 and the DualSense buttons act even though Orca is not in front.
- Tried with Minecraft in a window, in borderless full screen and in its own F11 full screen: the
  overlay draws over all three and gives the game its focus back on close.
- **Windows and borderless full screen** work. A game in true **exclusive full screen** cannot be
  drawn over by any other window: the key then falls back to bringing Orca forward. Use a window or
  borderless full screen.
- The game still sees the DualSense (through DSX or Steam Input) while the overlay is open: pressing
  Square in the overlay is also a press in the game. The overlay is meant for pauses; use the
  keyboard (F14-F19) or the touchpad if that matters.
- Local Whisper dictation works in it; **Windows voice typing (Win+H)** needs Orca in front, so
  press Win+H yourself in the overlay's message box, or use local Whisper.
- The setting **Open key with another app in front** switches between the overlay and the old
  behaviour (bring Orca forward).

## Settings

Settings → Plugins → Walkie Talkie for Orca.

- **Interface language**: the panel and the plugin's own messages follow Orca's
  language (English, or Spanish for any Spanish locale); this setting forces English or Spanish.
  Command titles and this settings page are always in English: Orca has no translations for a
  plugin's own manifest.
- **Open key with another app in front**: the overlay over it (default) or bring Orca forward.
- **Where messages land**: the bot's Home Chat (default) or one dedicated Walkie chat per bot.
- **Read answers aloud automatically**.
- **How your words are captured**: local Whisper (default) or Windows voice typing. **Language you
  speak**: Spanish or English automatically, or one of them.
- **Voice engine**: Edge neural voices (default) or Windows voices. **Speaking rate**, **Volume**.
- **A voice per bot**: pick it in the panel under the bot's name; there are fourteen Spanish
  voices, each paired with an English one of the same gender.
- **The picture of a bot on a paired server** is not on this computer: put a copy in
  `%LOCALAPPDATA%\walkie\avatars\<name>@<server>.png` (also jpg or webp).
- **DualSense feedback** and **vibration strength**.

## How it works

Orca's plugin API has no bot methods, so the worker drives the `orca` CLI. What you say or write goes
into the bot's chat as a message of yours (`orca agent send`), with nothing added; `orca agent wait`
says when its turn ends and `orca agent read` gives what it wrote. For one hour after an answer the
chat is looked at again, because a bot may say "on it" first and write the result later.

Your answer to a bot's question goes the same way, to the chat that asked it. Two things still go by mail
(`orca orchestration send`): the first message to a bot that has no chat yet, and the answer to a question
whose chat is closed or that Orca does not list. For those a small terminal tab titled "Walkie Talkie for Orca"
opens, and stays up to one hour after the last reply; keep it open while you wait.

Orca gives a plugin the newest part of a chat only. If the last text of a chat is further back, behind a
very long run of tools, the panel says it could not read it: it is in its chat. A PowerShell helper plays the audio, another owns the global keys, and a
Python process records the microphone and runs Whisper (unloaded after 10 minutes idle). The cycle
logic (`src/core.ts`) has no Orca imports.

## Privacy

With local Whisper (the default once installed) your voice is turned into text on your PC and is
not sent anywhere. Windows voice typing (the fallback, or the setting) is online speech
recognition by Microsoft (Azure Speech) and sends your voice to Microsoft. With Edge voices (the
default) every text the plugin reads aloud (answers, a bot's questions and options, bot names and short prompts said when you switch
bots) goes to Microsoft's online speech service to become audio. Set **Voice engine** to *Windows
voices* to keep the reading on your PC. What you send to a bot (the text of your dictation, and
your answers to its questions) goes to that bot through Orca, like any message you write there.
Nothing else is sent anywhere, and the plugin has no account and no tracking.

## Develop

Node.js 22.18 or newer. The TypeScript config extends Orca's generated typings, so write them once:

```powershell
npm install
orca plugin types .    # generates the typings (not committed)
npm test               # unit tests
npm run test:plugin    # orca plugin test
npx tsc -p .
orca plugin validate .
orca plugin check .
```

## Credits and licence

The Edge voice token (`src/speech/gec.ts`) and socket logic come from
[Read Aloud for Orca](https://github.com/shu-vro/orca-read-aloud) by Shirshen (MIT), a port of
rany2/edge-tts. Those two files (`src/speech/gec.ts` and `edge.ts`) stay under the LGPL-3.0-only
because edge-tts is licensed LGPL-3.0; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and
[licenses/](licenses). The local engines are installed from PyPI and Hugging Face, not bundled:
faster-whisper (MIT) running OpenAI's Whisper large-v3-turbo (MIT), and
[Piper](https://github.com/OHF-Voice/piper1-gpl) (GPL-3.0, used only as an installed command-line
program) with the es_AR-daniela-high voice (its model card names the source dataset and its
CC BY-SA 4.0 licence).

The rest of Walkie Talkie for Orca is released under the [MIT license](LICENSE).
