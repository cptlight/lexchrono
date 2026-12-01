# Third-party notices — local Case Room

The optional Case Room uses free, local software and model weights.

## llama.cpp

- Project: https://github.com/ggml-org/llama.cpp
- License: MIT
- Bundled CPU runtime only. It listens on 127.0.0.1 and is not exposed to the network.

## Qwen3-1.7B

- Model: Qwen3-1.7B-Instruct
- Quantisation: Unsloth GGUF Q4_K_M
- Source: https://huggingface.co/unsloth/Qwen3-1.7B-GGUF
- License: Apache-2.0
- Downloaded once into the user's app-data folder. No case data is sent to the model provider.

## Case Room rule

Agents are read-only over indexed evidence, every factual statement must cite a source, and no agent can add a timeline event or document without explicit user approval.
