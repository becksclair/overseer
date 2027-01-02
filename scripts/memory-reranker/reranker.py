"""Private hs-rerank-1 endpoint for Hindsight's Cohere-compatible HTTP client."""

import ipaddress
import itertools
import json
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL = "hindsight-ai/hs-rerank-1"
PORT = 39170


def warm_up(score):
    # Exercise long inputs and the partial last batch before accepting requests.
    lengths = (
        [45] * 18
        + [75] * 19
        + [125] * 12
        + [190] * 6
        + [310] * 8
        + [567] * 10
        + [810, 850]
    )
    docs = ["studio " * length for length in lengths]
    for _ in range(2):
        score("Which studio did we book?", docs)


def load(path):
    import torch
    from transformers import AutoModelForSequenceClassification, AutoTokenizer

    tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True)
    model = (
        AutoModelForSequenceClassification.from_pretrained(path, local_files_only=True)
        .eval()
        .cuda()
    )

    @torch.inference_mode()
    def score(query, docs):
        # Group similar lengths to avoid padding every short fact to the longest.
        order = sorted(range(len(docs)), key=lambda i: len(docs[i]), reverse=True)
        scores = [0.0] * len(docs)
        for start in range(0, len(order), 4):
            group = order[start : start + 4]
            inputs = tokenizer(
                [query] * len(group),
                [docs[i] for i in group],
                padding=True,
                truncation=True,
                return_tensors="pt",
            )
            logits = model(**inputs.to("cuda")).logits.flatten().tolist()
            for i, value in zip(group, logits, strict=True):
                scores[i] = value
        torch.cuda.empty_cache()
        return scores

    warm_up(score)
    return score


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/rerank":
            return self.send_error(404)
        started = time.monotonic()
        candidates = 0
        try:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if body["model"] != MODEL:
                return self.send_error(400)
            candidates = len(body["documents"])
            scores = self.server.score(body["query"], body["documents"])
            data = json.dumps(
                {
                    "results": [
                        {"index": i, "relevance_score": s} for i, s in enumerate(scores)
                    ]
                },
                allow_nan=False,
            ).encode()
        except (KeyError, TypeError, ValueError, RuntimeError, MemoryError):
            # Hindsight retries locally. Do not log any part of the batch.
            self.send_response(503)
            data = b""
        else:
            self.send_response(200)
        ms = round(1000 * (time.monotonic() - started))
        print(
            f"request={next(self.server.requests)} candidates={candidates} ms={ms}",
            flush=True,
        )
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Server(ThreadingHTTPServer):
    def __init__(self, address, peer, score):
        self.requests = itertools.count(1)
        self.peer = peer
        self.score = score
        super().__init__(address, Handler)

    def verify_request(self, request, client_address):
        return client_address[0] == self.peer

    def handle_error(self, request, client_address):
        # A caller that has already fallen back can close during the response.
        if not isinstance(sys.exception(), ConnectionError):
            super().handle_error(request, client_address)


def tail_ip(*host):
    raw = subprocess.check_output(
        ["tailscale", "ip", "-4", *host], text=True, timeout=5
    ).strip()
    if ipaddress.IPv4Address(raw) not in ipaddress.ip_network("100.64.0.0/10"):
        raise ValueError("Missing Tailscale address")
    return raw


if __name__ == "__main__":
    with Server((tail_ip(), PORT), tail_ip("vesper"), load(sys.argv[1])) as server:
        server.serve_forever()
