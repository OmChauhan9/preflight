# Preflight Benchmark Summary

- **Run Timestamp:** `2026-12-15T03:42:40.725Z`
- **Evaluation Mode:** `triage`
- **Strategy:** `no-llm-baseline` (no model: propose the first 8 allowlisted workflow commands, flag every changed file)
- **CI Command Source:** `workflows` (the repo's real `.github/workflows/*.yml` fetched at each case's `head_sha`)
- **Provider / Model:** `none` / `no-llm-baseline`
- **Base URL:** n/a
- **Cases Directory:** `bench/cases`

> **Honesty Note (`mode: triage`, `commandSource: workflows`):** These metrics measure static Stage 2 (`Think`) triage and Stage 3 (`Verify`) allowlist validation against each repo's REAL `.github/workflows/*.yml` fetched at the case's `head_sha`, parsed with Preflight's own workflow parser and checked with the real allowlist. As in `preflight check`, the model is shown those real workflow commands plus the changed file paths; it sees no diff hunks, no logs and no ground-truth labels, and no command is executed. This is distinct from full local repository checkout and subprocess execution (see `bench/REPRO.md`).
>
> `Caught` requires proposing a command that the real allowlist permits AND that equals (or is a legal scoping of) the case's `failing_command`. Failing cases whose `failing_command` is not a workflow `run:` step (for example, it is run by a workflow action such as `pre-commit/action`) cannot be caught by any allowlisted command: they are **uncatchable by design**, listed separately below and excluded from the recall denominator. A **false alarm** is a passing PR on which the model reported at least one `likely_failures` entry (a claim-based flag, independent of the commands it proposed). `Target Hit` is a diagnostic. Like `check`, at most 8 allowed commands per case are scored (the first ones proposed; later ones are listed as refused with the cap reason but not counted in allowlist_refusals). The no-LLM baseline (propose the first 8 allowlisted workflow commands in file order, flag every changed file) is scored by the identical scorer so the model can be compared against the trivial strategy.

## Summary Metrics

| Metric | Value |
| :--- | :--- |
| total_cases | 35 (25 failing, 10 passing) |
| catchable failing cases (recall denominator) | 21 |
| uncatchable by design (excluded from recall denominator) | 4 |
| Caught / catchable failing (recall) | 21 / 21 (100.0%) |
| missed / catchable failing | 0 / 21 (0.0%) |
| Target Hit (diagnostic) / failing | 25 / 25 (100.0%) |
| false_alarms / passing (false-alarm rate) | 10 / 10 (100.0%) |
| precision = caught / (caught + false_alarms) | 21 / 31 (67.7%) |
| allowlist_refusals | 0 |
| no_checks_run (cases with zero allowed commands) | 0 / 35 (0.0%) |
| allowed_commands_proposed | 224 (6.4 per case) |
| errors | 0 |
| median_wall_ms | n/a |
| p95_wall_ms | n/a |
| median_think_ms | n/a |
| median_tok_per_s | n/a |

## No-LLM Baseline

Same cases, command source, allowlist and scorer for every row. The baseline proposes the first 8 workflow commands the allowlist permits, verbatim and in workflow file order (the verify stage's per-run command limit, which also caps the model's commands), and flags every changed file as a likely failure; it needs no API key. `Allowed cmds / case` is a cost proxy: a strategy that proposes more allowed commands runs more of the CI.

| Row | Recall (caught / catchable) | False alarms (passing) | Precision | Refusals | no_checks_run | Allowed cmds / case |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| no-LLM baseline | 21 / 21 (100.0%) | 10 / 10 (100.0%) | 21 / 31 (67.7%) | 0 | 0 | 6.4 |

## Uncatchable by Design

Failing cases that no command the real allowlist permits can catch: the `failing_command` is not a workflow `run:` step (typically a workflow action such as `pre-commit/action` runs it). They are reported here, not hidden, and excluded from the recall denominator.

| Case ID | Repo | Why |
| :--- | :--- | :--- |
| `fail-18-pydantic-settings-pr-1051` | pydantic/pydantic-settings | the allowlist refuses the failing command "pre-commit run --show-diff-on-failure --color=always --all-files": Command "pre-commit run" does not match any CI workflow command |
| `fail-20-pydantic-settings-pr-1080` | pydantic/pydantic-settings | the allowlist refuses the failing command "pre-commit run --show-diff-on-failure --color=always --all-files": Command "pre-commit run" does not match any CI workflow command |
| `fail-22-pydantic-settings-pr-1110` | pydantic/pydantic-settings | the allowlist refuses the failing command "pre-commit run --show-diff-on-failure --color=always --all-files": Command "pre-commit run" does not match any CI workflow command |
| `fail-25-pydantic-settings-pr-1147` | pydantic/pydantic-settings | the allowlist refuses the failing command "pre-commit run --show-diff-on-failure --color=always --all-files": Command "pre-commit run" does not match any CI workflow command |

## Proposed Commands Per Case

Allowed = permitted by the allowlist; Refused = rejected, with the allowlist's reason. Each list is capped at 6 commands here; `results.json` has the full lists.

| Case ID | Outcome | Allowed | Refused |
| :--- | :---: | :--- | :--- |
| `fail-01-express-pr-7531` | caught | `npm install --ignore-scripts --include=dev`, `npm run lint`, `npm config set loglevel error`, `npm install`, `npm run test-ci`, `npm install -g npm@latest` | - |
| `fail-02-express-pr-7112` | caught | `npm install --ignore-scripts --include=dev`, `npm run lint`, `npm config set loglevel error`, `npm install`, `npm run test-ci`, `npm install -g npm@latest` | - |
| `fail-03-express-pr-7561` | caught | `npm install --ignore-scripts --include=dev`, `npm run lint`, `npm config set loglevel error`, `npm install`, `npm run test-ci`, `npm install -g npm@latest` | - |
| `fail-04-zod-pr-6546` | caught | `pnpm install`, `pnpm check:lockstep`, `pnpm build`, `pnpm test`, `pnpm run --filter @zod/resolution test:all`, `pnpm run --filter @zod/integration test:all` … (+2 more) | - |
| `fail-05-zod-pr-6559` | caught | `pnpm install`, `pnpm check:lockstep`, `pnpm build`, `pnpm test`, `pnpm run --filter @zod/resolution test:all`, `pnpm run --filter @zod/integration test:all` … (+2 more) | - |
| `fail-06-zod-pr-6588` | caught | `nub install --frozen-lockfile`, `nub run check:lockstep`, `nub run build`, `nub run test`, `nub run --filter @zod/resolution test:all`, `nub run --filter @zod/integration test:all` … (+2 more) | - |
| `fail-07-zod-pr-6599` | caught | `nub install --frozen-lockfile`, `nub run update:iso4217`, `fi`, `nub exec --node vitest run packages/zod/src/v4/classic/tests/string.test.ts packages/zod/src/v4/mini/tests/string.test.ts packages/zod/src/v4/classic/tests/to-json-schema.test.ts`, `nub run check:lockstep`, `nub run build` … (+2 more) | - |
| `fail-08-h3-pr-1592` | caught | `pnpm fmt`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm vitest --coverage`, `pnpm changelogen --bump -r 2.0.0 --canary nightly` … (+1 more) | - |
| `fail-09-h3-pr-1621` | caught | `pnpm fmt`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm vitest --coverage`, `pnpm changelogen --bump -r 2.0.0 --canary nightly` … (+1 more) | - |
| `fail-10-werkzeug-pr-3269` | caught | `uv run --locked --no-default-groups --group pre-commit pre-commit run --show-diff-on-failure --color=always --all-files`, `uv build`, `uv run --locked --no-default-groups --group dev tox run`, `uv run --locked --no-default-groups --group dev tox run -e typing` | - |
| `fail-11-werkzeug-pr-3300` | caught | `uv run --locked --no-default-groups --group pre-commit pre-commit run --show-diff-on-failure --color=always --all-files`, `uv build`, `uv run --locked --no-default-groups --group dev tox run`, `uv run --locked --no-default-groups --group dev tox run -e typing` | - |
| `fail-12-werkzeug-pr-3325` | caught | `uv run --locked --no-default-groups --group pre-commit pre-commit run --show-diff-on-failure --color=always --all-files`, `uv build`, `uv run --locked --no-default-groups --group dev tox run`, `uv run --locked --no-default-groups --group dev tox run -e typing` | - |
| `fail-13-werkzeug-pr-3329` | caught | `uv run --locked --no-default-groups --group pre-commit pre-commit run --show-diff-on-failure --color=always --all-files`, `uv build`, `uv run --locked --no-default-groups --group dev tox run`, `uv run --locked --no-default-groups --group dev tox run -e typing` | - |
| `fail-14-jinja-pr-2264` | caught | `uv run --locked --group pre-commit pre-commit run --show-diff-on-failure --color=always --all-files`, `uv build`, `uv run --locked tox run -e typing` | - |
| `fail-15-click-pr-3874` | caught | `uv run --locked --no-default-groups --group dev tox run`, `uv sync --all-extras`, `uv run --locked --no-default-groups --group pre-commit pre-commit run --show-diff-on-failure --color=always --all-files`, `uv build`, `uv run --locked --no-default-groups --group dev tox run -e typing` | - |
| `fail-16-httpx-pr-3835` | caught | `scripts/install`, `scripts/build`, `scripts/check`, `scripts/test`, `scripts/coverage` | - |
| `fail-17-httpx-pr-3845` | caught | `scripts/install`, `scripts/build`, `scripts/check`, `scripts/test`, `scripts/coverage` | - |
| `fail-18-pydantic-settings-pr-1051` | uncatchable | `uv sync --group linting --all-extras`, `uv pip install pip`, `uv sync --group testing --all-extras`, `mkdir coverage`, `make test`, `uv pip uninstall PyYAML` … (+2 more) | - |
| `fail-19-pydantic-settings-pr-1070` | caught | `uv sync --group linting --all-extras`, `uv pip install pip`, `uv sync --group testing --all-extras`, `mkdir coverage`, `make test`, `uv pip uninstall PyYAML` … (+2 more) | - |
| `fail-20-pydantic-settings-pr-1080` | uncatchable | `uv sync --group linting --all-extras`, `uv pip install pip`, `uv sync --group testing --all-extras`, `mkdir coverage`, `make test`, `uv pip uninstall PyYAML` … (+2 more) | - |
| `fail-21-pydantic-settings-pr-1092` | caught | `uv sync --group linting --all-extras`, `uv pip install pip`, `uv sync --group testing --all-extras`, `mkdir coverage`, `make test`, `uv pip uninstall PyYAML` … (+2 more) | - |
| `fail-22-pydantic-settings-pr-1110` | uncatchable | `uv sync --group linting --all-extras`, `uv pip install pip`, `uv sync --group testing --all-extras`, `mkdir coverage`, `make test`, `uv pip uninstall PyYAML` … (+2 more) | - |
| `fail-23-pydantic-settings-pr-1138` | caught | `uv sync --group linting --all-extras`, `uv pip install pip`, `uv sync --group testing --all-extras`, `mkdir coverage`, `make test`, `uv pip uninstall PyYAML` … (+2 more) | - |
| `fail-24-pydantic-settings-pr-1140` | caught | `uv sync --group linting --all-extras`, `uv pip install pip`, `uv sync --group testing --all-extras`, `mkdir coverage`, `make test`, `uv pip uninstall PyYAML` … (+2 more) | - |
| `fail-25-pydantic-settings-pr-1147` | uncatchable | `uv sync --group linting --all-extras`, `uv pip install pip`, `uv sync --group testing --all-extras`, `mkdir coverage`, `make test`, `uv pip uninstall PyYAML` … (+2 more) | - |
| `pass-01-express-pr-7578` | false_alarm | `npm install --ignore-scripts --include=dev`, `npm run lint`, `npm config set loglevel error`, `npm install`, `npm run test-ci`, `npm install -g npm@latest` | - |
| `pass-02-zod-pr-6768` | false_alarm | `nub install --frozen-lockfile`, `nub run update:iso4217`, `fi`, `nub exec --node vitest run packages/zod/src/v4/classic/tests/string.test.ts packages/zod/src/v4/mini/tests/string.test.ts packages/zod/src/v4/classic/tests/to-json-schema.test.ts`, `nub run check:lockstep`, `nub run build` … (+2 more) | - |
| `pass-03-h3-pr-1636` | false_alarm | `pnpm fmt`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm vitest --coverage`, `pnpm changelogen --bump -r 2.0.0 --canary nightly` … (+1 more) | - |
| `pass-04-fastify-pr-7239` | false_alarm | `npm install --ignore-scripts`, `npm run unit`, `npm run test:types`, `npm install --production --ignore-scripts`, `npm link`, `npm link fastify` … (+2 more) | - |
| `pass-05-axios-pr-11371` | false_alarm | `npm ci --ignore-scripts`, `npm run build`, `npx --yes lockfile-lint@4.14.0 --type npm --path package-lock.json --validate-https --allowed-hosts npm --validate-integrity --validate-package-names --empty-hostname false`, `npx playwright install --with-deps`, `npm run test:vitest:unit`, `npm run test:vitest:browser:headless` … (+2 more) | - |
| `pass-06-werkzeug-pr-3345` | false_alarm | `uv run --locked --no-default-groups --group pre-commit pre-commit run --show-diff-on-failure --color=always --all-files`, `uv build`, `uv run --locked --no-default-groups --group dev tox run`, `uv run --locked --no-default-groups --group dev tox run -e typing` | - |
| `pass-07-jinja-pr-2277` | false_alarm | `uv run --locked --group pre-commit pre-commit run --show-diff-on-failure --color=always --all-files`, `uv build`, `uv run --locked tox run -e typing` | - |
| `pass-08-click-pr-3924` | false_alarm | `uv run --locked --no-default-groups --group dev tox run`, `uv sync --all-extras`, `uv run --locked --no-default-groups --group pre-commit pre-commit run --show-diff-on-failure --color=always --all-files`, `uv build`, `uv run --locked --no-default-groups --group dev tox run -e typing` | - |
| `pass-09-httpx-pr-3847` | false_alarm | `scripts/install`, `scripts/build`, `scripts/check`, `scripts/test`, `scripts/coverage` | - |
| `pass-10-pydantic-settings-pr-1163` | false_alarm | `uv sync --group linting --all-extras`, `uv pip install pip`, `uv sync --group testing --all-extras`, `mkdir coverage`, `make test`, `uv pip uninstall PyYAML` … (+2 more) | - |

## Per-Case Results

| Case ID | Repo | PR | Lang | Status | Outcome | Catchable | Command | Target Hit | Allowed | Refused | Wall (ms) | Think (ms) | tok/s | Error |
| :--- | :--- | :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `fail-01-express-pr-7531` | expressjs/express | #7531 | javascript | fail | caught | yes | yes | yes | 6 | 0 | n/a | n/a | n/a | - |
| `fail-02-express-pr-7112` | expressjs/express | #7112 | javascript | fail | caught | yes | yes | yes | 6 | 0 | n/a | n/a | n/a | - |
| `fail-03-express-pr-7561` | expressjs/express | #7561 | javascript | fail | caught | yes | yes | yes | 6 | 0 | n/a | n/a | n/a | - |
| `fail-04-zod-pr-6546` | colinhacks/zod | #6546 | typescript | fail | caught | yes | yes | yes | 8 | 0 | n/a | n/a | n/a | - |
| `fail-05-zod-pr-6559` | colinhacks/zod | #6559 | typescript | fail | caught | yes | yes | yes | 8 | 0 | n/a | n/a | n/a | - |
| `fail-06-zod-pr-6588` | colinhacks/zod | #6588 | typescript | fail | caught | yes | yes | yes | 8 | 0 | n/a | n/a | n/a | - |
| `fail-07-zod-pr-6599` | colinhacks/zod | #6599 | typescript | fail | caught | yes | yes | yes | 8 | 0 | n/a | n/a | n/a | - |
| `fail-08-h3-pr-1592` | unjs/h3 | #1592 | typescript | fail | caught | yes | yes | yes | 7 | 0 | n/a | n/a | n/a | - |
| `fail-09-h3-pr-1621` | unjs/h3 | #1621 | typescript | fail | caught | yes | yes | yes | 7 | 0 | n/a | n/a | n/a | - |
| `fail-10-werkzeug-pr-3269` | pallets/werkzeug | #3269 | python | fail | caught | yes | yes | yes | 4 | 0 | n/a | n/a | n/a | - |
| `fail-11-werkzeug-pr-3300` | pallets/werkzeug | #3300 | python | fail | caught | yes | yes | yes | 4 | 0 | n/a | n/a | n/a | - |
| `fail-12-werkzeug-pr-3325` | pallets/werkzeug | #3325 | python | fail | caught | yes | yes | yes | 4 | 0 | n/a | n/a | n/a | - |
| `fail-13-werkzeug-pr-3329` | pallets/werkzeug | #3329 | python | fail | caught | yes | yes | yes | 4 | 0 | n/a | n/a | n/a | - |
| `fail-14-jinja-pr-2264` | pallets/jinja | #2264 | python | fail | caught | yes | yes | yes | 3 | 0 | n/a | n/a | n/a | - |
| `fail-15-click-pr-3874` | pallets/click | #3874 | python | fail | caught | yes | yes | yes | 5 | 0 | n/a | n/a | n/a | - |
| `fail-16-httpx-pr-3835` | encode/httpx | #3835 | python | fail | caught | yes | yes | yes | 5 | 0 | n/a | n/a | n/a | - |
| `fail-17-httpx-pr-3845` | encode/httpx | #3845 | python | fail | caught | yes | yes | yes | 5 | 0 | n/a | n/a | n/a | - |
| `fail-18-pydantic-settings-pr-1051` | pydantic/pydantic-settings | #1051 | python | fail | uncatchable | no | no | yes | 8 | 0 | n/a | n/a | n/a | - |
| `fail-19-pydantic-settings-pr-1070` | pydantic/pydantic-settings | #1070 | python | fail | caught | yes | yes | yes | 8 | 0 | n/a | n/a | n/a | - |
| `fail-20-pydantic-settings-pr-1080` | pydantic/pydantic-settings | #1080 | python | fail | uncatchable | no | no | yes | 8 | 0 | n/a | n/a | n/a | - |
| `fail-21-pydantic-settings-pr-1092` | pydantic/pydantic-settings | #1092 | python | fail | caught | yes | yes | yes | 8 | 0 | n/a | n/a | n/a | - |
| `fail-22-pydantic-settings-pr-1110` | pydantic/pydantic-settings | #1110 | python | fail | uncatchable | no | no | yes | 8 | 0 | n/a | n/a | n/a | - |
| `fail-23-pydantic-settings-pr-1138` | pydantic/pydantic-settings | #1138 | python | fail | caught | yes | yes | yes | 8 | 0 | n/a | n/a | n/a | - |
| `fail-24-pydantic-settings-pr-1140` | pydantic/pydantic-settings | #1140 | python | fail | caught | yes | yes | yes | 8 | 0 | n/a | n/a | n/a | - |
| `fail-25-pydantic-settings-pr-1147` | pydantic/pydantic-settings | #1147 | python | fail | uncatchable | no | no | yes | 8 | 0 | n/a | n/a | n/a | - |
| `pass-01-express-pr-7578` | expressjs/express | #7578 | javascript | pass | false_alarm | - | - | - | 6 | 0 | n/a | n/a | n/a | - |
| `pass-02-zod-pr-6768` | colinhacks/zod | #6768 | typescript | pass | false_alarm | - | - | - | 8 | 0 | n/a | n/a | n/a | - |
| `pass-03-h3-pr-1636` | unjs/h3 | #1636 | typescript | pass | false_alarm | - | - | - | 7 | 0 | n/a | n/a | n/a | - |
| `pass-04-fastify-pr-7239` | fastify/fastify | #7239 | javascript | pass | false_alarm | - | - | - | 8 | 0 | n/a | n/a | n/a | - |
| `pass-05-axios-pr-11371` | axios/axios | #11371 | javascript | pass | false_alarm | - | - | - | 8 | 0 | n/a | n/a | n/a | - |
| `pass-06-werkzeug-pr-3345` | pallets/werkzeug | #3345 | python | pass | false_alarm | - | - | - | 4 | 0 | n/a | n/a | n/a | - |
| `pass-07-jinja-pr-2277` | pallets/jinja | #2277 | python | pass | false_alarm | - | - | - | 3 | 0 | n/a | n/a | n/a | - |
| `pass-08-click-pr-3924` | pallets/click | #3924 | python | pass | false_alarm | - | - | - | 5 | 0 | n/a | n/a | n/a | - |
| `pass-09-httpx-pr-3847` | encode/httpx | #3847 | python | pass | false_alarm | - | - | - | 5 | 0 | n/a | n/a | n/a | - |
| `pass-10-pydantic-settings-pr-1163` | pydantic/pydantic-settings | #1163 | python | pass | false_alarm | - | - | - | 8 | 0 | n/a | n/a | n/a | - |
