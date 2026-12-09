# Qwen4-35B-A3B: local knowhow benchmark (2026-12-09)

Model: [`Qwen/Qwen4-35B-A3B`](https://huggingface.co/Qwen/Qwen4-35B-A3B), released 2026-12-03 under Apache-2.0.
- `qwen4_moe` architecture: 40 layers, 3× Gated DeltaNet + 1× sparse attention, repeated.
- 256 experts with 8 routed + 1 shared, about 3B active.
- 20B n-gram "engram" embedding table and a 2B MTP head.
- Native context is 1M tokens.

## Setup

| | |
|---|---|
| Machine | MacBook, Apple Silicon arm64, 36 GB unified memory |
| Runtime | llama.cpp **b13115** prebuilt (`llama-server` 1.1.1-dev). Qwen4 support landed in b12969, and brew's 0.5.0 is too old |
| Weights | `unsloth/Qwen4-35B-A3B-GGUF` **UD-IQ4_XS** (20.5 GB core + 11.5 GB engram table, about 32 GB total) |
| Server | `llama-server -m …UD-IQ4_XS-00001-of-00002.gguf --jinja -fa on -ngl 999 -c 65536 -np 1 --temp 0.7 --top-p 0.8 --top-k 20 --presence-penalty 1.5 --port 8081 --alias qwen4-35b-a3b` |
| Decode speed | about 46 tok/s, and the server is ready in about 40 s. Large engram tensors are lazily mmapped. The MTP layer is ignored by llama.cpp, so there is no speculative decoding |
| Harness | `knowhow-benchmarks` @ 06ab2ca (knowhow compiled from the same commit). JS, first 10 exercises, `--lazy-tools --max-turns 30 --max-time 300 --max-cost 1`, the same limits as the earlier Qwen runs |

Providers were added to `src/custom_providers.json`. That file is gitignored, so they are reproduced here:

```json
{"url":"http://localhost:8081","provider":"llamacpp","timeout":600000,
 "extra_body":{"top_k":20,"chat_template_kwargs":{"enable_thinking":false}}},
{"url":"http://localhost:8081","provider":"llamacpp_think","timeout":600000,
 "extra_body":{"top_k":20,"temperature":1.0,"top_p":0.95,"presence_penalty":0}}
```

`llamacpp` is the non-thinking setup, matching the earlier `mlx_vlm` Qwen3.6 runs. `llamacpp_think` uses the model's default thinking with effort high and Qwen's recommended thinking sampling.

## Results (JS, 10 exercises, lazy tools)

| Model | Provider / quant | Mode | Test pass | Agent success | Avg turns | Total time | In tokens | Out tokens |
|---|---|---|---|---|---|---|---|---|
| **Qwen4-35B-A3B** | llamacpp UD-IQ4_XS (local) | lazy, no-think, run 1 | **9/10** | 1.0 | 11.0 | 572 s | 899,504 | 17,357 |
| **Qwen4-35B-A3B** | llamacpp UD-IQ4_XS (local) | lazy, no-think, run 2 | **9/10** | 1.0 | 11.4 | 612 s | 932,026 | 19,825 |
| **Qwen4-35B-A3B** | llamacpp UD-IQ4_XS (local) | lazy, **thinking** | **10/10** | 1.0 | 8.1 | 552 s | 567,327 | 17,174 |
| Qwen3.6-27B-4bit | mlx_vlm (local) | lazy, no-think (2 runs) | 10/10, 10/10 | 1.0 | 10.8 / 11.1 | 2235 / 2260 s | 738k / 794k | 17.4k / 19.5k |
| Qwen3.6-27B-4bit | mlx_vlm (local) | eager (25db89a) | 9/10 | 1.0 | 8.6 | 3361 s | - | - |
| qwen3p6-plus | fireworks | lazy (5 runs) | 8, 9, 10, 10, 0* /10 | 0.9 / 0.9 / 1 / 1 / 0 | 10.1–14.7 | 406–644 s | 0.79–1.26M | 19–26k |
| qwen-3-235b-a22b-instruct-2507 | cerebras | lazy | 10/10 | 0.9 | 16.6 | 183 s | 1,540,472 | 33,489 |
| qwen3-coder-30b | lms (local) | eager (4 runs) | 7, 8, 8, 9 /10 | 1.0 | 14.5–28.9 | 3002–6083 s | - | - |
| qwen3-30b-a3b-2507 | lms (local) | eager (3 runs) | 5, 6, 8 /10 | 1.0 | 14.7–15.7 | 3160–3442 s | - | - |

\* That fireworks run failed on every exercise because of a provider error, not because of the model.

Per-exercise results for Qwen4: in both no-think runs, every exercise passed except **alphametics**. It hit the 30-turn limit with 2/9 tests passing, because the naive brute-force solver is too slow and/or wrong. With thinking on, alphametics passed 9/9 in 15 turns.

### Takeaways
- Qwen4-35B-A3B at IQ4_XS is the **best local Qwen we have run**:
  - With thinking on, it ties the Qwen3.6-27B MLX result (10/10) and uses fewer turns (8.1 vs about 11).
  - It is **about 4× faster** in wall-clock time (about 550–610 s vs about 2250 s), because only about 3B parameters are active.
- In no-think mode it is consistently 9/10. The only miss is alphametics, the one exercise that needs real algorithmic planning.
- It beats the previous local 30B-A3B generation (qwen3-30b-a3b / qwen3-coder-30b, 5–9/10, 3000–6000 s) on both accuracy and speed.
- Tool calling through llama.cpp's `--jinja` template was reliable. There were no malformed tool calls, and every exercise ended with `finalAnswer` (agent success 1.0 in all runs).

## Compatibility notes / issues found
1. **The runtime has to be new.** brew llama.cpp 0.5.0, the April mlx-lm, and vLLM 0.8.3 (and even PyPI vLLM 0.35.0) don't know `qwen4_moe`. Use llama.cpp ≥ b12969 or a vLLM nightly ≥ 0.36 dev.
2. **The thinking-off switch.** With llama.cpp, `chat_template_kwargs.reasoning_effort: "off"` raises a template error: "Conflicting thinking settings: enable_thinking=true with reasoning_effort=off". This happens because llama.cpp injects `enable_thinking=true` by default. Use `chat_template_kwargs.enable_thinking: false`, or top-level `"reasoning_effort": "none"`, instead. `reasoning_effort: "low"|"high"` inside kwargs works.
3. Thinking output arrives as `reasoning_content`, and knowhow handled it without changes.
4. **Harness in a git worktree.** `npm run dev` (ts-node) type-checks the linked `@tyvm/knowhow` sources under the benchmark's strict tsconfig and fails with TS7016/TS7006 errors. Run with `TS_NODE_TRANSPILE_ONLY=true`. This applied only to the worktree setup; no code change was needed.
5. Memory: 32 GB of weights plus a 64k context fit on the 36 GB Mac. The engram table is mmapped lazily, and memory_pressure stayed at about 10% free. No swapping stalls were observed.

## Raw results
- `06ab2ca/2026-12-09/llamacpp/llamacpp-qwen4-35b-a3b-lazy-1796848505.json`: smoke test, count=1, 1/1
- `06ab2ca/2026-12-09/llamacpp/llamacpp-qwen4-35b-a3b-lazy-1796848568.json`: no-think, run 1
- `06ab2ca/2026-12-09/llamacpp/llamacpp-qwen4-35b-a3b-lazy-1796849206.json`: no-think, run 2
- `06ab2ca/2026-12-09/llamacpp_think/llamacpp_think-qwen4-35b-a3b-lazy-1796849846.json`: thinking
