# A fake `ollama serve`: Ollama's API at $OLLAMA_HOST, its models in $OLLAMA_MODELS, their manifests
# and files as Ollama keeps them, one being downloaded as `<file>-partial`.
# Pulling `missing` fails as Ollama does for an unknown model. A test steers it with files of
# $OLLAMA_MODELS/fake: `hold-pull`, `hold-end` and `hold-embed` hold a pull back halfway, a pull back
# at its last file, and vectors, while they are there; `pull-error` is the error a pull ends with,
# and `pull-ends` ends one halfway without a word.
import hashlib, json, os, select, socket, socketserver, sys, time
from http.server import BaseHTTPRequestHandler, HTTPServer
host, port = os.environ["OLLAMA_HOST"].rsplit(":", 1)
print("fake ollama: python", sys.version.split()[0], "binding", host, port, file=sys.stderr, flush=True)
models = os.environ["OLLAMA_MODELS"]
library = os.path.join(models, "manifests", "registry.ollama.ai", "library")
def manifest(name):
    return os.path.join(library, name, "latest")
def asked(what):
    return os.path.exists(os.path.join(models, "fake", what))
# The layers of the models whose real size a test looks at.
SIZES = {"embeddinggemma": [621867104, 8363]}
def layers(name):
    return [("sha256:" + hashlib.sha256(f"{name} {n}".encode()).hexdigest(), size) for n, size in enumerate(SIZES.get(name, [40, 2]))]
def blob(digest):
    return os.path.join(models, "blobs", digest.replace(":", "-"))
def begin(digest, size):
    """The file of a download, at its whole length from the start, and what Ollama notes of its parts."""
    os.makedirs(os.path.dirname(blob(digest)), exist_ok=True)
    with open(blob(digest) + "-partial", "ab") as f:
        f.write(b"x" * 8192 if f.tell() == 0 else b"")
        f.truncate(size)
    with open(blob(digest) + "-partial-0", "w") as f:
        json.dump({"N": 0}, f)
def finish(digest):
    os.replace(blob(digest) + "-partial", blob(digest))
    os.remove(blob(digest) + "-partial-0")
# Search's embeddings: one dimension per topic, the words that speak of it in either language.
TOPICS = [("fan", "ventilateur", "chauffe", "hot", "bruit", "loud"), ("invoice", "facture", "vat", "tva"), ("slow", "latency", "lente")]
def vector(text):
    words = [word.strip(".,:;") for word in text.lower().split()]
    return [float(sum(word in topic for word in words)) for topic in TOPICS] + [0.01]
class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        print("fake ollama:", format % args, file=sys.stderr, flush=True)
    def body(self):
        return json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
    def answer(self, code, raw):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(raw)
    def say(self, **line):
        self.wfile.write(json.dumps(line).encode() + b"\n")
        self.wfile.flush()
    def held(self, what):
        """Waits while `what` is held back; whether whoever asked is still there after it."""
        while asked(what):
            if select.select([self.connection], [], [], 0.01)[0] and not self.connection.recv(1, socket.MSG_PEEK):
                return False
        return True
    def do_GET(self):
        if self.path == "/api/version":
            self.answer(200, b'{"version":"0.0.0-fake"}')
        elif self.path == "/api/ps":
            self.answer(200, b'{"models":[]}')
        elif self.path == "/api/tags":
            names = [name for name in (os.listdir(library) if os.path.isdir(library) else []) if os.path.exists(manifest(name))]
            sizes = [sum(layer["size"] for layer in json.load(open(manifest(name)))["layers"]) for name in names]
            self.answer(200, json.dumps({"models": [{"name": f"{name}:latest", "size": size} for name, size in zip(names, sizes)]}).encode())
        else:
            self.answer(404, b"{}")
    def do_POST(self):
        body = self.body()
        if self.path == "/api/embed":
            print("fake ollama: embed", json.dumps(body, ensure_ascii=False), file=sys.stderr, flush=True)
            if not self.held("hold-embed"):
                return
            if not os.path.exists(manifest(body["model"])):
                return self.answer(404, json.dumps({"error": f'model "{body["model"]}" not found, try pulling it first'}).encode())
            return self.answer(200, json.dumps({"embeddings": [vector(text) for text in body["input"]]}).encode())
        name = body["model"]
        print("fake ollama: pull", name, file=sys.stderr, flush=True)
        self.answer(200, b"")
        self.say(status="pulling manifest")
        if name == "missing":
            return self.say(error="pull model manifest: file does not exist")
        for n, (digest, size) in enumerate(layers(name)):
            if n == 0:
                begin(digest, size)
                self.say(status="pulling abc", digest=digest, completed=size // 2, total=size)
                if not self.held("hold-pull"):
                    print("fake ollama: pull given up", file=sys.stderr, flush=True)
                    return
                if asked("pull-error"):
                    with open(os.path.join(models, "fake", "pull-error")) as f:
                        return self.say(error=f.read())
                if asked("pull-ends"):
                    return
            begin(digest, size)
            finish(digest)
            self.say(status="pulling abc", digest=digest, completed=size, total=size)
        if not self.held("hold-end"):
            return
        self.say(status="verifying sha256 digest")
        os.makedirs(os.path.dirname(manifest(name)), exist_ok=True)
        with open(manifest(name), "w") as f:
            json.dump({"layers": [{"digest": digest, "size": size} for digest, size in layers(name)]}, f)
        self.say(status="success")
    def do_DELETE(self):
        name = self.body()["model"]
        if not os.path.exists(manifest(name)):
            return self.answer(404, b'{"error":"model not found"}')
        os.remove(manifest(name))
        for digest, _ in layers(name):
            if os.path.exists(blob(digest)):
                os.remove(blob(digest))
        self.answer(200, b"{}")
class Server(socketserver.ThreadingMixIn, HTTPServer):
    daemon_threads = True
    # HTTPServer's own bind looks the address up in DNS (socket.getfqdn), which can hang for
    # minutes on CI's macOS machines: bind without it.
    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]
server = Server((host, int(port)), Handler)
print("fake ollama: listening", file=sys.stderr, flush=True)
server.serve_forever()
