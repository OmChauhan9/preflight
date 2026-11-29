#!/usr/bin/env node
// No-LLM baseline for the bench corpus: for every case, propose every command in
// the bench's baseline table (REPO_BASELINE_COMMANDS in src/bench/scorer.ts) and
// list every changed file as a likely failure, then score with the project's own
// scoreBenchCase. Makes no LLM provider calls.
//
// Run from the repository root after building:
//   npm ci && npm run build
//   node bench/scripts/no-llm-baseline.mjs
import { loadBenchCases } from '../../dist/bench/loader.js';
import { buildDefaultCaseContext, scoreBenchCase } from '../../dist/bench/scorer.js';

const cases = loadBenchCases({ cwd: process.cwd(), casesDir: 'bench/cases' });

let failCases = 0;
let passCases = 0;
let caught = 0;
let targetHit = 0;
let falseAlarms = 0;
let refusals = 0;

for (const benchCase of cases) {
  const { workflowCommands } = buildDefaultCaseContext(benchCase);
  const output = {
    likely_failures: benchCase.changed_files.map((file) => ({
      category: 'test',
      target: file,
      file,
      reason: 'changed file',
    })),
    affected_jobs: [],
    commands: workflowCommands.map((entry) => entry.command),
    notes: '',
  };
  const score = scoreBenchCase(benchCase, output, workflowCommands);
  refusals += score.refusedCommands.length;
  if (benchCase.status === 'fail') {
    failCases += 1;
    if (score.commandCaught) caught += 1;
    if (score.targetCaught) targetHit += 1;
  } else {
    passCases += 1;
    if (score.falseAlarm) falseAlarms += 1;
  }
}

console.log('No-LLM baseline (propose every baseline command, list every changed file)');
console.log(`Caught:       ${caught} / ${failCases}`);
console.log(`Target hit:   ${targetHit} / ${failCases}`);
console.log(`False alarms: ${falseAlarms} / ${passCases}`);
console.log(`Refusals:     ${refusals}`);
