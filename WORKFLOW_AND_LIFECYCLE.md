# Workflow and lifecycle

This document traces a `preflight check` run through the code, in the order `src/cli.ts` and `src/check.ts` run it. It then covers the other three commands (`explain`, `init --hook` and `bench`) and how a proposed command moves through the allowlist. [EXPLANATION_AND_THEORY.md](EXPLANATION_AND_THEORY.md) explains the ideas behind each stage.

---

## Table of contents
1. [The `check` lifecycle](#1-the-check-lifecycle)
2. [Sequence diagrams](#2-sequence-diagrams)
   - [Workflow A: `check` happy path](#workflow-a-check-happy-path)
   - [Workflow B: no changes](#workflow-b-no-changes)
   - [Workflow C: invalid model output and the single retry](#workflow-c-invalid-model-output-and-the-single-retry)
   - [Workflow D: refused commands](#workflow-d-refused-commands)
   - [Workflow E: failures, timeouts and zero-test runs](#workflow-e-failures-timeouts-and-zero-test-runs)
   - [Workflow F: `explain` on a GitHub Actions URL](#workflow-f-explain-on-a-github-actions-url)
   - [Workflow G: the `pre-push` hook](#workflow-g-the-pre-push-hook)
   - [Workflow H: `bench` on real workflows](#workflow-h-bench-on-real-workflows)
3. [How a proposed command is decided](#3-how-a-proposed-command-is-decided)
4. [Configuration and environment variables](#4-configuration-and-environment-variables)
5. [Verification and benchmarks](#5-verification-and-benchmarks)

---

## 1. The `check` lifecycle

```
preflight check [--base <ref>] [--log <file>] [--timeout <s>] [--provider <p>] [--model <m>] [--think] [--json]
  |
  v
[1] Parse flags, load the env file, build the client
  |   unknown command or invalid flag ---------------> exit 1
  |   bad provider config (unknown preset, no key) --> exit 1
  v
[2] Resolve the base ref and the merge base
  |   not a git repository, or no usable base ref --> exit 1
  v
[3] Collect the diff and the changed files (tracked changes + untracked files)
  v
[4] Read .github/workflows/*.yml into workflow commands
  v
[5] Build the import graph: affected tests and neighbors
  v
[6] Trim the context to 20,000 estimated tokens
  |   no changed files, empty diff and no --log ----> no_checks_run, no model call, exit 0
  v
[7] Think: one model call, validate the JSON
  |   invalid output -------------------------------> one retry with the errors
  |   invalid again, or an HTTP error --------------> exit 1
  v
[8] Plan: dedupe, allowlist, working directory, 8-command cap
  |   refused commands -----------------------------> listed as REFUSED, never run
  v
[9] Run each planned command, shell: false, one at a time
  v
[10] Verdict from exit codes plus the zero-test check
  v
[11] Report: terminal text or --json, Speed & Telemetry panel
     failed -> exit 1, passed or no_checks_run -> exit 0
```

### Exit codes and verdicts

| Outcome | `verdict` | `verdictMessage` | Exit |
| :--- | :--- | :--- | ---: |
| An executed command exited non-zero or timed out | `failed` | `these checks failed` | 1 |
| At least one command passed and none failed | `passed` | `these checks passed` | 0 |
| As above, but another command ran zero tests | `passed` | `these checks passed, but some ran zero tests` | 0 |
| Nothing executed: no changes, nothing proposed, or everything refused | `no_checks_run` | `no allowlisted checks were executed` | 0 |
| Every executed command exited 0 but ran zero tests | `no_checks_run` | `checks ran but no tests were executed` | 0 |
| A CLI, git, provider or validation error | none | none, the error goes to stderr | 1 |

Each entry in `verify.results[]` has one of these statuses:

| Status | Terminal badge | Meaning |
| :--- | :--- | :--- |
| `passed` | `PASS` | Exited 0, and the output did not say zero tests ran. |
| `failed` | `FAIL` | Exited non-zero, or could not be spawned. |
| `timed_out` | `TIMEOUT` | Still running at the timeout. The process group was killed. |
| `no_tests_ran` | `NO TESTS` | Exited 0, but the output said zero tests ran. |
| `refused` | `REFUSED` | Never run. `refusalReason` says why. |

---

### Stage details

#### Stage 1: flags, env and client
- `parseCliArgs` reads the command and flags. `validateCommandFlags` rejects flags that do not belong to the command, such as `--log` with `explain`. `--timeout` must be a positive number of seconds.
- Before `runCli`, the entry point loads `~/.config/preflight/.env` (or `$XDG_CONFIG_HOME/preflight/.env`) unless `--env-file` was given or the command is `bench --no-llm`. With `--env-file`, `runCli` loads that file into a copy of the environment. Neither path overwrites variables that are already set, and neither reads a `.env` in the analysed repository.
- `resolveProviderConfig` in `src/clients/providers.ts` picks the preset, base URL, model and key in this order: flags, `PREFLIGHT_*` variables, the preset's own key variable, preset defaults. It throws on an unknown preset, a base URL with embedded credentials, or a missing required key. A preset key such as `GROQ_API_KEY` is used only with that preset's default URL.
- The client gets a 120 s deadline per model call (`DEFAULT_CLI_LLM_TIMEOUT_MS`).

#### Stage 2: base ref and merge base
- `--base <ref>` must not start with `-` and must name a commit (`git rev-parse --verify <ref>^{commit}`).
- Without `--base`, the first of `origin/main`, `main`, `origin/master`, `master` and `HEAD` that exists is used.
- `git merge-base <base> HEAD` gives the commit to diff against. If it fails, the base ref itself is used.

#### Stage 3: diff and changed files
- `git diff <merge-base> --no-color --no-relative --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --` gives the tracked changes, staged or not.
- `git diff --name-status` with the same flags, plus the `diff --git` headers of the diff, give the changed paths.
- `git ls-files --others --exclude-standard` lists untracked files. Each becomes a synthetic "new file" diff: the full text, a placeholder line above 256 KiB, a `Binary files ... differ` line for binary content, or nothing for a symlink that leaves the repository.

#### Stage 4: workflow commands
- `loadWorkflowCommands` reads `.github/workflows/*.yml` and `*.yaml` in name order and parses each with js-yaml's default safe schema.
- For every job, each step with a string `run:` and a POSIX shell (`sh`, `bash`, `dash`, `ash`, `ksh`, `zsh`, or no `shell:`) yields commands. The shell comes from the step, then `jobs.<id>.defaults.run`, then the workflow's `defaults.run`. The working directory comes from the step, then `jobs.<id>.defaults.run`, then a job-level `working-directory` key, then the workflow's `defaults.run`.
- `splitShellCommands` turns a `run:` block into one command per logical line. Backslash continuations are joined, comment lines and blank lines are skipped, and heredoc bodies are skipped up to their terminator.
- The rest of a block is dropped when the splitter cannot tell where commands start: an unreadable heredoc delimiter, a quote left open at the end of a line, an unclosed or non-arithmetic `((`, or a directory change it cannot model (`pushd`, `popd`, `eval cd`, a `cd` to an absolute path or outside the repository).
- A `cd` on one line sets the working directory recorded for the lines after it in the same step.
- A file that does not parse, or is not a single mapping, yields no commands. A wrong-typed `shell`, `working-directory` or `defaults` value drops the step, job or file it affects.

#### Stage 5: import graph
- `findAffectedTestsAndNeighbors` walks the repository for `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` and `.py` files, skipping `node_modules`, `.git`, `dist`, `coverage`, virtual environments, tool caches and `bench/cases`.
- It reads each file with `readFileContentSafe`, which skips files over 512 KiB, binary files, and files whose real path is outside the repository.
- It extracts and resolves relative JavaScript imports and Python imports, then runs a breadth-first search backwards from the changed files. Every test file it reaches is an affected test. The direct importers and imports of each changed file that are not tests and not changed are neighbors.

#### Stage 6: context budget and the empty-diff shortcut
- `buildBudgetedContext` fills 80,000 characters in priority order: the diff, the `--log` tail (if any), the CI commands, the affected tests, the changed files, the neighbors. `gather.truncatedSections` in the report lists what was cut.
- If there are no changed files, the diff is empty and no `--log` was given, `runCheck` stops here. It makes no model call and runs nothing. The verdict is `no_checks_run`, `thinkAttempts` is 0, and `notes` says that analysis was skipped.

#### Stage 7: Think
- `buildThinkMessages` sends a system prompt with the JSON contract and scoping rules, and a user message with the changed files (first 50), the workflow commands (first 50, as `[job] (file): command`) and the budgeted context.
- The request has `max_completion_tokens: 1500`. With `--think` it adds `reasoning_effort: "low"`, and `reasoning_format: "parsed"` for `groq` and `cerebras` only.
- The client queues the call behind any other call in the process, then retries `429` and `503` up to 3 times (section 8 of the theory document).
- `validateThinkOutput` extracts the JSON and checks it. On failure, `buildRetryMessages` appends the bad answer and the error list and asks once more. A second failure throws `ThinkValidationError`, and the CLI exits 1.

#### Stage 8: plan
- `planCommands` walks `think.commands` in order. It skips a command whose trimmed text it has seen, and refuses one the allowlist rejects (section 3).
- For an allowed command, it resolves the working directory from the matched workflow command. The directory must stay inside the repository after symlinks are followed, and it must exist.
- It skips a command that would run the same binary with the same arguments in the same directory as an earlier one.
- After 8 planned executions, every further allowed command is refused with `Exceeded maximum commands per verify run (8)`.

#### Stage 9: run
- `executeCommand` in `src/verify/runner.ts` calls `spawn(binary, args, { shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })` with the LLM API keys removed from the environment.
- Commands run one at a time, in plan order. A failing command does not stop the later ones.
- stdout and stderr each keep the last 32 KiB.
- At the timeout (`--timeout`, 60 s by default) the whole process group gets `SIGTERM`, then `SIGKILL` after a grace period equal to the timeout, clamped to between 50 ms and 2 s. The status is `timed_out` and the exit code is `null`.
- A binary that does not exist produces `failed` with exit code `null` and the spawn error in `stderr`.

#### Stage 10: verdict
- A command that exited 0 is checked by `outputShowsZeroTestsRan`. If its output has a "zero tests" line and no "tests ran" line, its status is `no_tests_ran`.
- `runVerify` then applies the table above.

#### Stage 11: report
- `--json` prints the whole `CheckReport`: `verdict`, `verdictMessage`, `baseRef`, `changedFiles`, `gather`, `think`, `thinkAttempts`, `verify` and `telemetry`. Every string passes through `redactSecrets`.
- The terminal report shows the verdict, the predicted failures, each check with its badge, exit code and duration, the last 16 lines (at most 1,200 characters) of output for failures and timeouts, the model's notes, and the Speed & Telemetry panel.
- `check` exits 1 only for `failed`.

---

## 2. Sequence diagrams

### Workflow A: `check` happy path

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer or agent
    participant CLI as cli.ts
    participant RC as check.ts runCheck
    participant G as Gather
    participant Git as git
    participant LLM as Model endpoint
    participant V as Verify
    participant P as Child process

    Dev->>CLI: preflight check --json
    CLI->>CLI: load env file, resolve provider, build client
    CLI->>RC: runCheck(options, client)
    RC->>G: gatherContext(cwd, baseRef)
    G->>Git: rev-parse --verify origin/main^{commit}
    G->>Git: merge-base origin/main HEAD
    G->>Git: diff, diff --name-status, ls-files --others
    Git-->>G: diff text and changed paths
    G->>G: parse workflows, build import graph, trim to 80,000 chars
    G-->>RC: budgetedContext, workflowCommands, changedFiles
    RC->>LLM: runThink - POST /chat/completions (system prompt, context)
    LLM-->>RC: JSON with likely_failures, affected_jobs, commands, notes
    RC->>RC: validateThinkOutput passes, attempts 1
    RC->>V: runVerify(commands, workflowCommands)
    V->>V: planCommands - dedupe, allowlist, cwd, cap 8
    loop each planned command
        V->>P: spawn(binary, args, shell false, keys stripped)
        P-->>V: exit 0, stdout and stderr tails
        V->>V: zero-test check passes, status passed
    end
    V-->>RC: verdict passed, these checks passed
    RC-->>CLI: CheckReport with telemetry
    CLI-->>Dev: redacted JSON report, exit 0
```

---

### Workflow B: no changes

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer or agent
    participant CLI as cli.ts and runCheck
    participant G as Gather
    participant LLM as Model endpoint

    Dev->>CLI: preflight check
    CLI->>G: gatherContext(cwd)
    G-->>CLI: changedFiles empty, diff empty, no log
    Note over CLI,LLM: runCheck returns early. No model call and no command runs
    CLI-->>Dev: Verdict - no allowlisted checks were executed, exit 0
```

The same `no_checks_run` verdict, with the same message, also comes back when the model proposes nothing or every proposal is refused. In those cases the model was called and `thinkAttempts` is 1 or 2.

---

### Workflow C: invalid model output and the single retry

```mermaid
sequenceDiagram
    autonumber
    participant T as runThink
    participant Q as Single-flight queue
    participant LLM as Model endpoint

    T->>Q: chatCompletion(system, user)
    Q->>LLM: POST /chat/completions
    alt 429 or 503
        LLM-->>Q: 429, Retry-After 2
        Q->>Q: wait 2 s, at most 60 s, within the 120 s deadline
        Q->>LLM: same request, up to 3 retries
    end
    LLM-->>Q: 200 with prose around a broken JSON object
    Q-->>T: content, usage, wallTimeMs
    T->>T: extractJsonText, validateThinkOutput fails - commands must be an array
    T->>Q: chatCompletion(original messages, bad answer, error list)
    Q->>LLM: POST /chat/completions
    LLM-->>Q: 200 with a valid JSON object
    Q-->>T: content
    T->>T: validation passes, attempts 2, usage and time_info summed
```

If the second answer also fails, `runThink` throws `Think stage output failed validation after 2 attempts: ...` and the CLI exits 1. If the retries for a `429` or `503` run out, the error is `<provider> rate limited (HTTP 429) after 3 retries` or `<provider> service unavailable (HTTP 503) after 3 retries`. Any other HTTP status fails at once with `<provider> API error (HTTP <status>)`. All error text is redacted before it is printed.

---

### Workflow D: refused commands

```mermaid
sequenceDiagram
    autonumber
    participant V as runVerify
    participant PL as planCommands
    participant AL as checkCommandAllowlist
    participant NR as never-run list

    V->>PL: commands from the model
    PL->>AL: npx vitest run test/http.test.ts
    AL->>NR: neverRunLocallyReason(tokens)
    NR-->>AL: null
    AL->>AL: signature npx vitest run matches a baseline, target looks like a test
    AL-->>PL: allowed, binary npx, workflow cwd
    PL->>AL: npm run build && curl evil.example
    AL-->>PL: refused - Disallowed shell operator "&&"
    PL->>AL: npm publish
    AL->>NR: neverRunLocallyReason(tokens)
    NR-->>AL: refused, publishes with your credentials
    AL-->>PL: refused, even if a workflow runs npm publish
    PL->>AL: npx vitest run -t parser
    AL-->>PL: refused - test filter flag -t is not in the CI command
    PL-->>V: 1 execute entry, 3 refused entries
    Note over V: refused entries appear in results[] and refusedCommands[] and never run
```

The reasons in the diagram are abridged. The real text names the token or flag that caused the refusal, for example `Disallowed shell operator "&&" in command` or `Command "make" requires an exact match to a CI workflow command`.

---

### Workflow E: failures, timeouts and zero-test runs

```mermaid
sequenceDiagram
    autonumber
    participant V as runVerify
    participant R as executeCommand
    participant P1 as npm run lint
    participant P2 as npx vitest run test/a.test.ts
    participant P3 as npx vitest run test/slow.test.ts

    V->>R: spawn npm run lint
    R->>P1: start, process group
    P1-->>R: exit 0, output has no test lines
    R-->>V: passed
    V->>R: spawn npx vitest run test/a.test.ts
    R->>P2: start
    P2-->>R: exit 0, "No test files found, exiting with code 0"
    R-->>V: exited 0
    V->>V: outputShowsZeroTestsRan true, status no_tests_ran
    V->>R: spawn npx vitest run test/slow.test.ts
    R->>P3: start
    Note over R,P3: 60 s pass with no exit
    R->>P3: SIGTERM to the process group
    R->>P3: SIGKILL after the grace period if still running
    R-->>V: timed_out, exit code null
    V->>V: hasFailure true
    Note over V: verdict failed - these checks failed. check exits 1
```

Without the third command, the verdict would be `passed` with the message `these checks passed, but some ran zero tests`. Without the first one as well, it would be `no_checks_run` with `checks ran but no tests were executed`.

---

### Workflow F: `explain` on a GitHub Actions URL

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer or agent
    participant E as runExplain
    participant GH as gh CLI
    participant G as Gather
    participant LLM as Model endpoint
    participant V as runVerify

    Dev->>E: preflight explain https://github.com/o/r/actions/runs/123
    E->>E: parseGitHubActionsUrl - owner, repo, run ID
    E->>GH: gh api repos/o/r/actions/runs/123/jobs (LLM keys stripped from gh's env)
    GH-->>E: jobs JSON
    E->>E: pick the first failed job
    E->>GH: gh api repos/o/r/actions/jobs/456/logs
    GH-->>E: log text
    E->>E: strip ANSI codes, keep the last 24,000 characters
    E->>G: gatherContext with the log as recent_ci_log
    alt not a git repo or no base ref
        G-->>E: error
        E->>E: fall back to the log and the workflow commands only
    else
        G-->>E: diff, workflows, budgeted context
    end
    E->>LLM: POST /chat/completions (explain prompt)
    LLM-->>E: root_cause, failing_command, suggested_patch, explanation
    E->>E: validate, at most one retry
    alt failing_command set and no --no-verify
        E->>V: runVerify([failing_command], workflowCommands)
        V-->>E: verification result from the real exit code
    end
    E-->>Dev: diagnosis, local verification, telemetry, exit 0
```

`explain` never applies the suggested patch. The local re-run checks the unchanged tree, so a `failed` verification confirms that the failure reproduces locally. A job URL (`.../runs/<run>/job/<job>`) skips the job lookup. A local log file is read from disk instead of through `gh`. `explain` exits 0 whenever it produces a valid diagnosis, whatever the verification result.

---

### Workflow G: the `pre-push` hook

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer
    participant I as preflight init --hook
    participant Git as git
    participant H as pre-push hook
    participant C as preflight check

    Dev->>I: preflight init --hook
    I->>I: resolve the hooks dir - core.hooksPath, or .git/hooks via gitdir and commondir
    alt no pre-push hook
        I->>I: write the managed script, mode 755 - installed
    else managed hook with the same script
        I-->>Dev: already_installed
    else managed hook with an older script
        I->>I: rewrite it - updated
    else custom hook without the marker
        I-->>Dev: refuse, exit 1, unless --force
    end
    Dev->>Git: git push
    Git->>H: run pre-push
    H->>C: preflight check, or ./node_modules/.bin/preflight check
    alt verdict failed
        C-->>H: exit 1
        H-->>Git: exit 1
        Git-->>Dev: push aborted
    else passed or no_checks_run
        C-->>H: exit 0
        H-->>Git: exit 0
        Git-->>Dev: push continues
    end
```

If neither `preflight` on `PATH` nor `./node_modules/.bin/preflight` exists, the hook prints a hint and exits 1, which blocks every push. `git push --no-verify` skips the hook. The managed script has the marker line `# preflight-managed-hook` right after the shebang, which is how `init --hook` tells its own hook from a custom one.

---

### Workflow H: `bench` on real workflows

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer
    participant B as runBench
    participant C as Workflow cache
    participant GH as gh CLI
    participant LLM as Model endpoint
    participant S as Scorer

    Dev->>B: preflight bench --provider gemini --out /tmp/run
    B->>B: load bench/cases/*.json, apply --status, --language, --case, --limit
    B->>C: look up repo@head_sha for every case
    alt cache miss
        B->>GH: gh api repos/o/r/contents/.github/workflows?ref=sha
        GH-->>B: file list, then each file (LLM keys stripped from gh's env)
        B->>C: write files and manifest
    end
    B->>B: parse workflows, check that workflow_file is present
    loop each case, one at a time, --delay between cases
        B->>LLM: changed file paths and workflow commands, no diff
        LLM-->>B: likely_failures and commands
        B->>S: scoreBenchCase - planCommands without a checkout
        S-->>B: caught, catchable, false alarm, allowed and refused commands
    end
    B->>S: score the no-LLM baseline on the same cases
    B->>B: aggregate metrics, write summary.md and results.json
    B-->>Dev: report, exit 1 if any case errored
```

`bench --no-llm` runs only the baseline row and makes no model call. `--baseline table` skips the fetch and uses the legacy hand-written command table in `src/bench/scorer.ts`. `--out` refuses to write when a case errored or no case matched.

---

## 3. How a proposed command is decided

`planCommands` in `src/verify/plan.ts` runs step 0, calls `checkCommandAllowlist` in `src/verify/allowlist.ts` for steps 1 to 10, and adds steps 11 to 13. The first check that fails decides.

| Step | Check | Refused when | Example refusal |
| :--- | :--- | :--- | :--- |
| 0 | Same text | The trimmed text equals an earlier proposal | skipped, not listed |
| 1 | Workflows exist | No workflow command was found | `No CI workflow commands found; refusing to execute unverified commands` |
| 2 | Tokenize | Newline, NUL, backtick, `$(`, `${`, or unquoted `; \| & $ > < ( ) \` | `Disallowed shell operator "&&" in command` |
| 3 | Never-run list | Publish, release, deploy, write or privileged command, even verbatim in CI | a reason naming the rule |
| 4 | Binary | Starts with `KEY=VALUE`, or is a shell builtin such as `cd` or `eval` | `Disallowed shell builtin "cd" in command` |
| 5 | Paths | Any token with a `..` segment | `Path traversal ("..") is not allowed in argument "../x"` |
| 6 | Baselines | No workflow segment survived tokenizing | `No valid CI workflow commands found; ...` |
| 7 | Path-qualified binary | `./bin/x` or `/usr/bin/x` not verbatim in a workflow | `Path-qualified binary "..." is not present verbatim in any CI workflow command` |
| 8 | Exact match | Tokens equal a baseline's tokens | (allowed) |
| 9 | Scoping allowed | The signature belongs to an exact-match-only tool | `Command "make" requires an exact match to a CI workflow command` |
| 10 | Scoped match | Same signature, baseline flags kept, safe extra arguments, test-like targets, package script rules | the first validation error, or `... does not match any CI workflow command` |
| 11 | Working directory | Leaves the repository, is a symlink out of it, or does not exist | `Unsafe workflow workingDirectory "..."` |
| 12 | Same execution | Same binary, arguments and directory as an earlier command | skipped, not listed |
| 13 | Cap | 8 commands already planned | `Exceeded maximum commands per verify run (8)` |

Step 3 comes before the exact match in step 8. A workflow that runs `npm publish` therefore does not make `npm publish` runnable.

---

## 4. Configuration and environment variables

Preflight reads these from the environment, from `~/.config/preflight/.env` (or `$XDG_CONFIG_HOME/preflight/.env`), or from `--env-file <path>`. A value already in the environment wins over the file.

| Variable | Default | What it does |
| :--- | :--- | :--- |
| `PREFLIGHT_PROVIDER` | `ollama` | Preset: `ollama`, `groq`, `gemini`, `openrouter`, `openai`, `cerebras` or `custom`. `--provider` overrides it. |
| `PREFLIGHT_MODEL` | the preset's model | Model name. `--model` overrides it. Required for `custom`. |
| `PREFLIGHT_BASE_URL` | the preset's URL | OpenAI-compatible base URL. Required for `custom`. Must not contain `user:password@`. |
| `PREFLIGHT_API_KEY` | none | Sent as `Authorization: Bearer`. The only key sent to a non-default base URL. |
| `OLLAMA_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `CEREBRAS_API_KEY` | none | A preset's own key, used only with that preset's default URL. Optional for `ollama`. A cloud preset needs either this key or `PREFLIGHT_API_KEY`. |
| `XDG_CONFIG_HOME` | `~/.config` | Where the auto-loaded env file lives. |

The preset defaults are listed in the README's provider table and in `src/clients/providers.ts`.

These limits are constants in the code. Only the per-command timeout has a flag.

| Setting | Value | Where |
| :--- | :--- | :--- |
| Per-command timeout | 60 s, `--timeout <seconds>` | `DEFAULT_TIMEOUT_MS`, `src/verify/types.ts` |
| Commands per verify run | 8 | `DEFAULT_MAX_COMMANDS`, `src/verify/types.ts` |
| Output kept per stream | 32 KiB (tail) | `DEFAULT_MAX_OUTPUT_BYTES`, `src/verify/types.ts` |
| Kill grace after `SIGTERM` | the timeout, clamped to 50 ms to 2 s | `src/verify/runner.ts` |
| Context budget | 20,000 estimated tokens (80,000 chars) | `DEFAULT_MAX_INPUT_TOKENS`, `src/gather/budget.ts` |
| `--log` tail in the context | 8,000 chars | `src/gather/budget.ts` |
| `explain` log tail | 24,000 chars | `DEFAULT_MAX_LOG_CHARS`, `src/explain/log-loader.ts` |
| Completion cap | 1,500 tokens | `DEFAULT_MAX_COMPLETION_TOKENS`, `src/think/index.ts` |
| Model call deadline | 120 s, across retries | `DEFAULT_CLI_LLM_TIMEOUT_MS`, `src/cli.ts` |
| Retries on `429` and `503` | 3; backoff 500 ms base, 10 s cap; `Retry-After` up to 60 s | `src/clients/http.ts` |
| Untracked file in the diff | 256 KiB, then a placeholder | `src/gather/git.ts` |
| Source file read for the graph | 512 KiB | `src/gather/import-graph.ts` |

---

## 5. Verification and benchmarks

### Run the checks CI runs

```bash
npm ci
npm run lint        # eslint .
npm run typecheck   # tsc --noEmit
npm run build       # removes dist/, then tsc
npm test            # vitest run
```

These are the five `run:` steps of the `verify` job in [.github/workflows/ci.yml](.github/workflows/ci.yml), on Node.js 22. The suite has 1036 tests in 26 files.

### Run Preflight on itself

```bash
npm run build
node dist/cli.js check --json                          # local Ollama by default
node dist/cli.js check --provider gemini --base main   # needs GEMINI_API_KEY
```

On this repository the baselines are the five `run:` lines of the workflow: `npm ci`, `npm run lint`, `npm run typecheck`, `npm run build` and `npm test`. The allowlist reads each script from `package.json` and treats them differently:

| Proposed command | Decision | Why |
| :--- | :--- | :--- |
| `npm test -- test/verify.test.ts` | allowed | `test` runs vitest, and the target is a test file. |
| `npm test -- src/cli.ts` | refused | `test` runs vitest, and `src/cli.ts` does not look like a test file. |
| `npm run lint -- src/cli.ts` | allowed | `lint` runs eslint, which accepts file paths inside the repository. |
| `npm run typecheck -- src/cli.ts` | refused | `typecheck` runs tsc, which ignores `tsconfig.json` when given files. |
| `npm run build` | allowed | An exact match. `build` runs tsc, so it takes no extra arguments. |
| `npm ci` | allowed | An exact match. Package-manager install commands take no extra arguments. |

### Run the benchmark

```bash
# No model, no API key: the built-in baseline on the real workflows (needs gh, or a warm cache)
node dist/cli.js bench --no-llm --out /tmp/preflight-bench-baseline

# A model on the real workflows
node dist/cli.js bench --provider ollama --out /tmp/preflight-bench

# Reproduce the committed Gemini run on the legacy table
node dist/cli.js bench --baseline table --provider gemini --delay 4200 --out /tmp/preflight-bench
```

`bench/results/` holds the committed runs, so write new runs somewhere else.

### Results

The real-workflow no-LLM baseline in [bench/results/real-workflows-no-llm/summary.md](bench/results/real-workflows-no-llm/summary.md), recorded with `node dist/cli.js bench --no-llm --out bench/results/real-workflows-no-llm`:

| Metric | Value |
| :--- | :--- |
| Recall (caught / catchable) | 21 / 21 (100.0%) |
| Uncatchable by design | 4, excluded from the recall denominator |
| False alarms on passing PRs | 10 / 10 (100.0%) |
| Precision | 21 / 31 (67.7%) |
| Allowlist refusals | 0 |
| `no_checks_run` | 0 / 35 |
| Allowed commands proposed | 224 (6.4 per case) |

The Gemini run in [bench/results/summary.md](bench/results/summary.md) (`gemini-3.5-flash-lite`, 2026-11-26, legacy table):

| Metric | Value |
| :--- | :--- |
| Caught | 15 / 25 (60.0%): typecheck 5 / 5, lint and format 7 / 7, unit tests 3 / 13 |
| Target hit (diagnostic) | 22 / 25 (88.0%) |
| False alarms on passing PRs | 10 / 10 (100.0%) |
| Allowlist refusals | 3 |
| Median wall time, p95 | 2,218.9 ms, 4,344.1 ms |
| Median throughput | 93.7 tok/s |

Both runs are static triage: no case was checked out and no command ran. The baseline wins on recall because it proposes almost every allowed workflow command. Its false-alarm rate is 100% because it flags every changed file. No model run on the real workflows has been committed yet. Replayed against the real workflows, the Gemini run's predictions catch 11 of 25 with 44 refusals; that replay is indicative only, because the model saw the legacy table in its prompt. [bench/README.md](bench/README.md) describes the 35 cases and how they were chosen, and [bench/REPRO.md](bench/REPRO.md) has the two failures reproduced by hand.
