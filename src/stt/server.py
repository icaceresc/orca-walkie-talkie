"""Local speech-to-text server for Walkie Talkie for Orca (Whisper through faster-whisper).

The plugin worker starts this with the Python of the venv made by scripts/install-stt.ps1 and
talks to it with one JSON object per line on stdin (commands) and stdout (events). It records the
default microphone while asked to and transcribes Spanish or English on the GPU (CPU if CUDA is
unusable). Nothing leaves the PC. Anything printed by libraries goes to stderr.

Commands: {"cmd":"start","language":"auto|es|en","hotwords":"names"}, {"cmd":"stop"},
{"cmd":"cancel"}, {"cmd":"quit"}, {"cmd":"transcribe","path":"file.wav"} (tests).
Events: up (commands are taken, the model still loads), ready, started, level, partial, text, error.
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import wave

ROOT = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "walkie", "stt")
os.environ["HF_HOME"] = os.path.join(ROOT, "models")  # the folder scripts\install-stt.ps1 filled
CACHE = os.path.join(ROOT, "models", "hub")  # where it puts the model, whatever HF_HUB_CACHE says
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
MODEL = os.environ.get("WALKIE_STT_MODEL", "large-v3-turbo")
RATE = 16000
MAX_SECONDS = 120
PARTIAL_EVERY = 1.6
# A working microphone delivers a block every 0.1 s: none for this long means it is gone.
LOST_AFTER = 1.5
LANGS = ("es", "en")
# Whisper's habitual inventions on silence or noise; dropped when they are all the audio held.
HALLUCINATIONS = (
    "subtítulos", "subtitulos", "amara.org", "gracias por ver", "suscríbete", "suscribete",
    "thanks for watching", "thank you for watching", "subtitles by", "www.", "like and subscribe",
)

# `python -I` ignores PYTHONIOENCODING: set UTF-8 on the pipes here (JSON is also ASCII-escaped).
sys.stdin.reconfigure(encoding="utf-8")
_out = sys.stdout
_out.reconfigure(encoding="utf-8")
_out_lock = threading.Lock()
sys.stdout = sys.stderr  # stray prints must never corrupt the protocol


def emit(**event) -> None:
    with _out_lock:
        _out.write(json.dumps(event) + "\n")
        _out.flush()


def add_cuda_paths() -> None:
    """Makes the CUDA DLLs of the pip packages (nvidia-cublas-cu12, nvidia-cudnn-cu12) loadable."""
    for base in sys.path:
        nvidia = os.path.join(base, "nvidia")
        if not os.path.isdir(nvidia):
            continue
        for name in os.listdir(nvidia):
            bin_dir = os.path.join(nvidia, name, "bin")
            if os.path.isdir(bin_dir):
                os.environ["PATH"] = bin_dir + os.pathsep + os.environ.get("PATH", "")
                try:
                    os.add_dll_directory(bin_dir)
                except (OSError, AttributeError):
                    pass


def load_model():
    import numpy as np
    from faster_whisper import WhisperModel

    add_cuda_paths()
    silence = np.zeros(RATE, dtype="float32")
    errors = []
    for device, compute in (("cuda", "float16"), ("cpu", "int8")):
        try:
            model = WhisperModel(MODEL, device=device, compute_type=compute, cpu_threads=6, local_files_only=True, download_root=CACHE)
            # The first call loads the CUDA kernels; a missing library shows up here.
            list(model.transcribe(silence, language="es", beam_size=1)[0])
            return model, device, compute
        except Exception as error:  # noqa: BLE001 - any failure means "try the next device"
            errors.append(f"{device}: {error}")
    raise RuntimeError("; ".join(errors))


class MicError(Exception):
    """The microphone could not be opened: `code` is `no-mic` or `mic-failed`."""

    def __init__(self, code: str, mic: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.mic = mic


def default_mic() -> str:
    """The name of the microphone Windows gives by default; empty when there is none."""
    import sounddevice as sd

    try:
        return str(sd.query_devices(kind="input")["name"])
    except Exception:  # noqa: BLE001
        return ""


class Recorder:
    def __init__(self) -> None:
        self.chunks: list = []
        self.stream = None
        self.level = 0.0
        self.mic = ""
        self.last_sound = 0.0
        self.lock = threading.Lock()

    def start(self) -> str:
        import numpy as np
        import sounddevice as sd

        self.chunks = []
        self.level = 0.0
        # PortAudio lists the devices once, when it starts: list them again so a microphone plugged
        # in (or picked in Windows) since then is the one that opens.
        sd._terminate()
        sd._initialize()
        self.mic = default_mic()
        if not self.mic:
            raise MicError("no-mic", "", "Windows has no input device")

        def callback(indata, frames, time_info, status):  # noqa: ARG001
            block = indata[:, 0].copy()
            with self.lock:
                self.last_sound = time.monotonic()
                self.chunks.append(block)
                self.level = float(np.sqrt(np.mean(block * block))) if len(block) else 0.0

        try:
            self.last_sound = time.monotonic()
            self.stream = sd.InputStream(samplerate=RATE, channels=1, dtype="float32", blocksize=1600, callback=callback)
            self.stream.start()
        except Exception as error:  # noqa: BLE001
            self.close()
            raise MicError("mic-failed", self.mic, str(error)) from error
        return self.mic

    def audio(self):
        import numpy as np

        with self.lock:
            chunks = list(self.chunks)
        return np.concatenate(chunks) if chunks else np.zeros(0, dtype="float32")

    def silent_for(self) -> float:
        """Seconds since the microphone last delivered a block (silence is delivered too)."""
        return time.monotonic() - self.last_sound

    def close(self) -> None:
        """Closes the microphone; what it recorded stays."""
        stream, self.stream = self.stream, None
        if stream is not None:
            try:
                stream.stop()
                stream.close()
            except Exception:  # noqa: BLE001
                pass

    def stop(self):
        self.close()
        return self.audio()


def trim_tail(audio, frame_ms: int = 20, pad_s: float = 0.35):
    """The audio without its quiet end (and a short quiet start is left alone): keeps `pad_s` after the last loud frame."""
    import numpy as np

    size = int(RATE * frame_ms / 1000)
    frames = len(audio) // size
    if frames < 5:
        return audio
    rms = np.sqrt(np.mean(audio[: frames * size].reshape(frames, size) ** 2, axis=1))
    loud = np.nonzero(rms > max(0.006, float(rms.max()) * 0.08))[0]
    if len(loud) == 0:
        return audio
    end = min(len(audio), (int(loud[-1]) + 1) * size + int(RATE * pad_s))
    return audio[:end]


class Server:
    def __init__(self) -> None:
        self.model = None
        self.load_error = None
        self.recorder = Recorder()
        self.recording = False
        self.language = "auto"
        self.hotwords = None
        self.model_lock = threading.Lock()
        self.session = 0

    def load(self) -> None:
        try:
            self.model, device, compute = load_model()
        except Exception as error:  # noqa: BLE001
            self.load_error = str(error)
            emit(event="error", message=f"could not load the model: {error}", fatal=True)
            return
        emit(event="ready", model=MODEL, device=device, compute=compute)

    def wait_model(self) -> None:
        while self.model is None:
            if self.load_error:
                raise RuntimeError(f"could not load the model: {self.load_error}")
            time.sleep(0.05)

    # -- transcription -------------------------------------------------------------------

    def pick_language(self, audio, wanted: str) -> str:
        if wanted in LANGS:
            return wanted
        try:
            _, _, probs = self.model.detect_language(audio)
            table = dict(probs)
            return max(LANGS, key=lambda code: table.get(code, 0.0))
        except Exception:  # noqa: BLE001
            return "es"

    def transcribe(self, audio, final: bool) -> tuple[str, str]:
        import numpy as np

        if len(audio) < RATE * 0.35 or float(np.sqrt(np.mean(audio * audio))) < 0.002:
            return "", self.language if self.language in LANGS else "es"
        # Whisper invents loops ("Nova, Nova, Nora, Nora...") over a quiet tail: cut it off first.
        audio = trim_tail(audio)
        if len(audio) < RATE * 0.35:
            return "", self.language if self.language in LANGS else "es"
        self.wait_model()
        with self.model_lock:
            language = self.pick_language(audio, self.language)
            segments, _ = self.model.transcribe(
                audio,
                language=language,
                beam_size=5 if final else 1,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 600, "speech_pad_ms": 200},
                condition_on_previous_text=False,
                # A loop has a very high compression ratio: it is retried warmer, not accepted.
                temperature=[0.0, 0.2, 0.4],
                compression_ratio_threshold=2.0,
                repetition_penalty=1.1,
                no_speech_threshold=0.6,
                hotwords=self.hotwords,
            )
            text = " ".join(segment.text.strip() for segment in segments).strip()
        lowered = text.lower()
        if any(mark in lowered for mark in HALLUCINATIONS) and len(text) < 60:
            return "", language
        return text, language

    # -- commands ------------------------------------------------------------------------

    def start(self, command: dict) -> None:
        if self.recording:
            emit(event="started", mic="(already recording)")
            return
        self.language = command.get("language") or "auto"
        self.hotwords = (command.get("hotwords") or "").strip() or None
        self.session += 1
        mic = self.recorder.start()
        self.recording = True
        emit(event="started", mic=mic)
        threading.Thread(target=self.ticker, args=(self.session,), daemon=True).start()

    def ticker(self, session: int) -> None:
        last_partial = time.monotonic()
        last_text = ""
        while self.recording and self.session == session:
            time.sleep(0.08)
            emit(event="level", rms=round(self.recorder.level, 4))
            audio = self.recorder.audio()
            if len(audio) > RATE * MAX_SECONDS:
                # The worker ends the recording at the same limit; the microphone closes here anyway.
                self.recorder.close()
                break
            if self.recorder.silent_for() > LOST_AFTER:
                self.recorder.close()
                emit(event="error", code="mic-lost", mic=self.recorder.mic, message="the microphone stopped giving sound")
                break
            if self.model is not None and time.monotonic() - last_partial >= PARTIAL_EVERY and len(audio) > RATE * 1.2:
                last_partial = time.monotonic()
                if self.model_lock.acquire(blocking=False):
                    self.model_lock.release()
                    try:
                        text, _ = self.transcribe(audio, final=False)
                    except Exception as error:  # noqa: BLE001
                        print(f"partial failed: {error}", file=sys.stderr)
                        continue
                    if self.recording and self.session == session and text and text != last_text:
                        last_text = text
                        emit(event="partial", text=text)

    def stop(self) -> None:
        if not self.recording:
            emit(event="text", text="", language=self.language, ms=0, note="not recording")
            return
        self.recording = False
        audio = self.recorder.stop()
        started = time.monotonic()
        try:
            text, language = self.transcribe(audio, final=True)
        except Exception as error:  # noqa: BLE001
            emit(event="error", message=f"transcription failed: {error}")
            return
        emit(event="text", text=text, language=language, ms=int((time.monotonic() - started) * 1000), seconds=round(len(audio) / RATE, 1))

    def cancel(self) -> None:
        if self.recording:
            self.recording = False
            self.recorder.stop()
        emit(event="cancelled")

    def transcribe_file(self, path: str) -> None:
        import numpy as np

        with wave.open(path, "rb") as wav:
            raw = wav.readframes(wav.getnframes())
            width, rate, channels = wav.getsampwidth(), wav.getframerate(), wav.getnchannels()
        if width != 2:
            emit(event="error", message="only 16-bit WAV")
            return
        audio = np.frombuffer(raw, dtype="<i2").astype("float32") / 32768.0
        if channels > 1:
            audio = audio.reshape(-1, channels).mean(axis=1)
        if rate != RATE:
            audio = np.interp(np.linspace(0, len(audio), int(len(audio) * RATE / rate), endpoint=False), np.arange(len(audio)), audio).astype("float32")
        self.language = "auto"
        started = time.monotonic()
        text, language = self.transcribe(audio, final=True)
        emit(event="text", text=text, language=language, ms=int((time.monotonic() - started) * 1000), seconds=round(len(audio) / RATE, 1))


def main() -> None:
    server = Server()
    # Loaded here, not while recording: an import would hold the microphone's thread.
    import numpy  # noqa: F401

    try:
        mic = default_mic()
    except Exception as error:  # noqa: BLE001
        print(f"microphones unavailable: {error}", file=sys.stderr)
        mic = ""
    # It records from now on; what is said while the model loads is transcribed when it is ready.
    emit(event="up", mic=mic)
    threading.Thread(target=server.load, daemon=True).start()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            command = json.loads(line)
            name = command.get("cmd")
            if name == "start":
                server.start(command)
            elif name == "stop":
                server.stop()
            elif name == "cancel":
                server.cancel()
            elif name == "transcribe":
                server.transcribe_file(str(command.get("path")))
            elif name == "quit":
                break
        except MicError as error:
            emit(event="error", code=error.code, mic=error.mic, message=str(error))
        except Exception as error:  # noqa: BLE001
            emit(event="error", message=str(error))
    server.recording = False
    server.recorder.stop()


if __name__ == "__main__":
    main()
