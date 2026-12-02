"""Add the authenticated OCR pilot route to the running contracts service."""

from hmac import compare_digest
import json
import os
import subprocess
import sys
from threading import Lock

from PIL import Image
from paddle_passport import load_image, make_engine, recognize

sys.path.insert(0, "/opt/grani-contracts")
from server import Handler, TOKEN, ThreadingHTTPServer

lock = Lock()
engine = None


class PilotHandler(Handler):
    def do_POST(self):
        if self.path != "/ocr-paddle":
            return super().do_POST()
        if not compare_digest(self.headers.get("Authorization", "").encode(), b"Bearer " + TOKEN):
            return self.reply(401)
        if not lock.acquire(blocking=False):
            return self.reply(429)
        global engine
        try:
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 8 * 1024 * 1024:
                    return self.reply(413)
                self.connection.settimeout(15)
                body = self.rfile.read(length)
                if len(body) != length:
                    return self.reply(422)
                image = load_image(body)
            except (ValueError, OSError, subprocess.SubprocessError, Image.DecompressionBombError):
                return self.reply(422)
            if engine is None:
                engine = make_engine()
            return self.reply(200, json.dumps(recognize(engine, image), ensure_ascii=False).encode())
        except Exception as error:
            print(f"PaddleOCR failed: {type(error).__name__}", file=sys.stderr, flush=True)
            return self.reply(503)
        finally:
            lock.release()


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", int(os.getenv("CONTRACT_PORT", "8789"))), PilotHandler).serve_forever()
