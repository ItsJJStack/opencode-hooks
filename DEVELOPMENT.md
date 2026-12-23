# Development & Local AI Infrastructure

OpenCode Hooks (`@itsjjstack/opencode-hooks`) was developed through a
human-supervised, AI-assisted software engineering workflow using OpenCode V2
and a locally hosted Qwen4-35B-A3B Compact model powered by the Strata
inference engine.

The development process included implementation, testing, debugging,
integration verification, and documentation. Human supervision and external
guidance informed architectural, security, and release decisions.

This document records the final inference setup used for the development
workflow rather than the experimental configurations evaluated during model
selection.

## Hardware

The primary coding model runs on a dedicated local Linux inference server.

| Component | Specification |
|---|---|
| CPU | Intel Core i5, 8th generation |
| System memory | 32 GB RAM |
| GPU | NVIDIA GeForce RTX 3060 |
| GPU memory | 12 GB VRAM |
| Operating system | Ubuntu 26.04.1 LTS |
| System storage | NVMe SSD |
| Model storage | Dedicated SATA SSD |
| NVIDIA driver | 580.196.07 |
| CUDA version reported by NVIDIA-SMI | 13.0 |

## Software and inference configuration

| Component | Final configuration |
|---|---|
| Model | Qwen4-35B-A3B |
| Model variant | Compact |
| Architecture | Mixture of Experts (MoE) |
| Model ID | `qwen4-35b-a3b-compact` |
| Inference engine | Strata 0.1.84 |
| Engine component | `strata-q4-lite` |
| Backend | CUDA |
| Context window | 256K (262,144 tokens) |
| KV cache precision | INT8 |
| Elastic KV cache | Enabled |
| Speculative decoding | Multi-Token Prediction (MTP) |
| Speculative token parameter | 3 |
| Expert cache | Automatic |
| PLE I/O | Direct |
| Prefill parameter | 4096 |
| API | OpenAI-compatible HTTP API |
| Model routing | OmniRoute |
| Coding agent | OpenCode V2, CLI 2.6.7 |
| Plugin SDK | `@opencode/plugin@2.6.6` |
| Development workstation | Windows 11 |
| Development language | TypeScript |
| Runtime | Node.js 24 |

## Architecture

```mermaid
flowchart TD
    Developer["Developer / human review"]
    OpenCode["OpenCode V2 · Windows workstation"]
    Plugin["OpenCode Hooks"]
    OmniRoute["OmniRoute · API routing"]
    Strata["Strata · Linux inference server"]
    Model["Qwen4-35B-A3B Compact"]
    GPU["RTX 3060 · 12 GB VRAM"]

    Developer --> OpenCode
    OpenCode --> Plugin
    OpenCode --> OmniRoute
    OmniRoute --> Strata
    Strata --> Model
    Model --> GPU
```

OpenCode runs the agentic software engineering workflow and executes tools
on the development host. OmniRoute routes model requests to the inference
server, where Strata serves Qwen4-35B-A3B Compact.

OpenCode Hooks runs inside the OpenCode plugin environment. Its runtime does
not require Strata, OmniRoute, Qwen, or a specific model provider.

## Strata engine configuration

The validated Compact profile uses a 256K context window, INT8 KV cache,
automatic expert caching, and MTP specification 3.

The effective engine arguments are:

```text
--pack <compact-pack-directory>
--native <Compact.gguf>
--native-dense-gguf <Compact.gguf>
--ple-gguf <expert-weights.gguf>
--expert-profile <profile.bin>
--ple-io direct
--expert-cache auto
--kv-grow
--prefill 4096
--kv int8
--max-context 262144
--mtp <mtp-runtime-directory>
--spec 3
```

These are effective engine arguments, not a complete standalone launch
command. Model paths depend on the local installation and are represented by
placeholders. No credentials or private endpoint details are included.

The profile uses GPU-resident expert caching, system memory, and elastic KV
cache allocation to manage the available GPU memory. The expert-weight
quantization format and the INT8 KV cache are separate settings.

## Observed development throughput

Selected real OpenCode development sessions reported generation speeds of
approximately **53–74 tokens per second**. These measurements describe
individual development sessions, not a project-wide average, a controlled
server-side benchmark, or a guarantee of future performance.

Project-wide token consumption, energy use, total development time,
and cost savings were not consolidated and are therefore not reported.

## Project validation

The supplied release-readiness README records the following validation of
the plugin itself:

| Validation | Recorded result |
|---|---|
| Windows 11, Node.js 24 unit tests | 135/135 passed |
| Linux Docker, Node.js 24 unit tests | 135/135 passed |
| Strict TypeScript validation | Passed |
| Native PreToolUse and PostToolUse | Verified on Windows |
| Native Stop and SubagentStop | Verified on Windows |
| Notification — permission requests | One interactive request, one marker |
| Notification — interactive questions | Two intentional requests, two markers |
| Trusted-project activation | Verified |
| Transactional registration and subscription cleanup | Verified |
| Native OpenCode host integration on Linux | Not yet verified |

See the project's [README](../README.md) and [CHANGELOG](../CHANGELOG.md)
for the current release's validation scope and known limitations.

## Development philosophy

The project demonstrates a practical local-first approach to AI-assisted
software engineering. Generated code was subject to automated tests and
human review, with real host integration used to validate behavior where
possible.

Part of the **itsJJStack** open-source ecosystem.

**Built with local AI. Validated through software engineering.**
