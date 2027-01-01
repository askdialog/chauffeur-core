# Third-party notices

Chauffeur Core's MIT license applies to its own code and documentation. Third-party material
retains its original license and attribution.

## Vendored source

- **OpenAI Codex protocol bindings** — `sidecar/src/agents/codex/generated/`, generated from
  codex-cli `0.167.0` with `codex app-server generate-ts`. Codex is Copyright 2025 OpenAI,
  licensed under [Apache-2.0](sidecar/licenses/codex-LICENSE); its
  [upstream notice](sidecar/licenses/codex-NOTICE) is retained alongside the license.
  Regenerating the bindings must preserve these files and update their provenance when the
  Codex version changes.

- **Playwright** — `playwright-core` `1.66.1`, compiled into the sidecar binary for Chauffeur's
  browser for agents (`sidecar/src/browser/`). Playwright is Copyright Microsoft Corporation and
  Google Inc., licensed under [Apache-2.0](sidecar/licenses/playwright-core-LICENSE); its
  [notice](sidecar/licenses/playwright-core-NOTICE) and
  [third-party notices](sidecar/licenses/playwright-core-ThirdPartyNotices.txt), with the
  [licenses of the packages its bundles inline](sidecar/licenses/playwright-core-bundled-LICENSES.txt),
  are retained alongside the license. Upgrading it must update these files.

- **sherpa-onnx 2.0.4** — the original [C header](crates/chauffeur-dictation/vendor/c-api.h)
  and the desktop preview library are Copyright (c) 2023 Xiaomi Corporation,
  [Apache-2.0](crates/chauffeur-dictation/vendor/LICENSE). Desktop packages also include
  **ONNX Runtime**, Copyright (c) Microsoft Corporation,
  [MIT](crates/chauffeur-dictation/vendor/ONNX-LICENSE). Both libraries come from the
  [upstream shared builds](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.4).

## Downloaded when the user asks for it

The daemon downloads the model and standalone recognizer from where they are published, for
dictation, once the user asks for it (`crates/chauffeurd/src/dictation.rs`).

- **Parakeet TDT 0.6B v3** — the speech model, by NVIDIA
  ([nvidia/parakeet-tdt-0.6b-v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)), licensed
  under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). It is used in the
  [conversion](https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8) the
  sherpa-onnx project publishes under the same license: exported to ONNX, its weights reduced to
  8 bits. The app names the model, NVIDIA and the license where dictation is turned on.
- **sherpa-onnx** `2.0.4` — the program that runs it
  ([k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)), licensed under Apache-2.0, with
  **ONNX Runtime** ([microsoft/onnxruntime](https://github.com/microsoft/onnxruntime)), Copyright
  Microsoft Corporation, licensed under MIT.

## Dependencies and external tools

Rust and JavaScript dependencies retain their own licenses. The lockfiles record the versions
used; their source packages supply their license texts. Core's MIT license does not relicense
Claude Code, the Claude Agent SDK, Codex, or other external tools. Building or redistributing a
bundle also requires retaining the notices of the dependencies and tools included in that bundle.
