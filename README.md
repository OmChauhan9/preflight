# Preflight

**Local-first CI pre-checks and failure diagnosis for developers and AI coding agents. No API cost with the default local Ollama model.**

[![CI](https://github.com/OmChauhan9/preflight/actions/workflows/ci.yml/badge.svg)](https://github.com/OmChauhan9/preflight/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)
[![Default Provider: Ollama ($0 Local)](https://img.shields.io/badge/default%20LLM-Ollama%20(%240%20local)-orange.svg)](https://ollama.com/)

AI coding agents and developers iterate in seconds, push a branch or open a pull request, and then wait minutes for GitHub Actions to fail on a scoped unit test, typecheck, or lint rule broken by their diff. Running the entire CI suite locally after every edit is too slow; skipping checks entirely produces broken PRs.

**Preflight** aims to close that loop before you push, with no API cost on its default local Ollama model. LLM triage took a median 2.2 s on Gemini (`mode: triage`); full-loop and default-Ollama latency not yet measured. Before you or your agent pushes code, Preflight inspects your local `git diff`, static import graph, and `.github/workflows/*.yml` definitions, asks an OpenAI-compatible LLM (defaulting to local **Ollama** with `qwen2.5-coder:7b`) which CI jobs and scoped commands are affected, executes only those workflow-derived commands locally with `shell: false`, and reports the real subprocess exit codes and speed telemetry. When remote CI has already failed, `preflight explain` diagnoses the failure log against your diff, proposes a minimal patch, and optionally reproduces the allowlisted command locally.

---

## Core Trust Invariant

> **An LLM decides *what* to check from your `git diff`, import graph, and `.github/workflows/*.yml`; real allowlisted scoped CI commands decide pass or fail via actual subprocess exit codes. Preflight never claims "CI will pass" — only "these checks passed" or "these checks failed".**

- **LLM for triage & diagnosis only:** The model maps a diff and workflow definition to the highest-signal subset of checks, or diagnoses a failure log.
- **Strict workflow-derived allowlist (`shell: false`):** Every command proposed by the model must match a tool and subcommand already defined in `.github/workflows/*.yml` (only narrowing scope to safe repository-relative file paths and a few non-filtering selection flags (e.g. pytest node IDs, jest `--testPathPattern`/`--findRelatedTests`); test filter flags (including pytest `-m`, `--lf`, `--sw`) only when CI already uses them). Unapproved binaries, shell chaining, redirection, dangerous flags, or path traversal are refused without execution and logged.
- **Exit-code-driven verdicts:** A failure always comes from a real non-zero subprocess exit code (or a timeout) in your working tree, and a pass needs a real exit `0`. The only output Preflight reads for the verdict is the zero-test check: a command that exits `0` while its output says zero tests ran (status `no_tests_ran`, e.g. vitest's `No test files found, exiting with code 0` or pytest's `no tests ran in 0.01s`) is not counted as a pass. `passed` needs at least one check with status `passed` and no failure or timeout; if another check ran zero tests, the message says so (`"these checks passed, but some ran zero tests"`). Otherwise the verdict is `no_checks_run`: `"no allowlisted checks were executed"` when nothing ran (none proposed, or all refused), or `"checks ran but no tests were executed"` when every executed check was `no_tests_ran`. `no_checks_run` exits `0`, even when files changed, so empty diffs or repos without workflows do not block pushes.

---

## How It Works (`Gather → Think → Verify` + `Explain`)

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. GATHER (Plain Code — Deterministic, 0 Tokens)                        │
│    • git diff vs base ref & changed file paths                          │
│    • Static import graph (JS/TS & Python) → transitively affected tests │
│    • Parsed .github/workflows/*.yml jobs & canonical run commands       │
│    • Deterministic 5-tier priority trimming to <= 20,000 estimated      │
│      context tokens (gathered body, chars / 4):                         │
│      (1) git diff (+ optional recent_ci_log) → (2) CI commands →        │
│      (3) changed files' tests → (4) changed files → (5) neighbors       │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 2. THINK (Single LLM Call via OpenAICompatibleClient)                   │
│    • Default: local Ollama (qwen2.5-coder:7b, $0, no API key needed)    │
│    • Or any preset: groq, gemini, openrouter, openai, cerebras, custom  │
│    • Context body: <= 20,000 est. tokens (+ prompt header) | out: 1,500 │
│    • Reasoning: off by default (opt-in via --think)                     │
│    • Plain-text JSON contract validated against schema + at most 1 retry│
│      { likely_failures[], affected_jobs[], commands[], notes }          │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 3. VERIFY (Plain Code — Safe Subprocess Execution, shell: false)        │
│    • Enforce workflow-derived command allowlist (same tool + subcommand,│
│      narrower safe file paths and a few non-filtering selection flags,  │
│      e.g. pytest node IDs, jest --testPathPattern /                     │
│      --findRelatedTests)                                                │
│    • Refuse & log any unapproved command, flag, or shell metacharacter  │
│    • Run approved commands with per-command timeouts (default 60s)      │
│    • Verdict from real exit codes ("these checks passed / failed" or    │
│      explicit "no allowlisted checks were executed"; never reports a    │
│      pass when no allowlisted command executed or every command that    │
│      ran exited 0 but reported zero tests (status no_tests_ran))        │
│    • Render Speed & Telemetry Panel (tokens, tok/s, stage wall times)   │
└─────────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────────┐
│ 4. EXPLAIN (preflight explain <CI log URL or file>)                     │
│    • Read failing CI log (local file or GitHub Actions URL) + local diff│
│    • Single LLM call → root_cause + failing_command + suggested_patch   │
│      + explanation                                                      │
│    • Re-run allowlisted failing command locally unless --no-verify      │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## $0 Local-First Default & Supported Providers

Preflight uses a single provider-agnostic `OpenAICompatibleClient` (`POST {baseUrl}/chat/completions`). By default it connects to **local Ollama** (`http://localhost:11434/v1`) with **`qwen2.5-coder:7b`**, requiring **no API key and $0** to run. Switch providers at any time via `--provider <preset>`, `PREFLIGHT_PROVIDER`, `~/.config/preflight/.env`, or an explicit `--env-file <path>`.

To create `~/.config/preflight/.env`, see the env-file step after cloning in [Prerequisites & Installation](#1-prerequisites--installation).

| Preset (`--provider`) | Default Base URL | Default Model (`--model`) | Auth Env Var | Cost / Tier Notes |
| :--- | :--- | :--- | :--- | :--- |
| **`ollama`** *(default)* | `http://localhost:11434/v1` | `qwen2.5-coder:7b` | `OLLAMA_API_KEY` *(optional)* | **$0 local-first** on your machine via [Ollama](https://ollama.com/) |
| **`groq`** | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile` | `GROQ_API_KEY` | Cloud LPU inference (provider free tier subject to change) |
| **`gemini`** | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-3.5-flash-lite` | `GEMINI_API_KEY` | Google AI Studio API (provider free tier subject to change) |
| **`openrouter`** | `https://openrouter.ai/api/v1` | `qwen/qwen-2.5-coder-32b-instruct:free` | `OPENROUTER_API_KEY` | OpenRouter catalog (`:free` model availability subject to change) |
| **`openai`** | `https://api.openai.com/v1` | `gpt-4o-mini` | `OPENAI_API_KEY` | Standard OpenAI pay-as-you-go API |
| **`cerebras`** | `https://api.cerebras.ai/v1` | `llama-3.3-70b` | `CEREBRAS_API_KEY` | Wafer-scale inference with server `time_info` telemetry |
| **`custom`** | `PREFLIGHT_BASE_URL` *(required)* | `PREFLIGHT_MODEL` *(required)* | `PREFLIGHT_API_KEY` *(optional)* | Any OpenAI-compatible server (vLLM, LM Studio, llama.cpp, LiteLLM) |

Configuration precedence: CLI flags (`--provider`, `--model`, `--env-file`) → generic env vars (`PREFLIGHT_PROVIDER`, `PREFLIGHT_MODEL`, `PREFLIGHT_BASE_URL`, `PREFLIGHT_API_KEY`) → provider-specific env vars (`OLLAMA_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `CEREBRAS_API_KEY`, used only with the preset's default base URL) → built-in preset defaults (`ollama`). See [`docs/notes/providers.md`](./docs/notes/providers.md) for source-verified endpoint documentation, rate-limit behavior, and payload details.

---

## Quickstart & CLI Reference

### 1. Prerequisites & Installation

- **Node.js `>=22`** and **Git**
- *(Optional)* **GitHub CLI (`gh`)** — required when passing a GitHub Actions run/job URL to `preflight explain <GitHub Actions URL>`
- For the default **$0 local workflow**, install [Ollama](https://ollama.com/), ensure Ollama is running (`ollama serve` or the Ollama desktop app), and pull the default coding model. `ollama serve` runs in the foreground, so run `ollama pull` in a second terminal:

```bash
ollama serve                # or launch the Ollama desktop app
# in a second terminal:
ollama pull qwen2.5-coder:7b
```

Clone, build, and link Preflight:

```bash
git clone https://github.com/OmChauhan9/preflight.git
cd preflight
npm install
npm run build
npm link
```

To use a cloud provider, create the auto-loaded env file from the checkout's `.env.example` template (still inside the `preflight` directory), then edit it to set your provider and key:

```bash
mkdir -p ~/.config/preflight && cp .env.example ~/.config/preflight/.env
```

Verify the CLI is available:

```bash
preflight --help
```

If you prefer not to link globally with `npm link`, invoke Preflight via `npx` or directly from the built checkout:

```bash
# inside another repository, install your built checkout as a local dev dependency:
npm install --save-dev /path/to/preflight
npx --no-install preflight --help
# or inside the Preflight repository checkout itself
# (from another repo, pass node /path/to/preflight/dist/cli.js --help):
node dist/cli.js --help
```

### 2. Commands & Usage Examples

All four CLI commands are live in `v0.1.0`:

```bash
# 1. Run scoped CI pre-checks on your working tree diff (local Ollama by default)
preflight check
preflight check --json
preflight check --base origin/main --timeout 60
preflight check --log ./ci-failure.log --json
# the --env-file path must exist: Node itself rejects a missing --env-file path before Preflight starts
preflight check --env-file ~/.config/preflight/.env
GROQ_API_KEY=... preflight check --provider groq
GEMINI_API_KEY=... preflight check --provider gemini
OPENROUTER_API_KEY=... preflight check --provider openrouter
preflight check --provider ollama --model qwen2.5-coder:14b --think

# 2. Explain a CI failure log (local file or GitHub Actions run/job URL)
preflight explain ./ci-failure.log
preflight explain ./ci-failure.log --json
preflight explain https://github.com/owner/repo/actions/runs/123456789
preflight explain ./ci-failure.log --base origin/main --timeout 60 --no-verify

# 3. Install the optional local git pre-push hook
preflight init --hook
preflight init --hook --force          # overwrite an existing custom pre-push hook
preflight init --hook --json

# 4. Run the curated benchmark triage suite and emit metrics
#    (default: scores against each case's real .github/workflows at head_sha, fetched with `gh`)
preflight bench --provider ollama --out /tmp/preflight-bench
preflight bench --no-llm --out /tmp/preflight-bench-baseline   # built-in no-LLM baseline, no API key
preflight bench --status fail --language typescript --limit 5 --json
preflight bench --case fail-01-express-pr-7531 --cases-dir bench/cases
# reproduce the committed bench/results/ run (LEGACY hand-curated command table)
preflight bench --baseline table --provider gemini --delay 4200 --out /tmp/preflight-bench
```

`bench/results/` holds the committed benchmark run, so write new runs elsewhere; `preflight bench` refuses to write `--out` output when any case errors or no case matches. The default real-workflow mode needs an installed, authenticated GitHub CLI (`gh auth login`) unless the workflow cache is already warm.

### 3. CLI Options Reference

| Option | Commands | Description |
| :--- | :--- | :--- |
| `--provider <preset>` | `check`, `explain`, `bench` | LLM provider preset: `ollama` *(default)*, `groq`, `gemini`, `openrouter`, `openai`, `cerebras`, `custom` |
| `--model <name>` | `check`, `explain`, `bench` | Override the provider model name |
| `--env-file <path>` | all commands | Load environment variables from an explicit `.env` file (Preflight auto-loads `~/.config/preflight/.env`, not repo-local `.env`) |
| `--base <ref>` | `check`, `explain` | Git base ref to diff against *(default: auto-detect)* |
| `--log <file>` | `check` | Attach a recent CI failure log file to check context |
| `--timeout <seconds>` | `check`, `explain` | Per-command verification timeout in seconds *(default: `60`)* |
| `--no-verify` | `explain` | Skip local reproduction check during `explain` |
| `--hook` | `init` | Install the git `pre-push` hook *(required for `preflight init --hook`)* |
| `--force` | `init` | Overwrite an existing custom `pre-push` hook |
| `--cases-dir <dir>` | `bench` | Benchmark cases directory *(default: `bench/cases`)* |
| `--case <id>` | `bench` | Run a single benchmark case by ID |
| `--status <fail\|pass\|all>` | `bench` | Filter benchmark cases by status *(default: `all`)* |
| `--language <lang>` | `bench` | Filter benchmark cases by language (`javascript`, `typescript`, `python`) |
| `--limit <n>` | `bench` | Limit the number of benchmark cases to run |
| `--delay <ms>` | `bench` | Delay in milliseconds between benchmark cases *(default: `0`)* |
| `--out <dir>` | `bench` | Write `summary.md` and `results.json` to directory |
| `--baseline <workflows\|table>` | `bench` | Where bench CI commands come from: `workflows` *(default)* fetches each case's real `.github/workflows/*.yml` at `head_sha` with read-only `gh api` requests; `table` is the LEGACY hand-curated command table, kept only to reproduce the committed run |
| `--workflows-cache <dir>` | `bench` | Cache for fetched workflow files *(default: `~/.cache/preflight-bench`; must be outside the repository; cannot be combined with `--baseline table`)* |
| `--no-llm` | `bench` | Bench the built-in no-LLM baseline (the first 8 allowed workflow commands, every changed file) through the same scorer; needs no API key and cannot be combined with `--provider`, `--model`, `--think`, `--delay` or `--env-file` |
| `--json` | all commands | Emit machine-readable, secret-redacted JSON output |
| `--think` | `check`, `explain`, `bench` | Enable model reasoning mode (`reasoning_effort: "low"`; `reasoning_format: "parsed"` sent only to `groq`/`cerebras`) |
| `-h`, `--help` | global | Show CLI usage and available options |

---

## JSON Output & Speed Telemetry

Passing `--json` emits a secret-redacted JSON payload tailored for AI coding agents and automation:

- **Top-level `preflight check --json` fields:** `verdict` (`"passed"` | `"failed"` | `"no_checks_run"`), `verdictMessage` (`"these checks passed"` | `"these checks passed, but some ran zero tests"` | `"these checks failed"` | `"no allowlisted checks were executed"` | `"checks ran but no tests were executed"`), `baseRef`, `changedFiles[]`, `gather`, `think`, `thinkAttempts`, `verify`, and `telemetry`. The verdict is `failed` when any executed check failed or timed out; otherwise `passed` only when at least one check has status `passed`; otherwise `no_checks_run`, meaning no allowlisted check executed (`"no allowlisted checks were executed"`) or every executed check had status `no_tests_ran` (`"checks ran but no tests were executed"`). A `passed` verdict where some other check was `no_tests_ran` carries `"these checks passed, but some ran zero tests"`.
- **Verification details (`verify`):**
  - `verify.results[]`: Each entry contains `command`, `status` (`"passed"` | `"failed"` | `"timed_out"` | `"refused"` | `"no_tests_ran"`), `exitCode` (`number | null`), `durationMs`, `stdout`, `stderr`, plus optional `matchedWorkflowCommand` or `refusalReason`. `no_tests_ran` (shown as `NO TESTS` in the terminal report) means the command exited `0` but its output said zero tests ran (for example vitest/jest `passWithNoTests`, pytest `no tests ran`, `node --test` reporting `tests 0`, or `go test` `[no test files]`) and nothing in the output said a test ran; it is not counted as a pass.
  - `verify.refusedCommands[]`: Array of `{ command, reason }` for every command rejected by the workflow allowlist.
- **Speed & Telemetry (`telemetry`):** Records `provider`, `model`, `base_url` (sanitized), `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`), `tok_per_s` and `tok_per_s_source` (`"time_info"` | `"wall_time"` | `null`), optional provider `time_info`, and stage wall times in `timing_ms` (`gather_ms`, `think_ms`, `verify_ms`, `total_wall_ms`). In human-readable mode, every `check` and `explain` run renders the equivalent **Speed & Telemetry** panel.
- **Exit codes:**
  - `preflight check`: exits `0` for `passed` or `no_checks_run`; exits `1` for `failed` or CLI/validation/runtime errors.
  - `preflight explain`: exits `0` on valid diagnosis output; exits `1` on CLI, log-loading, validation, or runtime errors.
  - `preflight init --hook`: exits `0` on `installed`, `updated`, or `already_installed`; exits `1` if not inside a git repo or if a custom `pre-push` hook exists without `--force`.
  - `preflight bench`: exits `0` when `metrics.errors === 0`; exits `1` when any benchmark case errors or a CLI error occurs.
  - Exception for all commands: if the `--env-file` path does not exist, Node itself exits `9` before Preflight starts.

*Illustrative `preflight check --json` format example (schema illustration only — not a live benchmark run):*

```json
{
  "verdict": "passed",
  "verdictMessage": "these checks passed",
  "baseRef": "origin/main",
  "changedFiles": ["src/clients/http.ts"],
  "gather": {
    "estimatedTokens": 1840,
    "truncatedSections": [],
    "workflowCommandCount": 3,
    "affectedTestCount": 1
  },
  "think": {
    "likely_failures": [
      {
        "category": "test",
        "target": "test/client.test.ts",
        "reason": "Diff modifies HTTP retry backoff logic imported by test/client.test.ts"
      }
    ],
    "affected_jobs": ["test", "typecheck"],
    "commands": ["npx vitest run test/client.test.ts", "npm run typecheck"],
    "notes": "Scoped unit test and typecheck derived from CI workflow."
  },
  "thinkAttempts": 1,
  "verify": {
    "verdict": "passed",
    "verdictMessage": "these checks passed",
    "results": [
      {
        "command": "npx vitest run test/client.test.ts",
        "status": "passed",
        "exitCode": 0,
        "durationMs": 420,
        "stdout": "...",
        "stderr": "",
        "matchedWorkflowCommand": "npx vitest run"
      }
    ],
    "refusedCommands": [],
    "durationMs": 420
  },
  "telemetry": {
    "provider": "ollama",
    "model": "qwen2.5-coder:7b",
    "base_url": "http://localhost:11434/v1",
    "usage": { "prompt_tokens": 1840, "completion_tokens": 128, "total_tokens": 1968 },
    "tok_per_s": 58.2,
    "tok_per_s_source": "wall_time",
    "time_info": null,
    "timing_ms": { "gather_ms": 42, "think_ms": 2200, "verify_ms": 420, "total_wall_ms": 2662 }
  }
}
```

---

## Security & Hardening

Preflight treats LLM output, repository diffs, and CI logs as untrusted input:

- **Workflow-derived allowlist with `shell: false`:** Commands are tokenized without a shell and executed via `child_process.spawn(binary, args, { shell: false })` only after matching a canonical tool + subcommand parsed from `.github/workflows/*.yml`. Unmodeled tools and runners default to **exact-match-only**, and shell builtins such as `cd` are dropped.
- **Metacharacter, chaining, redirection, argfile & path-traversal blocking:** Refuses `;`, `&&`, `||`, `|`, `` ` ``, `$(...)`, `${...}`, `>`, `<`, newlines/NUL bytes, inline `KEY=VAL` env assignments, `@args.txt` argfiles, and `..` path traversal — including URI schemes (`file:`, `http://`, etc.), colon/pytest-node external paths, Windows drive letters, comma-delimited arguments, and multi-equals payloads.
- **Verbatim baseline flags & binary/target-swap prevention:** Every flag inherited from the matched baseline CI command is **preserved verbatim** (preventing flag stripping such as dropping `--check` or `--strict`); weakening/dangerous flags (such as `--eval`, `--require`, `--config`, `--fix`, `--write`, `--updateSnapshot`, `--exit-zero`) are blocked unless verbatim in CI; Python interpreter binary path swaps (e.g., `/tmp/evil/python -m pytest`) are blocked; and interpreters (`node`, `python`, `sh`, `bash`, etc.), package-manager mutation subcommands, and task runners (`make`, `just`, `rake`, `git`, `curl`, `docker`, etc.) require exact workflow matches.
- **Test-name filters only when CI uses them:** Test-name filter flags (Vitest/Jest `-t` / `--testNamePattern`, pytest `-k`, Mocha `--grep`) are refused unless the matched workflow command already uses them.
- **Test-runner targets must look like tests:** Positional arguments to `vitest` and `jest` (including `--testPathPattern` values), to runners that import every file they are given (`pytest`, `mocha`, `ava`, `tape`, `node --test`, ...), and to `package.json` scripts that run any of these, must look like test files or test directories: a vitest/jest filter that matches no test can still exit `0` under `passWithNoTests` (a CLI flag or a config setting Preflight cannot see), and the other runners would execute a non-test file. pytest `-m` (a marker filter) and `--lf`/`--last-failed`/`--sw`/`--stepwise` (which skip tests that passed before) are refused unless the CI command already has them, like test-name filters, because they can leave out the failing test and still exit `0`. The exemptions are `vitest related` and `--findRelatedTests`, whose positionals are source files; a related run that finds no test is reported as `no_tests_ran`, not as a pass.
- **Never-run list for publish, release, deploy, write and privileged commands:** `NEVER_RUN_LOCALLY_RULES` in `src/verify/never-run.ts` refuses these even when a workflow runs exactly the same command, because locally they would act with your own credentials or change your checkout: privilege escalation (`sudo`, `doas`, `su`), package-registry and marketplace publishing and account commands (for example `npm`/`pnpm`/`yarn`/`bun` `publish`, `version`, `login`, `changeset publish`/`version`, `semantic-release`, `twine upload`, `cargo publish`, `vsce publish`), every `git` command that is not read-only (only `diff`, `status`, `log`, `show`, `ls-files`, `rev-parse`, `fetch` and similar run; `push`, `tag`, `commit`, `checkout`, `clean`, `config`, ... are refused), every `gh` command that writes (only read-only ones such as `pr view`/`list`/`checks`, `run view` and `api` GETs without fields run), container registries (`docker`/`podman` `push` and `login`, `skopeo copy`), hosting and deploy CLIs (`wrangler deploy`, `vercel`, `netlify deploy`, `firebase deploy`, `fly`, `heroku`, `serverless`/`sam`/`cdk` deploy, `helm install`/`upgrade`, `terraform`/`tofu` `apply`/`destroy`, `pulumi up`), cloud and cluster CLIs (`aws`, `gcloud`, `az`, `kubectl`), and scripts or task-runner targets whose name contains `publish`, `release` or `deploy` as a word (`ci:publish`, `docs:deploy`, `publishToMavenCentral`, `mvn deploy`, `make release`, `nx run-many -t deploy`) or that run such a script by path (`./scripts/release.sh`, `bash scripts/deploy.sh`, `node scripts/publish.mjs`). Names that start with a check word (`test:release-notes`) are checks. Matching is token based, so the tool is also found behind wrappers such as `npx` or `pnpm exec` and inside a quoted `sh -c "..."`; test-filter values (`--grep publish`), workspace names (`--filter release-tools`) and test paths (`test/sudo`) do not count.
- **Env isolation & exfiltration defense:** Repo-local `.env` files in the analyzed repository are **not** auto-loaded (opt in explicitly via `--env-file <path>` or store keys in `~/.config/preflight/.env`); custom `PREFLIGHT_BASE_URL` overrides never silently pair with a preset's provider-specific key (requiring explicit `PREFLIGHT_API_KEY`); and child CI verification subprocesses, like the `gh` processes `explain` and `bench` run, have LLM API key environment variables stripped before spawn.
- **Hardened Gather & honest `no_checks_run` Verify:** Gather diffs against `git merge-base`, ignores diff-like lines inside `@@` hunk bodies, skips non-POSIX `shell:` workflow steps, and blocks symlinks resolving outside the repository root. Workflow files are parsed with `js-yaml` 4's default (safe) schema, so anchors, aliases, merge keys and flow-style steps work, while a file that does not parse (duplicate keys, tab indentation, several documents, unknown tags, ...) yields no commands at all (fail closed). If `.github/workflows/*.yml` yields no valid CI commands, every proposed command is refused without execution and `Verify` returns `verdict: "no_checks_run"` (`"no allowlisted checks were executed"`) rather than running unverified commands or reporting a pass. The CLI exits `0` on `no_checks_run`, meaning no allowlisted checks were executed (none proposed, or all refused), even when files changed, so empty diffs or repos without workflows do not block pushes.
- **Secret redaction & rate-limit resilience:** Configured API keys, `Bearer` tokens, `Authorization` headers, and sensitive URL query parameters are scrubbed to `[REDACTED]` across terminal reports, `--json` output, `--out` benchmark artifacts, and errors (preserving JSON delimiters around redacted values). `OpenAICompatibleClient` enforces a process-wide single-flight FIFO queue (`concurrency = 1`) and retries transient HTTP `429` (rate limit) and `503` (service unavailable) responses, honoring `Retry-After` headers (delta-seconds or HTTP-date / ISO-8601) up to `60s` (bounded by remaining request timeout) with jittered exponential backoff capped at `10s`.
- **Adversarially verified test suite:** Protected by **1036 Vitest unit and adversarial security tests across 26 test files**, including dedicated allowlist, gather, env-isolation, redaction, and injection tests in `test/adversarial.test.ts`, verified on every PR by GitHub Actions ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)).

---

## AI Coding Agent Skill & Git Hook

### Portable Agent Skill (`skills/preflight/SKILL.md`)

Preflight ships with a portable [Agent Skills](https://agentskills.io) definition at [`skills/preflight/SKILL.md`](./skills/preflight/SKILL.md) that instructs coding agents to run `preflight check --json` (with fallbacks to `npx --no-install preflight check --json` and, inside a Preflight checkout, `node dist/cli.js check --json`) after edits and act on verbatim exit-code-backed results before committing or pushing:

- **Claude Code:** Copy or symlink `skills/preflight` to `.claude/skills/preflight`
- **OpenAI Codex:** Copy or symlink `skills/preflight` to `.codex/skills/preflight` (or `.agents/skills/preflight`)
- **Cursor:** Copy or symlink `skills/preflight` to `.cursor/skills/preflight` (or `.agents/skills/preflight`)
- **OpenClaw:** Copy or symlink `skills/preflight` to `<workspace>/skills/preflight` (or `~/.openclaw/skills/preflight`)
- **Antigravity:** Copy or symlink `skills/preflight` to `.agent/skills/preflight`

### Optional Git `pre-push` Hook (`preflight init --hook`)

For automatic enforcement on every `git push` — across standard repositories, custom `git config core.hooksPath` directories (e.g., Husky/Lefthook), git worktrees, and submodules — run:

```bash
preflight init --hook
```

This installs a Preflight-managed executable `pre-push` hook (in `core.hooksPath` when configured, otherwise `.git/hooks/pre-push`) that runs `preflight check` (falling back to a local `./node_modules/.bin/preflight` install) and aborts pushes on non-zero exit codes. Existing custom hooks are protected unless you pass `--force`, and any push can be bypassed explicitly with `git push --no-verify`.

> **Warning:** The hook needs `preflight` on your `PATH` (for example via `npm link`) or in `./node_modules/.bin`. Otherwise it blocks every push, printing a hint to bypass with `git push --no-verify`.

See [`docs/agent-setup.md`](./docs/agent-setup.md) and [`docs/notes/agent-integrations.md`](./docs/notes/agent-integrations.md) for full per-agent installation steps and `--json` decision rules.

---

## Verified Benchmark Corpus (`bench/`)

Preflight includes a curated, hand-verified benchmark corpus of **35 real public GitHub Pull Request CI runs** in `bench/cases/*.json` across **10 open-source JavaScript/TypeScript and Python repositories**:

- **25 Failed-CI PRs (`fail-01` .. `fail-25`):** 13 unit test failures (`unit_test`), 5 typecheck failures (`typecheck`), and 7 lint/format failures (`lint_format`). Every case is dual-verified against both the verbatim GitHub Actions failure log and the exact commit diff (`base_sha..head_sha`) to confirm the failure was caused directly by the PR's code changes.
- **10 Passing-CI PRs (`pass-01` .. `pass-10`):** Clean passing PRs from the same 10 repositories (`expressjs/express`, `colinhacks/zod`, `unjs/h3`, `fastify/fastify`, `axios/axios`, `pallets/werkzeug`, `pallets/jinja`, `pallets/click`, `encode/httpx`, `pydantic/pydantic-settings`) to evaluate false-alarm rate and check scoping precision.
- **2 Manual Scoped Reproductions:** Manual scoped reproductions (not executed by Preflight; Preflight's allowlist would refuse these commands against these repos' workflows), documented in [`bench/REPRO.md`](./bench/REPRO.md):
  - `fail-01-express-pr-7531` (`expressjs/express#7531`): reproduces exit code `9` in **`0.84s`** via `npx mocha test/app.listRoutes.js`.
  - `fail-10-werkzeug-pr-3269` (`pallets/werkzeug#3269`): reproduces exit code `1` in **`0.80s`** via `pytest tests/sansio/test_accept_mimetype_cases.py`.

### Bench Modes: Real Workflows (Default) vs. Legacy Table

`preflight bench` runs in `mode: triage`: the model sees the changed file paths and a list of CI commands, proposes scoped commands, and nothing is executed. By default the CI commands are the real ones: for every case the bench fetches the repository's `.github/workflows/*.yml` at the case's `head_sha` with read-only `gh api` requests (cached outside the repository in `~/.cache/preflight-bench/`, override with `--workflows-cache <dir>`), shows the model those workflow commands the way `preflight check` would, and checks every proposal against the real allowlist. `--baseline table` selects the LEGACY hand-curated per-repo table in `src/bench/scorer.ts`, which includes commands absent from the repos' workflows.

- **Scoring** uses the same command planner as `check` (`planCommands` in `src/verify/plan.ts`), including its 8-command cap (`DEFAULT_MAX_COMMANDS`): allowed commands past the cap are listed as refused with the cap reason, but not counted as allowlist refusals. The bench has no checkout, so it cannot read `package.json`: arguments to a package script are checked against a guess from the script's name (`build`/`typecheck`-style scripts are exact-match only, `test`/`unit`-style scripts take only test-like targets), and scoped paths are not checked on disk.
- **Metrics:** recall over catchable failing cases (a failing case whose failing command is run by a workflow action such as `pre-commit/action`, not by a `run:` step, is uncatchable by design, listed separately and excluded from the denominator), precision (`caught / (caught + false alarms)`), false-alarm rate, the `no_checks_run` count (cases where no proposed command was allowed), and every case's allowed and refused commands.
- **No-LLM baseline:** `--no-llm` runs the built-in baseline (propose the first 8 allowed workflow commands, flag every changed file) with no API key, and every model run also prints the baseline row next to the model's.

**No model run in real-workflow mode has been committed yet; the published model results below are the legacy-table run.** The real-workflow no-LLM baseline is committed in [`bench/results/real-workflows-no-llm/`](./bench/results/real-workflows-no-llm/summary.md) (`summary.md`, `results.json`), recorded with `node dist/cli.js bench --no-llm --out bench/results/real-workflows-no-llm` (needs `gh` unless the cache is warm; no LLM calls):

| Metric (no-LLM baseline, real workflows) | Printed Value |
| :--- | :--- |
| **Recall (caught / catchable)** | `21 / 21 (100.0%) [missed 0/21]` |
| **Uncatchable by design** | `4 (excluded from the recall denominator)` |
| **Target Hit (diagnostic)** | `25 / 25 (100.0%)` |
| **False alarms (pass)** | `10 / 10 (100.0%)` |
| **Precision** | `21 / 31 (67.7%)` |
| **Allowlist refusals** | `0` |
| **no_checks_run** | `0 / 35 (0.0%)` |
| **Errors** | `0` |

The baseline gets that recall by proposing nearly every allowed workflow command: its `summary.md` reports `allowed_commands_proposed` as `224 (6.4 per case)`, a cost proxy (a strategy that proposes more allowed commands runs more of the CI). Before the never-run list refused write commands, this was `227`: it counted zod's `git checkout -B`, `git config` and `git add` steps and httpx's `scripts/publish` as allowed.

### Live Benchmark Results (`gemini / gemini-3.5-flash-lite`, `mode: triage`, legacy table)

Recorded on `2026-11-26T17:06:10.089Z` via `node dist/cli.js bench --provider gemini --delay 4200 --out bench/results` (Gemini Free Tier, `$0`, `https://generativelanguage.googleapis.com/v1beta/openai`), when the hand-curated table was the only command source; today the same run needs `--baseline table`. Full per-case tables and raw telemetry are committed verbatim in [`bench/results/summary.md`](./bench/results/summary.md) and [`bench/results/results.json`](./bench/results/results.json).

- **One-Command Reproduction (legacy table):**
  ```bash
  # Local $0 Ollama (requires `ollama serve` + `ollama pull qwen2.5-coder:7b`)
  npm run bench -- --baseline table --out /tmp/preflight-bench

  # Reproduce the published $0 Gemini Free Tier run (requires GEMINI_API_KEY)
  npm run bench -- --baseline table --provider gemini --delay 4200 --out /tmp/preflight-bench

  # Quick single-case smoke check
  npm run bench -- --provider gemini --case fail-01-express-pr-7531 --json
  ```
- **Recorded Benchmark Machine & Runtime:** Apple M3 Pro (11-core CPU, `arm64`), 18 GiB unified memory, macOS `26.5.2` (Darwin `25.5.0`), Node.js `v26.13.0`, npm `11.20.0` (CI verified on `ubuntu-latest` with Node.js `22`).

> **Scope Note (`mode: triage`, legacy table):** This run evaluated static Stage 2 (`Think`) predictions and Stage 3 (`Verify`) allowlist validation against the hand-curated per-repo baseline table (`src/bench/scorer.ts`, now `--baseline table`), which includes commands absent from the repos' workflows, using case metadata (`changed_files`, `workflow_file`) without leaking ground-truth status, logs, or root-cause labels. This is distinct from local repository checkout and subprocess execution (see [`bench/REPRO.md`](./bench/REPRO.md) for two manual scoped reproductions (not executed by Preflight; Preflight's allowlist would refuse these commands against these repos' workflows)).
>
> Replayed against the repos' actual workflow files at each case's head SHA, the same predictions catch 11/25 with 44 refusals; the model saw the bench table in its prompt, so this replay is indicative, not a re-run.

| Metric | Measured Value |
| :--- | :--- |
| **Total Cases** | `35` (`25` failed, `10` passing across 10 JS/TS & Python repos) |
| **Caught (an allowlisted command matching (or scoped from) the failing CI command)** | **`15 / 25` (`60.0%`)** |
| **Target Hit (diagnostic, grounded in `root_cause_label`)** | **`22 / 25` (`88.0%`)** |
| **Missed** | **`10 / 25` (`40.0%`)** |
| **Static-Triage False Alarms (passing PRs, `likely_failures.length > 0`)** | **`10 / 10` (`100.0%`)** |
| **Allowlist Refusals** | **`3`** (`fail-08`, `fail-21`, `pass-03`) |
| **Errors** | **`0`** |
| **Latency (median / p95 wall; median think)** | **`2,218.9 ms`** / **`4,344.1 ms`** (`2,218.4 ms` think) |
| **Median Throughput** | **`93.7 tok/s`** |
| **No-LLM baseline, legacy table** (propose the first 8 allowed table commands, list every changed file) | `25/25` caught, `25/25` target hit, `10/10` false alarms ([`bench/scripts/no-llm-baseline.mjs`](./bench/scripts/no-llm-baseline.mjs), a wrapper over `preflight bench --no-llm --baseline table`) |

Target Hit (22/25) can't be re-scored from the committed results.json, which stores only likelyFailureCount; future runs also persist likely_failures.

#### Per-Category Breakdown (25 Failed Cases)

| Failure Category | Caught (allowlisted command matching or scoped from the failing CI command) | Target Hit (Diagnostic) |
| :--- | :---: | :---: |
| **`typecheck`** | `5 / 5` (`100.0%`) | `5 / 5` (`100.0%`) |
| **`lint_format`** | `7 / 7` (`100.0%`) | `5 / 7` (`71.4%`) |
| **`unit_test`** | `3 / 13` (`23.1%`) | `12 / 13` (`92.3%`) |
| **Total** | **`15 / 25` (`60.0%`)** | **`22 / 25` (`88.0%`)** |

**Honest Interpretation:**

- **CI command vs. other scoped test runner (`unit_test`):** Allowlisted commands matching (or scoped from) the failing CI command occurred on `3 / 13` `unit_test` cases (`fail-02`, `fail-09`, `fail-16`). On all 10 remaining `unit_test` cases (`fail-01`, `fail-03`, `fail-06`, `fail-07`, `fail-10`, `fail-15`, `fail-19`, `fail-21`, `fail-23`, `fail-24`), the model selected a scoped underlying test runner allowlisted by the bench table (e.g., `npm test test/app.listRoutes.js`, `pnpm test`, `pytest tests/sansio/test_accept_mimetype_cases.py`, `pytest tests/test_source_cli.py`) rather than the repository's CI wrapper (`npm run test-ci`, `nub run test`, `uv run ... tox run`, `make test`).
- **Why static-triage false alarms are `10 / 10` (`100.0%`):** Without diff hunks or local command execution, the static triage call sees only changed file paths and baseline CI commands, so it conservatively emits affected test/lint targets (`likely_failures.length > 0`) on every passing PR. This directly underscores Preflight's [Core Trust Invariant](#core-trust-invariant): real pass/fail verdicts must come 100% from executed subprocess exit codes, never LLM triage predictions alone.
- **Allowlist enforcement (`3` refusals, `0` errors):** Across 35 cases, Stage 3 refused 3 unapproved proposals (`fail-08`, `fail-21`, `pass-03`) with zero runtime or schema errors.

---

## Current Status (`v0.1.0`)

- **Pipeline & CLI:** Complete `Gather → Think → Verify`, `Explain`, `init --hook`, and `bench` commands (`npm run bench`) backed by a single provider-agnostic `OpenAICompatibleClient` (7 built-in presets, `$0` local Ollama default).
- **Security & Correctness:** Workflow-derived `shell: false` allowlist, verbatim baseline flag retention, env isolation (`~/.config/preflight/.env` / `--env-file`), child-process API key stripping, secret redaction, `core.hooksPath` resolution, non-POSIX workflow `shell:` filtering, and Python multiline triple-quote import lexing.
- **Verification & CI:** **1036 Vitest unit and adversarial security tests across 26 test files** passing on every pull request via [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) (`lint`, `typecheck`, `build`, `test`).
- **Benchmarks:** 35-PR curated corpus (`bench/cases/`), 2 manual scoped reproductions (not executed by Preflight; Preflight's allowlist would refuse these commands against these repos' workflows) ([`bench/REPRO.md`](./bench/REPRO.md)), and a committed live `$0` Gemini Free Tier triage run ([`bench/results/summary.md`](./bench/results/summary.md), [`bench/results/results.json`](./bench/results/results.json)). *(Other presets — `ollama`, `groq`, `openrouter`, `openai`, `cerebras`, `custom` — are unit-tested with mocked `fetch` and can be benchmarked anytime with `npm run bench -- --provider <preset> --out /tmp/preflight-bench` (real-workflow mode; add `--baseline table` to compare with the committed run).)*

### Future Work

Planned capabilities not yet implemented in `v0.1.0`:

1. **Deterministic Zero-LLM Planner for `check`, `--dry-run`, and `--strict` Fail-Closed Mode:** A static, 0-token command planner derived from changed files, import-graph affected tests, and `.github/workflows/*.yml` (a smarter bar than `preflight bench --no-llm`, which only proposes the first 8 allowed workflow commands and flags every changed file), a `--dry-run` allowlist preview without subprocess execution, and a `--strict` flag that exits non-zero when files changed but `no_checks_run` occurred.
2. **Fuller `package.json` Script Resolution & `preflight allowlist` Audit Command:** `check` already reads `package.json` scripts (a script that runs `tsc` is exact-match only, one that runs a test runner takes only test-like targets, and one whose body cannot be read gets no new positionals). Still to do: statically resolve simple single-command scripts so every other tool's flag guards apply across `npm run <script> -- ...` pass-through arguments, plus a CLI command to inspect extracted workflow rules and explain allow/refuse decisions.
3. **Content-Addressed Local Verification Cache (`~/.cache/preflight/`):** SHA-256 input fingerprinting over changed files, transitive import-graph files, configs/lockfiles, and workflows so repeated agent and `pre-push` checks on an unchanged tree can skip redundant LLM and subprocess work (with `--no-cache` opt-out and secret-redacted storage outside the repo).

---

## Documentation

- [`EXPLANATION_AND_THEORY.md`](./EXPLANATION_AND_THEORY.md) — The ideas behind each stage: change impact and test selection, merge-base diffs, the context budget, the workflow-derived allowlist, exit-code verdicts, retries and backoff, and the benchmark metrics, with references
- [`WORKFLOW_AND_LIFECYCLE.md`](./WORKFLOW_AND_LIFECYCLE.md) — A `preflight check` run stage by stage, Mermaid sequence diagrams for `check`, `explain`, the `pre-push` hook and `bench`, the allowlist decision order, and configuration
- [`docs/SPEC.md`](./docs/SPEC.md) — Full technical specification & pipeline architecture
- [`docs/DECISIONS.md`](./docs/DECISIONS.md) — Architecture Decision Records (`ADR-001` through `ADR-008`)
- [`docs/agent-setup.md`](./docs/agent-setup.md) — Setup guide for Claude Code, Codex, Cursor, OpenClaw, and Antigravity
- [`docs/notes/providers.md`](./docs/notes/providers.md) — Source-verified reference for OpenAI-compatible LLM providers
- [`docs/notes/agent-integrations.md`](./docs/notes/agent-integrations.md) — Source-verified reference for Agent Skills (`SKILL.md`), `--json` contract, and Git `pre-push` hooks
- [`skills/preflight/SKILL.md`](./skills/preflight/SKILL.md) — Portable Agent Skill definition for AI coding agents
- [`bench/README.md`](./bench/README.md) — 35-case GitHub PR benchmark corpus summary & curation methodology
- [`bench/REPRO.md`](./bench/REPRO.md) — Manual scoped reproductions of two failing CI PRs (not executed by Preflight)
- [`bench/results/summary.md`](./bench/results/summary.md) — Published live `gemini / gemini-3.5-flash-lite` triage benchmark summary (paired with [`bench/results/results.json`](./bench/results/results.json))

---

## License

MIT License — see [`LICENSE`](./LICENSE).
