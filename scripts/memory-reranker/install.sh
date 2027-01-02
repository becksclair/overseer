#!/usr/bin/env bash
# Run as the user whose GPU will serve reranks.
set -euo pipefail
cd "$(dirname "$0")"
root=$HOME/.local/share/overseer-reranker
mkdir -p "$root" "$HOME/.config/systemd/user"
uv venv --allow-existing --python 3.12 "$root/venv"
uv pip install --python "$root/venv/bin/python" torch==2.13.0 transformers==5.16.1
"$root/venv/bin/hf" download hindsight-ai/hs-rerank-1 \
    --revision 6bc7caf42bfcd5873ed76309cd0785cb1f550f51 \
    --local-dir "$root/model" config.json tokenizer.json tokenizer_config.json model.safetensors
install -m 644 reranker.py "$root/"
install -m 644 overseer-reranker.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable overseer-reranker.service
systemctl --user restart overseer-reranker.service
