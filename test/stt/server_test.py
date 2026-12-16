"""The transcriber server (src/stt/server.py) with a pretend microphone and a pretend model.

Needs numpy: run it with the Python that scripts/install-stt.ps1 made:
  %LOCALAPPDATA%\\walkie\\stt\\venv\\Scripts\\python.exe test\\stt\\server_test.py
No microphone is opened and no model is loaded.
"""
import pathlib
import sys
import threading
import time
import types
import unittest

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "src" / "stt"))


class FakeStream:
    """A microphone that delivers what the test pushes."""

    last = None
    fail = None

    def __init__(self, callback, **_):
        if FakeStream.fail:
            raise RuntimeError(FakeStream.fail)
        self.callback = callback
        self.closed = False
        FakeStream.last = self

    def start(self):
        pass

    def stop(self):
        pass

    def close(self):
        self.closed = True

    def push(self, seconds, level=0.1):
        self.callback(np.full((int(16000 * seconds), 1), level, dtype="float32"), 0, None, None)


def query_devices(kind=None):
    if fake.mic is None:
        raise ValueError("no input device")
    return {"name": fake.mic}


fake = types.SimpleNamespace(mic="Desk microphone", refreshed=0)
sd = types.ModuleType("sounddevice")
sd.InputStream = FakeStream
sd.query_devices = query_devices
sd._terminate = lambda: None
sd._initialize = lambda: setattr(fake, "refreshed", fake.refreshed + 1)
sys.modules["sounddevice"] = sd

import server  # noqa: E402


class FakeModel:
    def transcribe(self, audio, **_):
        return [types.SimpleNamespace(text=f"{len(audio) / 16000:.0f} seconds")], None


def until(check, seconds=2.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if check():
            return True
        time.sleep(0.02)
    return False


class ServerTest(unittest.TestCase):
    def setUp(self):
        fake.mic = "Desk microphone"
        FakeStream.fail = None
        self.events = []
        server.emit = lambda **event: self.events.append(event)
        self.server = server.Server()
        self.server.model = FakeModel()

    def tearDown(self):
        self.server.recording = False

    def named(self, name):
        return [e for e in self.events if e["event"] == name]

    def test_names_the_microphone_after_listing_the_devices_again(self):
        before = fake.refreshed
        self.server.start({"language": "es"})
        self.assertEqual(self.named("started"), [{"event": "started", "mic": "Desk microphone"}])
        self.assertEqual(fake.refreshed, before + 1)

    def test_no_microphone(self):
        fake.mic = None
        with self.assertRaises(server.MicError) as caught:
            self.server.start({"language": "es"})
        self.assertEqual((caught.exception.code, self.server.recording), ("no-mic", False))

    def test_a_microphone_that_does_not_open_is_named(self):
        FakeStream.fail = "Device unavailable"
        with self.assertRaises(server.MicError) as caught:
            self.server.start({"language": "es"})
        self.assertEqual((caught.exception.code, caught.exception.mic, self.server.recording), ("mic-failed", "Desk microphone", False))

    def test_a_microphone_that_goes_away_is_reported_and_what_it_heard_stays(self):
        self.server.start({"language": "es"})
        FakeStream.last.push(2)
        self.assertTrue(until(lambda: self.named("error"), 3))
        self.assertEqual((self.named("error")[0]["code"], self.named("error")[0]["mic"]), ("mic-lost", "Desk microphone"))
        self.assertTrue(FakeStream.last.closed)
        self.server.stop()
        self.assertEqual(self.named("text")[0]["text"], "2 seconds")

    def test_the_microphone_closes_at_two_minutes(self):
        self.server.start({"language": "es"})
        FakeStream.last.push(121)
        self.assertTrue(until(lambda: FakeStream.last.closed))
        self.assertEqual(self.named("error"), [])

    def test_what_is_said_while_the_model_loads_is_not_lost(self):
        self.server.model = None
        self.server.start({"language": "es"})
        FakeStream.last.push(2)
        stopping = threading.Thread(target=self.server.stop)
        stopping.start()
        time.sleep(0.2)
        self.assertEqual(self.named("text"), [])
        self.server.model = FakeModel()
        stopping.join(2)
        self.assertEqual(self.named("text")[0]["text"], "2 seconds")

    def test_a_model_that_does_not_load_ends_the_wait(self):
        self.server.model = None
        self.server.start({"language": "es"})
        FakeStream.last.push(2)
        self.server.load_error = "no model"
        self.server.stop()
        self.assertIn("no model", self.named("error")[0]["message"])


if __name__ == "__main__":
    unittest.main()
