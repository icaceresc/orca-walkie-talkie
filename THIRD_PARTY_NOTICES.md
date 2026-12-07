# Third-party notices

## edge-tts (LGPL-3.0)

`src/speech/gec.ts` and `src/speech/edge.ts` derive from https://github.com/rany2/edge-tts
(`src/edge_tts/drm.py` and the speech socket), which is licensed under the GNU Lesser General Public
License, version 3 (the MIT licence of that project covers only its `srt_composer.py`). Those two
files stay under the LGPL-3.0-only and carry a notice saying so and the date they were modified
(2026-12-07); the rest of Walkie Talkie for Orca is MIT. The
full texts are in `licenses/LGPL-3.0.txt` and `licenses/GPL-3.0.txt`. Both files are plain
TypeScript source in this repository: you may modify them and run your modified copy of the plugin.

## Read Aloud for Orca (MIT)

The two files above were taken from, and adapt the speech socket of,
https://github.com/shu-vro/orca-read-aloud, itself a port of edge-tts.

```text
MIT License

Copyright (c) 2026 Shirshen

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Piper and the Spanish voice (installed, not distributed)

`scripts/install-stt.ps1` downloads, onto the user's own PC, [Piper](https://github.com/OHF-Voice/piper1-gpl)
(GPL-3.0, used only as a separate command-line program) and the `es_AR-daniela-high` voice, whose
[model card](https://huggingface.co/rhasspy/piper-voices/blob/main/es/es_AR/daniela/high/MODEL_CARD)
names its source dataset and licence (CC BY-SA 4.0), and the CTranslate2 conversion of OpenAI's
Whisper large-v3-turbo (MIT) that the installed faster-whisper resolves (at the time of writing
[mobiuslabsgmbh/faster-whisper-large-v3-turbo](https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo)),
from Hugging Face. None of them is part of this repository.
