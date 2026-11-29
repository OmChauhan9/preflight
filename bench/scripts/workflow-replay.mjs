#!/usr/bin/env node
// Workflow-file replay for the committed bench run: re-checks the predictions
// recorded in bench/results/results.json against each case's real workflow file
// (bench case `workflow_file`) at its `head_sha`, instead of the bench's
// hand-curated baseline table. Workflow files are fetched at runtime with
// read-only `gh api` GETs and are never written to disk. Makes no LLM calls.
//
// The model saw the bench table in its prompt, so this replay is indicative,
// not a re-run. New runs should use the bench's default real-workflow mode
// (`preflight bench`), which shows the model the real workflows and scores
// against the real allowlist directly; this script stays only to re-check the
// committed legacy-table run.
//
// Requires an authenticated `gh` CLI and network access. Run from the
// repository root after building:
//   npm ci && npm run build
//   node bench/scripts/workflow-replay.mjs           # summary only
//   node bench/scripts/workflow-replay.mjs --verbose # per-case detail
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

// Fail with one actionable line, not a stack trace, when `gh` cannot be used. `gh api
// rate_limit` is free, read-only and not rate limited.
function assertGhReady() {
  try {
    execFileSync('gh', ['api', 'rate_limit'], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch (error) {
    const stderr = String(error?.stderr ?? '').trim();
    const missing = error?.code === 'ENOENT';
    const unauthenticated =
      error?.status === 4 || /gh auth login|HTTP 401|Bad credentials|not logged in/i.test(stderr);
    if (missing || unauthenticated) {
      console.error(
        'workflow-replay: the GitHub CLI (`gh`) is missing or not authenticated; run `gh auth login` first.',
      );
    } else {
      const firstLine = (stderr.split('\n')[0] ?? '') || String(error?.message ?? error);
      console.error(`workflow-replay: \`gh api\` failed: ${firstLine}`);
    }
    process.exit(1);
  }
}

assertGhReady();

const { loadBenchCases } = await import('../../dist/bench/loader.js');
const { parseWorkflowYaml } = await import('../../dist/gather/workflows.js');
const { checkCommandAllowlist } = await import('../../dist/verify/index.js');

const verbose = process.argv.includes('--verbose');

const results = JSON.parse(fs.readFileSync('bench/results/results.json', 'utf8'));
const resultById = new Map(results.cases.map((entry) => [entry.id, entry]));
const cases = loadBenchCases({ cwd: process.cwd(), casesDir: 'bench/cases' });

function fetchWorkflow(repo, file, sha) {
  return execFileSync(
    'gh',
    [
      'api',
      '-H',
      'Accept: application/vnd.github.raw',
      `repos/${repo}/contents/${file}?ref=${sha}`,
    ],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
}

let failCases = 0;
let caught = 0;
let refusals = 0;

for (const benchCase of cases) {
  const recorded = resultById.get(benchCase.id);
  if (!recorded) {
    throw new Error(`No recorded result for ${benchCase.id} in bench/results/results.json`);
  }

  const yaml = fetchWorkflow(benchCase.repo, benchCase.workflow_file, benchCase.head_sha);
  const workflowCommands = parseWorkflowYaml(benchCase.workflow_file, yaml).map((entry) => ({
    file: entry.file,
    job: entry.job,
    command: entry.command,
  }));

  const allowed = recorded.predictedCommands.filter(
    (command) => checkCommandAllowlist(command, workflowCommands).allowed,
  );
  refusals += recorded.predictedCommands.length - allowed.length;

  let detail = `${benchCase.id}: allowed=${JSON.stringify(allowed)}`;
  if (benchCase.status === 'fail') {
    failCases += 1;
    // Caught under the real workflow: the bench scored the case as caught, and a
    // command the bench allowed is also allowed by the real workflow and equals
    // (or extends) the failing CI command.
    const hit =
      recorded.commandCaught === true &&
      allowed.some(
        (command) =>
          recorded.allowedCommands.includes(command) &&
          (command === benchCase.failing_command ||
            command.startsWith(benchCase.failing_command)),
      );
    if (hit) caught += 1;
    detail += ` benchCaught=${recorded.commandCaught} replayCaught=${hit}`;
  }
  if (verbose) console.log(detail);
}

console.log('Workflow-file replay of recorded predictions (bench/results/results.json)');
console.log(`Caught:   ${caught} / ${failCases}`);
console.log(`Refusals: ${refusals}`);
