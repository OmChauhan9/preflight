#!/usr/bin/env node
// LEGACY no-LLM baseline: reproduces the historical baseline row, which scores the trivial
// strategy (propose every command, list every changed file) against the hand-written
// REPO_BASELINE_COMMANDS table in src/bench/scorer.ts, NOT the repos' real workflows. That table
// includes commands absent from the real workflows, so these numbers say nothing about real CI.
//
// This script is a thin wrapper over the built-in baseline (`runBaselineBench`, the same code as
// `preflight bench --no-llm --baseline table`). For the honest baseline against each repo's REAL
// workflow files at the case's head SHA, run (needs an authenticated `gh`, no API key):
//   node dist/cli.js bench --no-llm --out /tmp/preflight-bench-baseline
//
// Run from the repository root after building:
//   npm ci && npm run build
//   node bench/scripts/no-llm-baseline.mjs
import { runBaselineBench } from '../../dist/bench/index.js';

const report = await runBaselineBench({
  cwd: process.cwd(),
  casesDir: 'bench/cases',
  commandSource: 'table',
});
const { metrics } = report;

console.log('LEGACY no-LLM baseline (hand-written table; propose every table command, list every changed file)');
console.log(`Caught:       ${metrics.caught} / ${metrics.failedCases}`);
console.log(`Target hit:   ${metrics.targetCaught} / ${metrics.failedCases}`);
console.log(`False alarms: ${metrics.falseAlarms} / ${metrics.passingCases}`);
console.log(`Refusals:     ${metrics.allowlistRefusals}`);
console.log('For the real-workflow baseline run: node dist/cli.js bench --no-llm');
