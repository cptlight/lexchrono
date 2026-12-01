# Local model runtime

The public source repository does not contain the prebuilt llama.cpp binaries.

To use the optional Case Room model, build or obtain a macOS x64 or Windows x64
llama.cpp runtime and place it here:

```text
src-tauri/resources/bin/mac-x64/llama-server
src-tauri/resources/bin/win-x64/llama-server.exe
```

Model weights are not committed. LexChrono downloads and verifies the selected
Qwen3 GGUF model at runtime.
