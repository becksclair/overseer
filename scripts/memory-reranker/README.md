# Private GPU reranking

Run `bash scripts/memory-reranker/install.sh` on Asgard as the desktop user with
Tailscale, NVIDIA drivers and uv. The install downloads pinned weights and Python
packages. The user service runs offline, starts at login (at boot with lingering)
and retries every five seconds after a failure, including when Tailscale starts
late. It binds only to Asgard's Tailscale IPv4 on port 39170 and accepts only
Vesper's Tailscale IPv4. Tailscale authenticates the peer. No public listener or
model API account is involved.

Check `systemctl --user status overseer-reranker` and
`ss -ltn 'sport = :39170'` after warmup. From Vesper, check the private path with

```sh
curl -fsS --max-time 3 "http://$(tailscale ip -4 asgard):39170/rerank" \
  -H 'Content-Type: application/json' \
  -d '{"model":"hindsight-ai/hs-rerank-1","query":"studio","documents":["pottery studio"]}'
```

Hindsight 1.3.1 uses its Cohere-compatible **format** with this private URL.
In the following reranker settings, substitute the numeric Tailscale IP for
`<asgard>`. The client requires a nonempty key, ignored by the helper. Keep the
existing CPU model as member 1.

```ini
HINDSIGHT_API_RERANKER_PROVIDER=cohere
HINDSIGHT_API_RERANKER_COHERE_BASE_URL=http://<asgard>:39170/rerank
HINDSIGHT_API_RERANKER_COHERE_API_KEY=private-tailnet
HINDSIGHT_API_RERANKER_COHERE_MODEL=hindsight-ai/hs-rerank-1
HINDSIGHT_API_RERANKER_COHERE_TIMEOUT=1.5
HINDSIGHT_API_RERANKER_MAX_RETRIES=0
HINDSIGHT_API_RERANKER_1_PROVIDER=local
HINDSIGHT_API_RERANKER_1_LOCAL_MODEL=hindsight-ai/hs-rerank-1
HINDSIGHT_API_RERANKER_1_LOCAL_BATCH_SIZE=1
HINDSIGHT_API_RERANKER_1_LOCAL_BUCKET_BATCHING=true
```

The helper keeps the model warm (about 660 MiB after a burst on the 4060).
It returns the original raw scores in input order. If the GPU runs out of
memory or Asgard is unavailable, Hindsight reranks the same candidates locally.
Its timeout is per connection and per socket read. After a failure Hindsight
skips the helper for 30 seconds. Moving the daemon to another computer still
requires Asgard online for acceleration.

Check request counts, candidates and milliseconds with
`journalctl --user -u overseer-reranker -g '^request='`. Compare changes in
`hindsight_http_duration_seconds_sum` divided by changes in
`hindsight_http_duration_seconds_count` for `endpoint="/ext/overseer/v1/recall"`
on Vesper. Restore the original local provider before
`systemctl --user disable --now overseer-reranker` to avoid fallback delays.

Run the offline protocol tests with
`python3 -B -m unittest discover -s scripts/memory-reranker`.

If the graphics driver fails and the helper keeps returning 503, run `systemctl --user restart overseer-reranker`.
