"""Loopback protocol checks without CUDA, weights or a live tailnet."""

import contextlib
import http.client
import io
import json
import threading
import unittest
from unittest.mock import patch

import reranker


class TestStartup(unittest.TestCase):
    def test_warms_multiple_full_batches_with_long_texts_before_serving(self):
        batches = []
        reranker.warm_up(lambda query, docs: batches.append(docs))
        self.assertGreaterEqual(len(batches), 2)
        for docs in batches:
            self.assertEqual(len(docs), 75)
            self.assertEqual(sum(len(doc.split()) > 512 for doc in docs), 12)


class TestServer(unittest.TestCase):
    def setUp(self):
        def score(query, docs):
            if query == "busy":
                raise RuntimeError("no GPU memory")
            self.assertEqual(docs, ["second", "first"])
            return [-1.25, 4.0]

        server = reranker.Server(("127.0.0.1", 0), "127.0.0.1", score)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        self.server = server

    def send(self, query):
        client = http.client.HTTPConnection(*self.server.server_address)
        self.addCleanup(client.close)
        body = {
            "model": reranker.MODEL,
            "query": query,
            "documents": ["second", "first"],
        }
        client.request("POST", "/rerank", json.dumps(body))
        return client.getresponse()

    def test_no_wildcard_or_public_listener(self):
        for value in ("", "0.0.0.0", "192.0.2.1"):
            with (
                patch("subprocess.check_output", return_value=value),
                self.assertRaises(ValueError),
            ):
                reranker.tail_ip()

    def test_log_contains_only_request_counts_and_duration(self):
        with contextlib.redirect_stdout(io.StringIO()) as log:
            self.send("private").read()
            self.send("busy").read()
        self.assertRegex(
            log.getvalue(),
            r"^request=1 candidates=2 ms=\d+\nrequest=2 candidates=2 ms=\d+\n$",
        )

    def test_alignment_and_raw_logits(self):
        response = self.send("order")
        self.assertEqual(response.status, 200)
        self.assertEqual(
            json.load(response)["results"],
            [
                {"index": 0, "relevance_score": -1.25},
                {"index": 1, "relevance_score": 4.0},
            ],
        )

    def test_failure_is_not_an_empty_ranking(self):
        response = self.send("busy")
        self.assertEqual(response.status, 503)
        self.assertEqual(response.read(), b"")

    def test_only_the_designated_peer(self):
        self.assertFalse(self.server.verify_request(None, ("127.0.0.2", 1188)))
