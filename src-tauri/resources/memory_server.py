"""Leo's local memory service (Mem0 open source).

Started by the app as `uv run --with mem0ai --with fastembed memory_server.py`.
Reads one JSON line from stdin: {port, token, data_dir, api_key, model}.
Facts are stored on this device (Qdrant on disk, SQLite history) and turned
into vectors on this device (FastEmbed). Only the short fact-extraction call
goes out, through the same OpenRouter key and model Leo already uses.
Listens on 127.0.0.1 only and needs the per-run token. Exits when the app
closes stdin.
"""
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ["MEM0_TELEMETRY"] = "False"

USER_ID = "leo-user"
DIMS = 384

cfg = json.loads(sys.stdin.readline())
data_dir = cfg["data_dir"]
os.makedirs(data_dir, exist_ok=True)

from mem0 import Memory  # noqa: E402  (slow import, after telemetry is off)

memory = Memory.from_config({
    "llm": {"provider": "openai", "config": {
        "model": cfg["model"],
        "api_key": cfg["api_key"],
        "openai_base_url": "https://openrouter.ai/api/v1",
        "temperature": 0.1,
        "max_tokens": 1500,
    }},
    "embedder": {"provider": "fastembed", "config": {
        "model": "BAAI/bge-small-en-v1.5", "embedding_dims": DIMS,
    }},
    "vector_store": {"provider": "qdrant", "config": {
        "path": os.path.join(data_dir, "qdrant"),
        "on_disk": True,
        "embedding_model_dims": DIMS,
        "collection_name": "leo",
    }},
    "history_db_path": os.path.join(data_dir, "history.db"),
})
lock = threading.Lock()  # the on-disk store allows one user at a time


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, body):
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        if self.headers.get("X-Leo-Token") != cfg["token"]:
            return self.reply(401, {"error": "bad token"})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(size) or b"{}")
            with lock:
                if self.path == "/add":
                    out = memory.add(
                        [{"role": "user", "content": body["text"]}], user_id=USER_ID)
                elif self.path == "/search":
                    found = memory.search(
                        body["query"], filters={"user_id": USER_ID},
                        top_k=int(body.get("top_k", 8)), threshold=0.0)
                    out = {"results": [{"memory": r["memory"], "score": r.get("score")}
                                       for r in found.get("results", [])]}
                else:
                    return self.reply(404, {"error": "not found"})
            self.reply(200, out)
        except Exception as e:  # reported to the app, never fatal
            self.reply(500, {"error": f"{type(e).__name__}: {e}"})


server = ThreadingHTTPServer(("127.0.0.1", int(cfg["port"])), Handler)
print("READY", flush=True)
threading.Thread(target=server.serve_forever, daemon=True).start()
sys.stdin.read()  # blocks until the app closes our stdin or exits
