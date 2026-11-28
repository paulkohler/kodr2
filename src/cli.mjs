/**
 * CLI argument parsing and dispatch.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { DEFAULT_COMMIT_TIMEOUT_MS } from './commit.mjs';
import { runDoctorChecks } from './doctor.mjs';
import { parseEnvNames } from './env.mjs';
import {
  formatDoctorReport,
  formatModelsList,
  formatSimpleModelsList,
  formatStats,
} from './format.mjs';
import {
  evaluateGoal,
  runGoal,
  summarizeGoalResult,
  withReviewGate,
} from './goal.mjs';
import {
  DEFAULT_HEARTBEAT_MS,
  resolveContextWindow,
  resolveRequestTimeoutMs,
  resolveRunsDir,
  run,
} from './harness.mjs';
import { DEFAULT_INCIDENT_HEARTBEAT_MS } from './incident.mjs';
import {
  loopGoalMaxAttempts,
  loopTasksFile,
  runLoop,
  validateLoopStart,
} from './loop.mjs';
import { checklistAdapter, gitAdapter } from './loop-adapters.mjs';
import {
  hasCommits,
  isGitRepo,
  isTracked,
  registerExcludes,
} from './loop-git.mjs';
import {
  loopRecordFilename,
  loopsDir,
  writeLoopRecord,
} from './loop-record.mjs';
import { readMemory, runMemoryConsolidation } from './memory.mjs';
import { DEFAULT_MAX_RETRIES } from './model.mjs';
import { createProvider, resolveProviderName } from './provider.mjs';
import {
  createJsonReporter,
  createNullReporter,
  createTerminalReporter,
} from './reporter.mjs';
import { failOnReviewEnabled, reviewBlocks } from './review.mjs';
import {
  DEFAULT_SWEEP_GRACE_MS,
  detachedSurvivors,
  sweepDetachedChildren,
} from './shell.mjs';
import { computeStats, loadRunRecords } from './stats.mjs';
import { MAX_TOOL_TURNS } from './tool-loop.mjs';

const RUN_RECORD_FILENAME =
  /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-[0-9a-f]{8})?\.json$/i;

/**
 * @typedef {object} CliArgs
 * @property {string|null} command
 * @property {string|null} prompt
 * @property {string|null} cwd
 * @property {string|null} provider
 * @property {string|null} baseUrl
 * @property {string|null} model
 * @property {boolean|null} reasoning
 * @property {boolean} vision
 * @property {boolean|null} openrouterNoZdr
 * @property {boolean|null} openrouterAllowDataCollection
 * @property {string[]} openrouterProviderOnly
 * @property {boolean|null} cache
 * @property {string|null} test
 * @property {number} healTurns
 * @property {number} maxRunMs
 * @property {number|null} maxCostUsd
 * @property {number} maxToolTurns
 * @property {number|null} maxRepeatToolErrors
 * @property {number|null} maxRepeatToolCycles
 * @property {number|null} maxRepeatToolCycleLength
 * @property {number|null} requestTimeoutMs
 * @property {number|null} maxOutputTokens
 * @property {number|null} commandTimeoutMs
 * @property {number} maxAttempts
 * @property {string|null} tasksFile
 * @property {number|null} goalMaxAttempts
 * @property {number|null} retryBackoffMs
 * @property {string[]} resetPaths
 * @property {boolean|null} stopOnPark
 * @property {number|null} maxLoopMs
 * @property {number|null} maxLoopCost
 * @property {number|null} maxTasks
 * @property {number} heartbeatMs
 * @property {number} incidentHeartbeatMs
 * @property {number} modelRetries
 * @property {number|null} contextWindow
 * @property {string|null} reviewModel
 * @property {number|null} reviewContextWindow
 * @property {number|null} reviewMinToolCalls
 * @property {number|null} reviewMaxToolTurns
 * @property {boolean} failOnReview
 * @property {string|null} reviewProvider
 * @property {string|null} reviewBaseUrl
 * @property {boolean} reviewSwap
 * @property {boolean} quiet
 * @property {string[]} env
 * @property {string|null} continue
 * @property {string|null} runsDir
 * @property {boolean} noSave
 * @property {boolean} rawThenFixCommits
 * @property {boolean} memory
 * @property {boolean} memoryAutoApply
 * @property {boolean} apply
 * @property {boolean} debug
 * @property {number} commitTimeoutMs
 * @property {boolean} json
 * @property {boolean} events
 * @property {boolean} tui
 * @property {boolean} keepOrphans
 * @property {number|null} sweepGraceMs
 * @property {boolean} approveCommands
 * @property {boolean} noFail
 * @property {boolean} help
 * @property {boolean} version
 */

/** @typedef {import('./harness.mjs').RunResult} RunResult */

/**
 * Parse CLI arguments and run, then reap whatever the run's commands left
 * behind.
 *
 * The sweep is in a `finally` so it also runs on the error paths -- a run that
 * threw is exactly when something is most likely still running -- and here,
 * around the whole dispatch, so every front-end gets it: one-shot, goal, loop,
 * the TUI and the ACP server (see specs/orphan-sweep.yaml).
 * @param {string[]} argv - process.argv.slice(2)
 * @param {object} [options]
 * @param {function} [options.dispatch] - Overridable for tests; defaults to
 *   the command dispatch below. The only way to prove the reap survives a
 *   dispatch that throws without a model and a real failing run.
 * @returns {Promise<void>}
 */
export async function main(argv, options = {}) {
  const args = parseArgs(argv);
  const run = options.dispatch || dispatch;
  try {
    await run(args);
  } finally {
    await reapLeftoverChildren(args);
  }
}

/**
 * @param {CliArgs} args
 * @returns {Promise<void>}
 */
async function dispatch(args) {
  if (args.help) {
    printHelp();
    return;
  }

  if (args.version) {
    await printVersion();
    return;
  }

  if (
    args.maxOutputTokens !== null &&
    (!Number.isSafeInteger(args.maxOutputTokens) || args.maxOutputTokens < 0)
  ) {
    process.stderr.write(
      '--max-output-tokens must be a non-negative safe integer.\n',
    );
    process.exitCode = 1;
    return;
  }

  if (args.command === 'models') {
    await printModels(args);
    return;
  }

  if (args.command === 'doctor') {
    await printDoctor(args);
    return;
  }

  if (args.command === 'stats') {
    await printStats(args);
    return;
  }

  if (args.command === 'consolidate') {
    await runConsolidateCommand(args);
    return;
  }

  if (args.command === 'replay') {
    await runReplay(args);
    return;
  }

  if (args.command === 'goal') {
    await runGoalCommand(args);
    return;
  }

  if (args.command === 'loop') {
    await runLoopCommand(args);
    return;
  }

  if (args.command === 'acp') {
    await runAcpCommand(args);
    return;
  }

  if (tuiRequested(args)) {
    const tuiError = validateTui(args);
    if (tuiError) {
      process.stderr.write(`${tuiError}\n`);
      process.exitCode = 1;
      return;
    }
  } else if (!args.prompt) {
    process.stderr.write('Usage: kodr run "your prompt here"\n');
    process.stderr.write('Run `kodr --help` for more options.\n');
    process.exitCode = 1;
    return;
  }

  if (!Number.isInteger(args.healTurns) || args.healTurns < 0) {
    process.stderr.write('--heal-turns must be a non-negative integer.\n');
    process.exitCode = 1;
    return;
  }
  if (!Number.isInteger(args.maxRunMs) || args.maxRunMs < 0) {
    process.stderr.write('--max-run-ms must be a non-negative integer.\n');
    process.exitCode = 1;
    return;
  }
  // A float, unlike every other limit here: the interesting ceilings are
  // cents. NaN (from `--max-cost-usd abc`) must be an error rather than
  // silently falling through the resolver as "no ceiling at all".
  if (
    args.maxCostUsd !== null &&
    (!Number.isFinite(args.maxCostUsd) || args.maxCostUsd < 0)
  ) {
    process.stderr.write('--max-cost-usd must be a non-negative number.\n');
    process.exitCode = 1;
    return;
  }
  if (!Number.isInteger(args.maxToolTurns) || args.maxToolTurns < 1) {
    process.stderr.write('--max-tool-turns must be a positive integer.\n');
    process.exitCode = 1;
    return;
  }
  if (
    args.maxRepeatToolErrors !== null &&
    (!Number.isInteger(args.maxRepeatToolErrors) ||
      args.maxRepeatToolErrors < 0)
  ) {
    process.stderr.write(
      '--max-repeat-tool-errors must be a non-negative integer.\n',
    );
    process.exitCode = 1;
    return;
  }
  if (
    args.maxRepeatToolCycles !== null &&
    (!Number.isInteger(args.maxRepeatToolCycles) ||
      args.maxRepeatToolCycles < 0)
  ) {
    process.stderr.write(
      '--max-repeat-tool-cycles must be a non-negative integer.\n',
    );
    process.exitCode = 1;
    return;
  }
  if (
    args.maxRepeatToolCycleLength !== null &&
    (!Number.isInteger(args.maxRepeatToolCycleLength) ||
      args.maxRepeatToolCycleLength < 1)
  ) {
    process.stderr.write(
      '--max-repeat-tool-cycle-length must be a positive integer.\n',
    );
    process.exitCode = 1;
    return;
  }
  if (
    args.requestTimeoutMs !== null &&
    (!Number.isInteger(args.requestTimeoutMs) || args.requestTimeoutMs < 1)
  ) {
    process.stderr.write('--request-timeout-ms must be a positive integer.\n');
    process.exitCode = 1;
    return;
  }
  if (
    args.commandTimeoutMs !== null &&
    (!Number.isInteger(args.commandTimeoutMs) || args.commandTimeoutMs < 1)
  ) {
    process.stderr.write('--command-timeout-ms must be a positive integer.\n');
    process.exitCode = 1;
    return;
  }
  if (
    args.sweepGraceMs !== null &&
    (!Number.isInteger(args.sweepGraceMs) || args.sweepGraceMs < 0)
  ) {
    process.stderr.write('--sweep-grace-ms must be a non-negative integer.\n');
    process.exitCode = 1;
    return;
  }
  if (!Number.isInteger(args.heartbeatMs) || args.heartbeatMs < 0) {
    process.stderr.write('--heartbeat-ms must be a non-negative integer.\n');
    process.exitCode = 1;
    return;
  }
  if (
    !Number.isInteger(args.incidentHeartbeatMs) ||
    args.incidentHeartbeatMs < 0
  ) {
    process.stderr.write(
      '--incident-heartbeat-ms must be a non-negative integer.\n',
    );
    process.exitCode = 1;
    return;
  }
  if (!Number.isInteger(args.commitTimeoutMs) || args.commitTimeoutMs < 0) {
    process.stderr.write(
      '--commit-timeout-ms must be a non-negative integer.\n',
    );
    process.exitCode = 1;
    return;
  }
  if (!Number.isInteger(args.modelRetries) || args.modelRetries < 0) {
    process.stderr.write('--model-retries must be a non-negative integer.\n');
    process.exitCode = 1;
    return;
  }
  if (
    args.contextWindow !== null &&
    (!Number.isInteger(args.contextWindow) || args.contextWindow < 0)
  ) {
    process.stderr.write('--context-window must be a non-negative integer.\n');
    process.exitCode = 1;
    return;
  }
  if (
    args.reviewContextWindow !== null &&
    (!Number.isInteger(args.reviewContextWindow) ||
      args.reviewContextWindow < 0)
  ) {
    process.stderr.write(
      '--review-context-window must be a non-negative integer.\n',
    );
    process.exitCode = 1;
    return;
  }
  if (
    args.reviewMinToolCalls !== null &&
    (!Number.isInteger(args.reviewMinToolCalls) || args.reviewMinToolCalls < 0)
  ) {
    process.stderr.write(
      '--review-min-tool-calls must be a non-negative integer.\n',
    );
    process.exitCode = 1;
    return;
  }
  if (
    args.reviewMaxToolTurns !== null &&
    (!Number.isInteger(args.reviewMaxToolTurns) || args.reviewMaxToolTurns < 1)
  ) {
    process.stderr.write(
      '--review-max-tool-turns must be a positive integer.\n',
    );
    process.exitCode = 1;
    return;
  }
  const providerName = resolveProviderName(args.provider);
  if (!['lmstudio', 'openrouter', 'ollama'].includes(providerName)) {
    process.stderr.write(
      `Unknown provider "${providerName}" -- must be one of: lmstudio, openrouter, ollama.\n`,
    );
    process.exitCode = 1;
    return;
  }

  const cwd = resolve(args.cwd || '.');
  const options = {
    cwd,
    provider: args.provider,
    baseUrl: args.baseUrl,
    model: args.model,
    reasoning: args.reasoning,
    vision: visionEnabled(args),
    noZdr: args.openrouterNoZdr,
    allowDataCollection: args.openrouterAllowDataCollection,
    providerOrder: args.openrouterProviderOnly,
    cache: args.cache,
    testCommand: args.test,
    maxHealTurns: args.healTurns,
    maxRunMs: args.maxRunMs,
    maxCostUsd: args.maxCostUsd,
    maxToolTurns: args.maxToolTurns,
    maxRepeatToolErrors: args.maxRepeatToolErrors,
    maxRepeatToolCycles: args.maxRepeatToolCycles,
    maxRepeatToolCycleLength: args.maxRepeatToolCycleLength,
    requestTimeoutMs: args.requestTimeoutMs,
    maxOutputTokens: args.maxOutputTokens,
    commandTimeoutMs: args.commandTimeoutMs,
    heartbeatMs: args.heartbeatMs,
    incidentHeartbeatMs: args.incidentHeartbeatMs,
    maxRetries: args.modelRetries,
    reviewModel: args.reviewModel,
    reviewMinToolCalls: args.reviewMinToolCalls,
    reviewMaxToolTurns: args.reviewMaxToolTurns,
    reviewProvider: args.reviewProvider,
    reviewBaseUrl: args.reviewBaseUrl,
    reviewSwap: args.reviewSwap,
    quiet: args.quiet || args.json,
    // --events streams the run as NDJSON on stdout (specs/reporter.yaml); left
    // undefined otherwise so the harness picks the terminal/null reporter.
    reporter: args.events ? createJsonReporter() : undefined,
    envPassthrough: args.env,
    runsDir: args.runsDir,
    noSave: args.noSave,
    rawThenFixCommits: args.rawThenFixCommits,
    commitTimeoutMs: args.commitTimeoutMs,
    memory: args.memory,
    memoryAutoApply: args.memoryAutoApply,
    debug: args.debug,
    approveCommands: args.approveCommands,
    // Attended: an interactive terminal where output isn't being scraped
    // (--quiet) or consumed as machine-readable (--json) -- only then does
    // prompting for a y/N confirmation make sense. Both ends of the
    // terminal matter here, not just stdout: stdin also has to be a real
    // TTY, or a y/N prompt has nothing to actually read an answer from
    // (memory.mjs's own prompt timeout is a backstop, not a substitute
    // for getting this right at the source).
    memoryAttended:
      Boolean(process.stdout.isTTY) &&
      Boolean(process.stdin.isTTY) &&
      !args.quiet &&
      !args.json,
  };
  if (args.contextWindow !== null) {
    options.contextWindow = args.contextWindow;
  }
  if (args.reviewContextWindow !== null) {
    options.reviewContextWindow = args.reviewContextWindow;
  }

  // Handle continuation
  if (args.continue) {
    const prior = await loadPriorRun(
      cwd,
      args.continue,
      resolveRunsDir(cwd, args.runsDir),
    );
    if (prior) {
      options.priorMessages = prior.messages;
      options.priorFilesChanged = prior.filesChanged || [];
    } else {
      process.stderr.write('No prior run found to continue from.\n');
      process.exitCode = 1;
      return;
    }
  }

  // Interactive TUI: a multi-turn REPL over the same harness (specs/tui.yaml).
  // It supplies its own reporter and command-approval channel, so quiet/events
  // don't apply.
  if (tuiRequested(args)) {
    const { runTui } = await import('./tui.mjs');
    options.reporter = undefined;
    options.quiet = false;
    await runTui(args.prompt || '', options);
    return;
  }

  try {
    // Ctrl-C cancels the in-flight run (specs/cancel.yaml): the first SIGINT
    // aborts the current model request and lets run() unwind to a cancelled
    // result; a second forces a hard exit if the graceful stop hangs.
    const controller = new AbortController();
    options.signal = controller.signal;
    const disposeSignals = installCancellationHandlers(controller);
    let result;
    try {
      result = await run(args.prompt, options);
    } finally {
      disposeSignals();
    }
    if (args.json) {
      process.stdout.write(`${JSON.stringify(summarizeResult(result))}\n`);
    }
    process.exitCode = exitCodeFor(result, args);
  } catch (err) {
    if (args.json) {
      process.stdout.write(
        `${JSON.stringify({ stoppedReason: 'error', error: err.message })}\n`,
      );
    } else {
      process.stderr.write(`Error: ${err.message}\n`);
    }
    if (!noFailEnabled(args)) {
      process.exitCode = 1;
    }
  }
}

/**
 * A signal handler that cancels gracefully on the first SIGINT or SIGTERM
 * and force-quits on the second, in case graceful unwinding hangs. Returned
 * as a closure over a per-run controller and press counter so it is unit-
 * testable without sending real signals. `exit` is injectable for the same
 * reason (defaults to process.exit).
 * @param {AbortController} controller
 * @param {{ write: (s: string) => void }} [err] - Where notices go (default stderr)
 * @param {(code: number) => void} [exit] - Hard-exit fn (default process.exit)
 * @returns {(signalName?: string) => void}
 */
export function createSigintCanceller(controller, err = process.stderr, exit) {
  const hardExit = exit || ((code) => process.exit(code));
  let presses = 0;
  return (signalName = 'SIGINT') => {
    presses++;
    if (presses === 1) {
      if (signalName === 'SIGTERM') {
        err.write(
          '\nCancelling (SIGTERM) — send another signal to force quit.\n',
        );
      } else {
        err.write('\nCancelling — press Ctrl-C again to force quit.\n');
      }
      controller.abort();
      return;
    }
    err.write('\nForce quit.\n');
    if (signalName === 'SIGTERM') {
      hardExit(143);
    } else {
      hardExit(130);
    }
  };
}

/** Install paired signal handlers; dispose both when the command finishes.
 * @param {AbortController} controller
 * @returns {() => void}
 */
export function installCancellationHandlers(controller) {
  const cancel = createSigintCanceller(controller);
  const onSigint = () => cancel('SIGINT');
  const onSigterm = () => cancel('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  return () => {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  };
}

/**
 * Process exit code for a completed run. With --no-fail (or KODR_NO_FAIL) Kodr
 * always exits 0 — for external-verifier contexts (Terminal-Bench, arenas)
 * where the verifier is the judge and a non-zero agent exit is recorded as a
 * harness error rather than a clean reward 0.
 * @param {RunResult} result
 * @param {CliArgs} args
 * @returns {number}
 */
export function exitCodeFor(result, args) {
  if (noFailEnabled(args)) {
    return 0;
  }
  if (
    shouldFailProcess(result, {
      failOnReview: failOnReviewEnabled(args.failOnReview),
    })
  ) {
    return 1;
  }
  return 0;
}

/** @param {CliArgs} args */
function noFailEnabled(args) {
  if (args.noFail) {
    return true;
  }
  const env = process.env.KODR_NO_FAIL;
  return env === '1' || env === 'true';
}

/**
 * Whether the interactive TUI was requested (--tui or the `tui` subcommand).
 * @param {CliArgs} args
 */
export function tuiRequested(args) {
  return Boolean(args.tui) || args.command === 'tui';
}

/**
 * Validate a --tui invocation. Returns an error string, or null when the
 * request is valid. The TUI owns the terminal, so it needs a real interactive
 * TTY on both ends and is incompatible with the output modes that scrape or
 * silence stdout/stderr.
 * @param {CliArgs} args
 * @returns {string|null}
 */
export function validateTui(args) {
  if (args.json || args.quiet || args.events) {
    return '--tui cannot be combined with --json, --quiet, or --events.';
  }
  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    return '--tui requires an interactive terminal (stdin and stdout must be a TTY).';
  }
  return null;
}

/**
 * Whether the view_image tool should be offered, from --vision or KODR_VISION.
 * Off by default; vision can't be auto-detected (LM Studio reports only
 * tool_use even for a vision model), so the operator enables it explicitly.
 * @param {CliArgs} args
 * @returns {boolean}
 */
export function visionEnabled(args) {
  if (args.vision) {
    return true;
  }
  const env = process.env.KODR_VISION;
  return env === '1' || env === 'true';
}

/**
 * Whether a process a command left running should be left alone, from
 * --keep-orphans or KODR_KEEP_ORPHANS. Off by default: the unattended loop is
 * the case that matters, where nobody is watching to notice a leftover server
 * and a run can issue hundreds of commands. The flag is for an operator who
 * deliberately asked Kodr to start something long-lived and means to keep it
 * (see specs/orphan-sweep.yaml).
 * @param {CliArgs} args
 * @returns {boolean}
 */
export function keepOrphansEnabled(args) {
  if (args.keepOrphans) {
    return true;
  }
  const env = process.env.KODR_KEEP_ORPHANS;
  return env === '1' || env === 'true';
}

/**
 * SIGTERM-to-SIGKILL delay for the end-of-run sweep, from --sweep-grace-ms,
 * KODR_SWEEP_GRACE_MS, or the shell runner's default. Overridable like every
 * other limit here rather than fixed in code; a non-numeric or negative value
 * falls through to the default rather than turning the escalation into an
 * immediate SIGKILL.
 * @param {CliArgs} args
 * @returns {number}
 */
export function sweepGraceMs(args) {
  const candidates = [
    args.sweepGraceMs,
    Number(process.env.KODR_SWEEP_GRACE_MS),
  ];
  for (const candidate of candidates) {
    if (Number.isInteger(candidate) && candidate >= 0) {
      return candidate;
    }
  }
  return DEFAULT_SWEEP_GRACE_MS;
}

/**
 * Reap whatever this run's commands left running, and say what was found.
 *
 * Reported on stderr whether or not it was killed, and regardless of --quiet:
 * silence about a leaked process is the half of BACKLOG #11 that actually hurt
 * -- a server kept its port after `kodr` exited and nothing mentioned it.
 * --quiet exists to keep progress chatter off the terminal, not to hide this,
 * and stderr keeps --json output parseable.
 * @param {CliArgs} args
 * @param {{ write: (text: string) => void }} [err]
 * @returns {Promise<void>}
 */
export async function reapLeftoverChildren(args, err = process.stderr) {
  if (keepOrphansEnabled(args)) {
    const found = detachedSurvivors();
    if (found.pids.length > 0) {
      err.write(
        `kodr: ${describeLeftovers(found.pids)} left running by a command -- kept (--keep-orphans)\n`,
      );
    }
    return;
  }
  const swept = await sweepDetachedChildren({ graceMs: sweepGraceMs(args) });
  if (swept.pids.length === 0) {
    return;
  }
  let notice = `kodr: killed ${describeLeftovers(swept.pids)} left running by a command`;
  if (swept.escalated.length > 0) {
    notice = `${notice} (SIGKILL after ${sweepGraceMs(args)}ms: ${swept.escalated.join(', ')})`;
  }
  err.write(`${notice}\n`);
}

/**
 * @param {number[]} pids
 * @returns {string}
 */
function describeLeftovers(pids) {
  if (pids.length === 1) {
    return `1 process (pid ${pids[0]})`;
  }
  return `${pids.length} processes (pids ${pids.join(', ')})`;
}

/**
 * A compact, machine-readable summary of a run for --json mode. Lets an external
 * harness/adapter read what Kodr did (outcome and cost) without scraping output.
 * @param {RunResult} result
 * @returns {object}
 */
export function summarizeResult(result) {
  return {
    stoppedReason: result.stoppedReason,
    completed: result.stoppedReason === 'complete',
    toolTurns: result.toolTurns ?? 0,
    usage: result.usage ?? { prompt: 0, completion: 0, cost: 0 },
    compactions: result.compactions ?? 0,
    retries: result.retries ?? 0,
    healed: result.healed ?? null,
    healTurns: result.healTurns ?? null,
    verified: result.verification?.passed ?? null,
    noOpCompletion: result.noOpCompletion ?? false,
    filesChanged: result.filesChanged ?? [],
    packageCommands: result.packageCommands ?? [],
    response: result.response ?? '',
    error: result.error?.message ?? null,
    commits: result.commits ?? null,
    review: result.review ?? null,
  };
}

/**
 * The per-run options `kodr goal` and `kodr loop` hand to each run() they
 * drive. Both had a byte-identical copy of this object, which is how the
 * review pass came to be wired into `kodr run` alone: --review-model existed,
 * was documented, and was silently inert on the two commands that stand to
 * gain most from it. One definition, so the next option added reaches all of
 * them.
 *
 * `kodr run`'s own options block stays separate -- it carries five fields
 * these two have no use for (approveCommands, reporter, rawThenFixCommits,
 * commitTimeoutMs, memoryAttended) -- but it is a strict superset, so anything
 * added here belongs there too.
 * @param {CliArgs} args
 * @param {string} cwd
 * @param {boolean} quiet
 * @returns {import('./harness.mjs').RunOptions}
 */
export function buildRunOptions(args, cwd, quiet) {
  const runOptions = {
    cwd,
    provider: args.provider,
    baseUrl: args.baseUrl,
    model: args.model,
    reasoning: args.reasoning,
    vision: visionEnabled(args),
    noZdr: args.openrouterNoZdr,
    allowDataCollection: args.openrouterAllowDataCollection,
    providerOrder: args.openrouterProviderOnly,
    cache: args.cache,
    testCommand: args.test,
    maxHealTurns: args.healTurns,
    maxRunMs: args.maxRunMs,
    maxCostUsd: args.maxCostUsd,
    maxToolTurns: args.maxToolTurns,
    maxRepeatToolErrors: args.maxRepeatToolErrors,
    maxRepeatToolCycles: args.maxRepeatToolCycles,
    maxRepeatToolCycleLength: args.maxRepeatToolCycleLength,
    requestTimeoutMs: args.requestTimeoutMs,
    maxOutputTokens: args.maxOutputTokens,
    commandTimeoutMs: args.commandTimeoutMs,
    heartbeatMs: args.heartbeatMs,
    incidentHeartbeatMs: args.incidentHeartbeatMs,
    maxRetries: args.modelRetries,
    envPassthrough: args.env,
    runsDir: args.runsDir,
    noSave: args.noSave,
    memory: args.memory,
    memoryAutoApply: args.memoryAutoApply,
    reviewModel: args.reviewModel,
    reviewMinToolCalls: args.reviewMinToolCalls,
    reviewMaxToolTurns: args.reviewMaxToolTurns,
    reviewProvider: args.reviewProvider,
    reviewBaseUrl: args.reviewBaseUrl,
    reviewSwap: args.reviewSwap,
    debug: args.debug,
    quiet,
  };
  // Omitted rather than passed as null, so an explicit 0 is distinguishable
  // from "not set" downstream (see resolveContextWindow).
  if (args.contextWindow !== null) {
    runOptions.contextWindow = args.contextWindow;
  }
  if (args.reviewContextWindow !== null) {
    runOptions.reviewContextWindow = args.reviewContextWindow;
  }
  return runOptions;
}

/**
 * @param {RunResult} result
 * @param {{ failOnReview?: boolean }} [options] - failOnReview makes a blocking
 *   review verdict fail the process too. Off by default: the review pass has
 *   always been advisory, and a second model's static read is weaker evidence
 *   than a test command's exit code, so promoting it to a gate is opt-in.
 */
export function shouldFailProcess(result, options = {}) {
  if (result.stoppedReason && result.stoppedReason !== 'complete') {
    return true;
  }
  if (result.verification && result.verification.passed === false) {
    return true;
  }
  if (options.failOnReview && reviewBlocks(result.review)) {
    return true;
  }
  return false;
}

/**
 * Parse argv into structured options.
 * @param {string[]} argv
 * @returns {CliArgs}
 */
export function parseArgs(argv) {
  const args = {
    command: null,
    prompt: null,
    cwd: null,
    provider: null,
    baseUrl: null,
    model: null,
    // null (not false) so the KODR_REASONING/KODR_OPENROUTER_NO_ZDR/
    // KODR_OPENROUTER_ALLOW_DATA_COLLECTION env vars still take effect when
    // the corresponding flag isn't passed -- reasoningEnabled/zdrEnabled/
    // dataCollectionDenied treat an explicit false as an override that
    // always wins over the env var, so defaulting to false here would make
    // those env vars permanently unreachable through the CLI (see
    // specs/provider.yaml).
    reasoning: null,
    vision: false,
    // false, not null: keepOrphansEnabled checks for an explicit true first,
    // so KODR_KEEP_ORPHANS stays reachable when the flag is omitted. This has
    // to become null the day a --no-keep-orphans exists, since false would
    // then have to mean "explicitly off, beat the env var".
    keepOrphans: false,
    // null so KODR_SWEEP_GRACE_MS still reaches sweepGraceMs() when the flag
    // isn't passed -- same reasoning as maxRepeatToolErrors above.
    sweepGraceMs: null,
    openrouterNoZdr: null,
    openrouterAllowDataCollection: null,
    openrouterProviderOnly: [],
    cache: null,
    test: null,
    healTurns: 3,
    maxRunMs: 0,
    // null (not 0) so KODR_MAX_COST_USD still reaches maxCostUsd()'s resolver
    // when the flag isn't passed -- same reasoning as maxRepeatToolErrors.
    maxCostUsd: null,
    maxToolTurns: MAX_TOOL_TURNS,
    // null (not a number) so the KODR_MAX_REPEAT_TOOL_ERRORS env var still
    // reaches the resolver when the flag isn't passed -- a numeric default here
    // would always win over it (see maxRepeatToolErrors in tool-loop.mjs).
    maxRepeatToolErrors: null,
    // Null leaves both successful-cycle environment defaults reachable when
    // their matching CLI flags are omitted.
    maxRepeatToolCycles: null,
    maxRepeatToolCycleLength: null,
    // null so KODR_REQUEST_TIMEOUT_MS still reaches the resolver when the flag
    // isn't passed (same reasoning as maxRepeatToolErrors above).
    requestTimeoutMs: null,
    maxOutputTokens: null,
    // null so KODR_COMMAND_TIMEOUT_MS remains reachable when the CLI flag is
    // omitted; the registry resolves option -> env -> shell default.
    commandTimeoutMs: null,
    // null so KODR_GOAL_MAX_ATTEMPTS / KODR_LOOP_MAX_ATTEMPTS still reach
    // goalMaxAttempts()/loopMaxAttempts() when the flag isn't passed -- both
    // resolvers already fall through option -> env -> DEFAULT_MAX_ATTEMPTS
    // themselves; a hardcoded number here would shadow the env var the same
    // way a numeric default would for maxRepeatToolErrors above.
    maxAttempts: null,
    tasksFile: null,
    // null (not a number) so KODR_LOOP_GOAL_MAX_ATTEMPTS / _RETRY_BACKOFF_MS /
    // _MAX_MS / _MAX_COST / _MAX_TASKS still reach loop.mjs's resolvers when
    // the flag isn't passed -- same reasoning as maxRepeatToolErrors above.
    goalMaxAttempts: null,
    retryBackoffMs: null,
    resetPaths: [],
    // null (not a boolean) so KODR_LOOP_STOP_ON_PARK still reaches
    // loopStopOnPark's resolver when neither flag is passed.
    stopOnPark: null,
    maxLoopMs: null,
    maxLoopCost: null,
    maxTasks: null,
    heartbeatMs: DEFAULT_HEARTBEAT_MS,
    incidentHeartbeatMs: DEFAULT_INCIDENT_HEARTBEAT_MS,
    modelRetries: DEFAULT_MAX_RETRIES,
    contextWindow: null,
    reviewModel: null,
    reviewContextWindow: null,
    // null (not the numeric default) so the KODR_REVIEW_MIN_TOOL_CALLS and
    // KODR_REVIEW_MAX_TOOL_TURNS env vars still reach their resolvers when the
    // flags aren't passed -- minReviewToolCalls/reviewMaxToolTurns in
    // review.mjs return any integer they're handed, so a numeric default here
    // made both env vars permanently unreachable through the CLI.
    reviewMinToolCalls: null,
    reviewMaxToolTurns: null,
    // false, not null, is right here: failOnReviewEnabled checks for an
    // explicit true first, so KODR_FAIL_ON_REVIEW is still reachable. This
    // must become null the day a --no-fail-on-review exists, since false
    // would then have to mean "explicitly off, beat the env var".
    failOnReview: false,
    reviewProvider: null,
    reviewBaseUrl: null,
    // true, matching reviewSwapEnabled's default. --no-review-swap sets it
    // false explicitly, and the resolver treats an explicit false as beating
    // KODR_REVIEW_SWAP, which is what a paired-negation flag has to mean.
    reviewSwap: true,
    quiet: false,
    env: [],
    continue: null,
    runsDir: null,
    noSave: false,
    rawThenFixCommits: false,
    memory: false,
    memoryAutoApply: false,
    apply: false,
    debug: false,
    commitTimeoutMs: DEFAULT_COMMIT_TIMEOUT_MS,
    json: false,
    events: false,
    tui: false,
    approveCommands: false,
    noFail: false,
    help: false,
    version: false,
  };

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];

    if (arg === '--help' || arg === '-h') {
      args.help = true;
      i++;
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      args.version = true;
      i++;
      continue;
    }
    if (arg === '--quiet' || arg === '-q') {
      args.quiet = true;
      i++;
      continue;
    }
    if (arg === '--cwd' && argv[i + 1]) {
      args.cwd = argv[++i];
      i++;
      continue;
    }
    if (arg === '--provider' && argv[i + 1]) {
      args.provider = argv[++i];
      i++;
      continue;
    }
    if (arg === '--base-url' && argv[i + 1]) {
      args.baseUrl = argv[++i];
      i++;
      continue;
    }
    if (arg === '--model' && argv[i + 1]) {
      args.model = argv[++i];
      i++;
      continue;
    }
    if (arg === '--reasoning') {
      args.reasoning = true;
      i++;
      continue;
    }
    if (arg === '--vision') {
      args.vision = true;
      i++;
      continue;
    }
    if (arg === '--keep-orphans') {
      args.keepOrphans = true;
      i++;
      continue;
    }
    if (arg === '--sweep-grace-ms' && argv[i + 1]) {
      args.sweepGraceMs = Number(argv[i + 1]);
      i += 2;
      continue;
    }
    if (arg === '--openrouter-no-zdr') {
      args.openrouterNoZdr = true;
      i++;
      continue;
    }
    if (arg === '--openrouter-allow-data-collection') {
      args.openrouterAllowDataCollection = true;
      i++;
      continue;
    }
    if (arg === '--openrouter-provider-only' && argv[i + 1]) {
      args.openrouterProviderOnly = parseEnvNames(argv[++i]);
      i++;
      continue;
    }
    if (arg === '--cache') {
      args.cache = true;
      i++;
      continue;
    }
    if (arg === '--no-cache') {
      args.cache = false;
      i++;
      continue;
    }
    if (arg === '--test' && argv[i + 1]) {
      args.test = argv[++i];
      i++;
      continue;
    }
    if ((arg === '--prompt' || arg === '-p') && argv[i + 1]) {
      args.prompt = argv[++i];
      i++;
      continue;
    }
    if (arg === '--heal-turns' && argv[i + 1]) {
      args.healTurns = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--max-run-ms' && argv[i + 1]) {
      args.maxRunMs = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--max-cost-usd' && argv[i + 1]) {
      args.maxCostUsd = Number.parseFloat(argv[++i]);
      i++;
      continue;
    }
    if (arg === '--max-tool-turns' && argv[i + 1]) {
      args.maxToolTurns = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--max-attempts' && argv[i + 1]) {
      args.maxAttempts = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--tasks' && argv[i + 1]) {
      args.tasksFile = argv[++i];
      i++;
      continue;
    }
    if (arg === '--goal-max-attempts' && argv[i + 1]) {
      args.goalMaxAttempts = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--retry-backoff-ms' && argv[i + 1]) {
      args.retryBackoffMs = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--reset-paths' && argv[i + 1]) {
      args.resetPaths.push(argv[++i]);
      i++;
      continue;
    }
    if (arg === '--stop-on-park') {
      args.stopOnPark = true;
      i++;
      continue;
    }
    if (arg === '--no-stop-on-park') {
      args.stopOnPark = false;
      i++;
      continue;
    }
    if (arg === '--max-loop-ms' && argv[i + 1]) {
      args.maxLoopMs = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--max-loop-cost' && argv[i + 1]) {
      args.maxLoopCost = Number.parseFloat(argv[++i]);
      i++;
      continue;
    }
    if (arg === '--max-tasks' && argv[i + 1]) {
      args.maxTasks = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--max-repeat-tool-errors' && argv[i + 1]) {
      args.maxRepeatToolErrors = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--max-repeat-tool-cycles' && argv[i + 1]) {
      args.maxRepeatToolCycles = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--max-repeat-tool-cycle-length' && argv[i + 1]) {
      args.maxRepeatToolCycleLength = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--max-output-tokens') {
      args.maxOutputTokens = Number(argv[i + 1]);
      i += 2;
      continue;
    }
    if (arg === '--request-timeout-ms' && argv[i + 1]) {
      args.requestTimeoutMs = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--command-timeout-ms' && argv[i + 1]) {
      args.commandTimeoutMs = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--heartbeat-ms' && argv[i + 1]) {
      args.heartbeatMs = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--incident-heartbeat-ms' && argv[i + 1]) {
      args.incidentHeartbeatMs = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--model-retries' && argv[i + 1]) {
      args.modelRetries = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--context-window' && argv[i + 1]) {
      args.contextWindow = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--review-model' && argv[i + 1]) {
      args.reviewModel = argv[++i];
      i++;
      continue;
    }
    if (arg === '--review-context-window' && argv[i + 1]) {
      args.reviewContextWindow = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--fail-on-review') {
      args.failOnReview = true;
      i++;
      continue;
    }
    if (arg === '--review-provider' && argv[i + 1]) {
      args.reviewProvider = argv[++i];
      i++;
      continue;
    }
    if (arg === '--review-base-url' && argv[i + 1]) {
      args.reviewBaseUrl = argv[++i];
      i++;
      continue;
    }
    if (arg === '--review-swap') {
      args.reviewSwap = true;
      i++;
      continue;
    }
    if (arg === '--no-review-swap') {
      args.reviewSwap = false;
      i++;
      continue;
    }
    if (arg === '--review-min-tool-calls' && argv[i + 1]) {
      args.reviewMinToolCalls = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--review-max-tool-turns' && argv[i + 1]) {
      args.reviewMaxToolTurns = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--env' && argv[i + 1]) {
      args.env = parseEnvNames(argv[++i]);
      i++;
      continue;
    }
    if (arg === '--continue' && argv[i + 1]) {
      args.continue = argv[++i];
      i++;
      continue;
    }
    if (arg === '--runs-dir' && argv[i + 1]) {
      args.runsDir = argv[++i];
      i++;
      continue;
    }
    if (arg === '--no-save') {
      args.noSave = true;
      i++;
      continue;
    }
    if (arg === '--raw-then-fix-commits') {
      args.rawThenFixCommits = true;
      i++;
      continue;
    }
    if (arg === '--commit-timeout-ms' && argv[i + 1]) {
      args.commitTimeoutMs = parseInt(argv[++i], 10);
      i++;
      continue;
    }
    if (arg === '--memory') {
      args.memory = true;
      i++;
      continue;
    }
    if (arg === '--memory-auto-apply') {
      args.memoryAutoApply = true;
      i++;
      continue;
    }
    if (arg === '--apply') {
      args.apply = true;
      i++;
      continue;
    }
    if (arg === '--json') {
      args.json = true;
      i++;
      continue;
    }
    if (arg === '--events') {
      args.events = true;
      i++;
      continue;
    }
    if (arg === '--tui') {
      args.tui = true;
      i++;
      continue;
    }
    if (arg === '--approve-commands') {
      args.approveCommands = true;
      i++;
      continue;
    }
    if (arg === '--no-fail') {
      args.noFail = true;
      i++;
      continue;
    }
    if (arg === '--debug') {
      args.debug = true;
      i++;
      continue;
    }

    // Positional: first is command, second is prompt
    if (!args.command) {
      args.command = arg;
    } else if (!args.prompt) {
      args.prompt = arg;
    }

    i++;
  }

  // `kodr run "prompt"` — command is "run", prompt is the next arg
  // `kodr run -p "prompt"` — compatibility alias for old operator scripts
  // `kodr "prompt"` — no command, prompt is the first arg
  if (args.command === 'run') {
    // prompt is already set from positional
  } else if (args.command === 'models') {
    // standalone subcommand — lists models, takes no prompt
  } else if (args.command === 'doctor') {
    // standalone subcommand — preflight checks, takes no prompt
  } else if (args.command === 'stats') {
    // standalone subcommand — aggregates run records, takes no prompt
  } else if (args.command === 'replay') {
    // `kodr replay <last|path>` — the ref lands in args.prompt via the
    // generic "second positional" capture above; replay reads it as a ref,
    // not a task prompt, and re-runs the referenced record's own prompt.
  } else if (args.command === 'goal') {
    // `kodr goal "<goal>"` — the goal text lands in args.prompt via the second
    // positional; goal reads it as the success criterion the judge assesses,
    // not a one-shot task prompt. Don't shorthand a bare `kodr goal` into a run.
  } else if (args.command === 'loop') {
    // `kodr loop` — no prompt; the checklist file (--tasks, default TASKS.md)
    // supplies the tasks. Don't shorthand a bare `kodr loop` into a run.
  } else if (args.command === 'tui') {
    // `kodr tui ["prompt"]` — launch the interactive TUI; the prompt is
    // optional (typed into the input box otherwise), so don't shorthand a
    // bare `kodr tui` into a run with prompt "tui".
  } else if (args.command === 'acp') {
    // `kodr acp` — launch the ACP front-end over stdio (specs/acp.yaml). Takes
    // no prompt (the client sends prompts as session/prompt requests), so don't
    // shorthand a bare `kodr acp` into a run with prompt "acp".
  } else if (args.command === 'consolidate') {
    // `kodr consolidate` — rewrite MEMORY.md into its smallest faithful form
    // (specs/memory.yaml). Takes no prompt; don't shorthand a bare
    // `kodr consolidate` into a run with prompt "consolidate".
  } else if (args.command && !args.prompt) {
    // Treat the command as the prompt (shorthand)
    args.prompt = args.command;
    args.command = 'run';
  }

  return args;
}

function printHelp() {
  const help = `
kodr — a one-shot coding harness for LM Studio

Usage:
  kodr run "your prompt"          Run a coding task
  kodr "your prompt"              Shorthand for 'kodr run'
  kodr models                     List LM Studio models and their context windows
  kodr doctor                     Preflight checks: LM Studio, a loaded model, git, Node.js version
  kodr stats                      Aggregate rates (heal, retry, compaction, verify) across saved runs
  kodr replay <last|path>         Re-run a saved run's original prompt fresh, to check reproducibility
  kodr goal "<goal>"              Iterate run() until a model judge says the goal is met (specs/goal.yaml)
  kodr loop                       Drive a checklist (--tasks, default TASKS.md) unattended: commit on
                                  green, retry on red, revert-and-park on giving up (specs/loop.yaml)
  kodr acp                        Serve Kodr as an ACP agent over stdio for an editor (specs/acp.yaml)
  kodr consolidate                Rewrite MEMORY.md into its smallest faithful form: merge duplicate
                                  lessons, drop stale ones. Asks before rewriting; --apply skips the
                                  prompt; unattended it writes a proposal file instead (specs/memory.yaml)

Options:
  --cwd <path>                    Workspace directory (default: .)
  --provider <name>                lmstudio, openrouter, or ollama (or KODR_PROVIDER; default: lmstudio)
  --base-url <url>                Provider API URL (default: http://localhost:1234/v1 for
                                  lmstudio, https://openrouter.ai/api/v1 for openrouter,
                                  http://localhost:11434/v1 for ollama -- pass
                                  https://ollama.com/v1 for Ollama's hosted API instead of a
                                  local install, with OLLAMA_API_KEY set)
  --model <id>                    Model identifier (or KODR_MODEL; auto-detected from LM Studio
                                  if omitted -- required with --provider openrouter)
  --reasoning                     Request reasoning tokens (or KODR_REASONING). Only
                                  --provider openrouter supports this today -- errors otherwise.
                                  See specs/provider.yaml.
  --vision                        Offer the view_image tool so a vision-capable model can see
                                  image files (or KODR_VISION). Off by default; enable it when
                                  pointing Kodr at a vision model. See specs/vision.yaml.
  --openrouter-no-zdr             Disable Zero Data Retention routing (or KODR_OPENROUTER_NO_ZDR).
                                  On by default with --provider openrouter -- only routes to
                                  providers with a ZDR policy.
  --openrouter-allow-data-collection
                                  Allow routing to providers that collect/train on prompt data (or
                                  KODR_OPENROUTER_ALLOW_DATA_COLLECTION). Denied by default with
                                  --provider openrouter.
  --openrouter-provider-only <a,b> Restrict/prioritize OpenRouter's upstream inference providers,
                                  e.g. "akashml,parasail" (or KODR_OPENROUTER_PROVIDER_ONLY). Maps
                                  to OpenRouter's provider.order. See
                                  https://openrouter.ai/docs/features/provider-routing.
  --cache                        Enable Anthropic prompt caching on OpenRouter (or KODR_CACHE=1).
                                 On by default for anthropic/* model ids; off otherwise.
  --no-cache                     Disable Anthropic prompt caching even for anthropic/* models
                                 (or KODR_CACHE=0).
  --prompt, -p <text>             Prompt text (compatibility alias)
  --test <command>                First Stop hook (e.g. "npm test"); see .kodr/hooks.json
  --heal-turns <n>                Max repair turns (default: 3)
  --max-run-ms <n>                Stop between turns after this many ms (default: 0, disabled)
  --max-cost-usd <n>              Stop between turns once the run has spent this much, across
                                  build, heal, review and memory (default: 0, disabled, or
                                  KODR_MAX_COST_USD). Hosted providers only -- LM Studio and
                                  Ollama report no cost, so it is inert there. A backstop for
                                  one runaway run; set an account-level cap as well.
  --max-tool-turns <n>            Model-response ceiling per loop, including truncated
                                  continuations (default: 50)
  --max-repeat-tool-errors <n>    Stop after the same tool call fails this many times in a
                                  row (default: 3, or KODR_MAX_REPEAT_TOOL_ERRORS; 0 disables)
  --max-repeat-tool-cycles <n>    Stop after this many repeats of a successful call cycle
                                  (default: 2, or KODR_MAX_REPEAT_TOOL_CYCLES; 0 disables)
  --max-repeat-tool-cycle-length <n>
                                  Largest cycle length checked (default: 4, or
                                  KODR_MAX_REPEAT_TOOL_CYCLE_LENGTH)
  --max-output-tokens <n>         Per-response token cap (0 = provider default)
                                  (or KODR_MAX_OUTPUT_TOKENS)
  --request-timeout-ms <n>        Hard per-request timeout ceiling, independent of --max-run-ms,
                                  so a stalled backend fails one request instead of hanging
                                  (default: 600000 = 10 min, or KODR_REQUEST_TIMEOUT_MS)
  --command-timeout-ms <n>        Timeout for each model-issued run_command
                                  (default: 600000 = 10 min, or KODR_COMMAND_TIMEOUT_MS)
  --keep-orphans                  Leave processes a command detached (nohup server &) running
                                  when the run exits, instead of killing them. They are
                                  reported either way (or KODR_KEEP_ORPHANS)
  --sweep-grace-ms <n>            SIGTERM-to-SIGKILL delay for that end-of-run sweep
                                  (default: 2000, or KODR_SWEEP_GRACE_MS)
  --max-attempts <n>              For 'kodr goal': cap on build+judge iterations (default: 3,
                                  or KODR_GOAL_MAX_ATTEMPTS). For 'kodr loop': outer retries per
                                  plain task before parking (default: 3, or KODR_LOOP_MAX_ATTEMPTS)
  --tasks <file>                  For 'kodr loop': the checklist (default: TASKS.md, or
                                  KODR_LOOP_TASKS_FILE)
  --goal-max-attempts <n>         For 'kodr loop': build+judge attempts per GOAL: item before
                                  parking (default: 4, or KODR_LOOP_GOAL_MAX_ATTEMPTS)
  --retry-backoff-ms <n>          For 'kodr loop': wait before retrying a plain task's attempt
                                  that ended in a transient error (default: 5000, or
                                  KODR_LOOP_RETRY_BACKOFF_MS; 0 disables)
  --reset-paths <path>            For 'kodr loop': a gitignored path to wipe on park, alongside
                                  git reset --hard (repeatable, or KODR_LOOP_RESET_PATHS)
  --stop-on-park, --no-stop-on-park
                                  For 'kodr loop': stop the whole loop when a task parks, rather
                                  than carrying on (default: stop, or KODR_LOOP_STOP_ON_PARK)
  --max-loop-ms <n>               For 'kodr loop': wall-clock ceiling for the whole loop, checked
                                  between tasks (default: 0, disabled, or KODR_LOOP_MAX_MS)
  --max-loop-cost <n>             For 'kodr loop': cumulative cost ceiling across the loop, checked
                                  between tasks (default: 0, disabled, or KODR_LOOP_MAX_COST)
  --max-tasks <n>                 For 'kodr loop': stop after this many tasks -- the cheap way to
                                  smoke-test a checklist (default: 0, disabled, or KODR_LOOP_MAX_TASKS)
  --heartbeat-ms <n>              Stop-hook "still running" notice interval (or KODR_HEARTBEAT_MS; default: 30000, 0 disables)
  --incident-heartbeat-ms <n>     On-disk heartbeat interval for detecting a run that
                                  never exited cleanly (or KODR_INCIDENT_HEARTBEAT_MS;
                                  default: 30000, 0 disables)
  --model-retries <n>             Retries for a 5xx chat response, e.g. a local backend crash (or KODR_MODEL_RETRIES; default: 1, 0 disables)
  --context-window <n>            Max context window in tokens; compact at 80% (or KODR_CONTEXT_WINDOW;
                                  auto-detected from the loaded model, falls back to 8192; 0 disables)
  --review-model <id>             Run a review pass on this model after a successful build.
                                  Kodr owns the LM Studio load/unload/verify sequencing for
                                  both models via lms (see specs/lms.yaml). Omitted (the
                                  default): a single model serves both roles, unchanged.
  --review-context-window <n>     Context window for the review model (default: same as --context-window)
  --review-min-tool-calls <n>     Tool-call floor before a review counts as grounded (or
                                  KODR_REVIEW_MIN_TOOL_CALLS; default: 2, 0 disables the floor)
  --review-max-tool-turns <n>     Tool-turn ceiling per review attempt (or KODR_REVIEW_MAX_TOOL_TURNS; default: 12)
  --review-provider <name>        Run the review model on a different provider than the build
                                  (or KODR_REVIEW_PROVIDER). Implies its own base URL.
  --review-base-url <url>         Run the review model against a different endpoint, e.g. a
                                  second LM Studio instance (or KODR_REVIEW_BASE_URL).
  --no-review-swap                Don't load/unload models around the review pass (or
                                  KODR_REVIEW_SWAP=0). Use with --review-base-url or
                                  --review-provider so both models stay resident: the swap
                                  otherwise costs two full model loads per attempt.
  --fail-on-review                Treat a review FAIL verdict as a failure: exit non-zero
                                  (or KODR_FAIL_ON_REVIEW). Off by default -- a review is
                                  advisory unless you ask for it to be a gate, and a second
                                  model's static read is weaker evidence than --test.
  --env <a,b,c>                   Extra env vars to expose to commands (CSV of names)
  --continue <last|path>          Continue from a prior run
  --runs-dir <path>               Where to write run transcripts (or KODR_RUNS_DIR)
  --no-save                       Don't write a run transcript (or KODR_NO_SAVE)
  --raw-then-fix-commits          Commit the build's raw output immediately, then any heal
                                  fix as a separate commit on top (or KODR_RAW_THEN_FIX_COMMITS).
                                  Off by default; skipped with a notice outside a git repo.
  --commit-timeout-ms <n>         Timeout for each git call raw-then-fix commit mode makes
                                  (or KODR_COMMIT_TIMEOUT_MS; default: 30000)
  --memory                        Propose lessons for future runs in this workspace at the
                                  end of the run (or KODR_MEMORY). Off by default. Never
                                  writes to MEMORY.md without a human decision -- an
                                  attended terminal gets a y/N prompt, otherwise a proposal
                                  file is written next to the run transcript.
  --memory-auto-apply             Skip the confirmation prompt and apply proposed notes
                                  directly; opt-in only, for a pipeline that has already
                                  decided to trust the loop.
  --apply                         (consolidate) Rewrite MEMORY.md without the y/N prompt;
                                  the prior content is still backed up to the runs dir.
  --json                          Print a machine-readable run summary to stdout
  --events                        Stream the run as newline-delimited JSON events on stdout
                                  (specs/reporter.yaml); can be combined with --json
  --tui                           Launch the interactive full-screen REPL (specs/tui.yaml);
                                  also "kodr tui". Needs an interactive terminal.
  --approve-commands              In the TUI, prompt for y/N approval before each run_command
  --no-fail                       Always exit 0 (or KODR_NO_FAIL); for external-verifier runs
  --debug                         Write every model request's raw request/response to a
                                  JSONL sidecar next to the run transcript (or KODR_DEBUG).
                                  Off by default; for diagnosing a malformed model response.
  --quiet, -q                     Suppress streaming output
  --help, -h                      Show this help
  --version, -v                   Show version

Examples:
  kodr run "add input validation to server.mjs"
  kodr run -p "add input validation to server.mjs"
  kodr "fix the failing test" --test "node --test"   # --test is a Stop hook
  kodr "add error handling" --continue last
  kodr "/compact" --continue last
  kodr replay last                                    # rerun the last run's own prompt fresh
  kodr goal "the /health route is documented and has a test" --test "node --test" --max-attempts 4
  kodr loop --tasks TASKS.md --test "node --test"     # drive a checklist unattended
`;
  process.stdout.write(`${help.trim()}\n`);
}

/** @param {CliArgs} args */
async function printModels(args) {
  let client;
  try {
    client = createProvider({
      provider: args.provider,
      baseUrl: args.baseUrl,
      model: args.model,
    });
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }
  // richModels() (lmstudio) already catches its own errors and degrades to
  // [] -- see model.mjs -- but models() (openrouter/ollama) does not; a
  // connection failure there must not reach the caller as an unhandled
  // rejection (this command isn't wrapped in the `run` subcommand's own
  // try/catch, since subcommands return before reaching it).
  try {
    if (client.capabilities.contextProbing) {
      const models = await client.richModels();
      process.stdout.write(`${formatModelsList(models, args.baseUrl)}\n`);
      return;
    }
    const models = await client.models();
    process.stdout.write(
      `${formatSimpleModelsList(models, resolveProviderName(args.provider), args.baseUrl)}\n`,
    );
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
  }
}

/** @param {CliArgs} args */
async function printDoctor(args) {
  const report = await runDoctorChecks({
    provider: args.provider,
    baseUrl: args.baseUrl,
    model: args.model,
  });
  process.stdout.write(`${formatDoctorReport(report)}\n`);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

/** @param {CliArgs} args */
async function printStats(args) {
  const cwd = resolve(args.cwd || '.');
  const runsDir = resolveRunsDir(cwd, args.runsDir);
  const records = await loadRunRecords(runsDir);
  const stats = computeStats(records);
  process.stdout.write(`${formatStats(stats)}\n`);
}

/**
 * `kodr consolidate` -- ask the model to rewrite MEMORY.md into its smallest
 * faithful form, and apply only with a human decision in the loop (attended
 * y/N, or --apply). See specs/memory.yaml.
 * @param {CliArgs} args
 */
export async function runConsolidateCommand(args) {
  const cwd = resolve(args.cwd || '.');
  const runsDir = resolveRunsDir(cwd, args.runsDir);

  // Checked before any provider setup: "nothing to consolidate" should not
  // require a reachable model server to say so.
  if (!(await readMemory(cwd))) {
    process.stdout.write('no MEMORY.md to consolidate\n');
    return;
  }

  let client;
  let modelId;
  try {
    client = createProvider({
      provider: args.provider,
      baseUrl: args.baseUrl,
      model: args.model,
      timeout: resolveRequestTimeoutMs(args.requestTimeoutMs),
      maxOutputTokens: args.maxOutputTokens,
      maxRetries: args.modelRetries,
      reasoning: args.reasoning,
      noZdr: args.openrouterNoZdr,
      allowDataCollection: args.openrouterAllowDataCollection,
      providerOrder: args.openrouterProviderOnly,
      cache: args.cache,
    });
    modelId = await client.resolveModel();
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const attended =
    Boolean(process.stdout.isTTY) && !args.quiet && !args.json && !args.apply;
  // Consolidation is a single model call, but on a long MEMORY.md with a
  // reasoning model it is not a quick one -- Ctrl-C has to reach it.
  const controller = new AbortController();
  const disposeSignals = installCancellationHandlers(controller);
  let result;
  try {
    result = await runMemoryConsolidation({
      client,
      modelId,
      cwd,
      runsDir,
      attended,
      apply: args.apply,
      noSave: args.noSave,
      signal: controller.signal,
    });
  } finally {
    disposeSignals();
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    reportConsolidation(result);
  }
  // A cancel exits non-zero for the same reason a cancelled run does
  // (specs/cancel.yaml): the operator stopped it, so it did not succeed.
  if (result.error || result.cancelled) {
    process.exitCode = 1;
  }
}

/**
 * @param {import('./memory.mjs').MemoryConsolidation} result
 */
function reportConsolidation(result) {
  if (result.cancelled) {
    process.stderr.write('consolidation cancelled\n');
    return;
  }
  if (result.error) {
    process.stderr.write(`consolidation failed: ${result.error}\n`);
    return;
  }
  if (!result.proposed) {
    process.stdout.write(`${result.reason || 'nothing to consolidate'}\n`);
    return;
  }
  if (result.notes === '') {
    process.stdout.write('MEMORY.md is already tight -- no changes.\n');
    return;
  }
  if (result.applied) {
    let backupNote = '';
    if (result.backupPath) {
      backupNote = ` (previous content backed up to ${result.backupPath})`;
    }
    process.stdout.write(`MEMORY.md consolidated${backupNote}.\n`);
    return;
  }
  if (result.proposalPath) {
    process.stdout.write(
      `Consolidation proposal written to ${result.proposalPath} -- review it, then rerun with --apply or replace MEMORY.md yourself.\n`,
    );
    return;
  }
  process.stdout.write('Consolidation discarded.\n');
}

/**
 * `kodr replay <last|path>` -- re-run a saved run record's original prompt
 * fresh (no prior conversation), against the same cwd/model/test command,
 * to check whether a failure reproduces. See specs/replay.yaml.
 * @param {CliArgs} args
 */
export async function runReplay(args) {
  const ref = args.prompt;
  if (!ref) {
    process.stderr.write('Usage: kodr replay <last|path>\n');
    process.exitCode = 1;
    return;
  }

  const cwd = resolve(args.cwd || '.');
  const runsDir = resolveRunsDir(cwd, args.runsDir);
  const prior = await loadPriorRun(cwd, ref, runsDir);
  if (!prior?.metadata?.prompt) {
    process.stderr.write(
      'No prior run found to replay, or it has no recorded prompt.\n',
    );
    process.exitCode = 1;
    return;
  }

  const options = {
    cwd: prior.metadata.cwd || cwd,
    provider: args.provider || prior.metadata.provider,
    baseUrl: args.baseUrl || prior.metadata.baseUrl,
    model: args.model || prior.metadata.model,
    reasoning: args.reasoning,
    vision: visionEnabled(args),
    noZdr: args.openrouterNoZdr,
    allowDataCollection: args.openrouterAllowDataCollection,
    providerOrder: args.openrouterProviderOnly,
    cache: args.cache,
    testCommand: prior.metadata.testCommand || undefined,
    maxHealTurns: prior.metadata.maxHealTurns,
    maxRunMs: prior.metadata.maxRunMs,
    commandTimeoutMs: args.commandTimeoutMs ?? prior.metadata.commandTimeoutMs,
    maxToolTurns: prior.metadata.maxToolTurns,
    envPassthrough: prior.metadata.envPassthrough,
    contextWindow: prior.metadata.contextWindow,
    quiet: args.quiet || args.json,
    reporter: args.events ? createJsonReporter() : undefined,
    runsDir: args.runsDir,
    noSave: args.noSave,
    debug: args.debug,
  };

  try {
    const result = await run(prior.metadata.prompt, options);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(summarizeResult(result))}\n`);
    }
    process.exitCode = exitCodeFor(result, args);
  } catch (err) {
    if (args.json) {
      process.stdout.write(
        `${JSON.stringify({ stoppedReason: 'error', error: err.message })}\n`,
      );
    } else {
      process.stderr.write(`Error: ${err.message}\n`);
    }
    if (!noFailEnabled(args)) {
      process.exitCode = 1;
    }
  }
}

/**
 * Process exit code for a goal loop: 0 iff the goal was met (unless --no-fail).
 * @param {import('./goal.mjs').GoalResult} result
 * @param {CliArgs} args
 * @returns {number}
 */
export function goalExitCode(result, args) {
  if (noFailEnabled(args)) {
    return 0;
  }
  if (result.met) {
    return 0;
  }
  return 1;
}

/**
 * `kodr goal "<goal>"` — the evaluator loop (specs/goal.yaml). Iterate run()
 * until a read-only model judge confirms the goal is met, or --max-attempts is
 * hit. Each attempt is one full run() (build + test/heal); the judge decides
 * whether to continue and its feedback is carried into the next attempt as a
 * continuation. In P0 the judge runs on the same provider/model as the build.
 * @param {CliArgs} args
 */
export async function runGoalCommand(args) {
  const goal = args.prompt;
  if (!goal) {
    process.stderr.write(
      'Usage: kodr goal "<goal>" [--test cmd] [--max-attempts n]\n',
    );
    process.exitCode = 1;
    return;
  }
  if (
    args.maxAttempts !== null &&
    (!Number.isInteger(args.maxAttempts) || args.maxAttempts < 1)
  ) {
    process.stderr.write('--max-attempts must be a positive integer.\n');
    process.exitCode = 1;
    return;
  }
  const providerName = resolveProviderName(args.provider);
  if (!['lmstudio', 'openrouter', 'ollama'].includes(providerName)) {
    process.stderr.write(
      `Unknown provider "${providerName}" -- must be one of: lmstudio, openrouter, ollama.\n`,
    );
    process.exitCode = 1;
    return;
  }

  const cwd = resolve(args.cwd || '.');
  const quiet = args.quiet || args.json;
  const runOptions = buildRunOptions(args, cwd, quiet);

  // A dedicated read-only client for the judge; the build's own client lives
  // inside run(). Same provider/model as the build in P0 -- cross-model judging
  // is a future enhancement (specs/goal.yaml).
  let client;
  let judgeModelId;
  let judgeContextWindow;
  try {
    client = createProvider({
      provider: args.provider,
      baseUrl: args.baseUrl,
      model: args.model,
      timeout: resolveRequestTimeoutMs(args.requestTimeoutMs),
      maxOutputTokens: args.maxOutputTokens,
      maxRetries: args.modelRetries,
      reasoning: args.reasoning,
      noZdr: args.openrouterNoZdr,
      allowDataCollection: args.openrouterAllowDataCollection,
      providerOrder: args.openrouterProviderOnly,
      cache: args.cache,
    });
    judgeModelId = await client.resolveModel();
    // The judge is a read-only tool loop over the same model as the build
    // (see above) -- give it the same auto-probed context window the build
    // gets in run(), rather than defaulting to 0 (compaction disabled)
    // whenever --context-window isn't set explicitly. A silent reporter here:
    // the build's own run() call already prints the "context window ..."
    // notice for the same model moments later.
    judgeContextWindow = await resolveContextWindow({
      option: args.contextWindow,
      client,
      modelId: judgeModelId,
    });
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const judgeReporter = quiet ? createNullReporter() : createTerminalReporter();
  const loopReporter = quiet ? createNullReporter() : createTerminalReporter();

  const controller = new AbortController();
  runOptions.signal = controller.signal;
  const disposeSignals = installCancellationHandlers(controller);
  try {
    const goalResult = await runGoal({
      goal,
      maxAttempts: args.maxAttempts,
      retryBackoffMs: args.retryBackoffMs,
      reporter: loopReporter,
      runTask: (prompt, continuation) =>
        run(prompt, {
          ...runOptions,
          priorMessages: continuation?.priorMessages,
          priorFilesChanged: continuation?.priorFilesChanged,
        }),
      evaluate: withReviewGate(
        (result) =>
          evaluateGoal({
            client,
            modelId: judgeModelId,
            cwd,
            goal,
            filesChanged: result.filesChanged || [],
            maxRunMs: args.maxRunMs,
            // The judge is bounded by the same per-attempt ceiling as the
            // build it is judging, and counts the build's spend against it --
            // otherwise a run stopped for cost is immediately followed by a
            // judge with a full fresh allowance.
            maxCostUsd: args.maxCostUsd,
            spentUsd: result.usage?.cost || 0,
            contextWindow: judgeContextWindow,
            heartbeatMs: args.heartbeatMs,
            envPassthrough: args.env,
            signal: controller.signal,
            reporter: judgeReporter,
          }),
        failOnReviewEnabled(args.failOnReview),
      ),
      signal: controller.signal,
    });
    if (args.json) {
      process.stdout.write(
        `${JSON.stringify(summarizeGoalResult(goalResult))}\n`,
      );
    }
    process.exitCode = goalExitCode(goalResult, args);
  } catch (err) {
    if (args.json) {
      process.stdout.write(
        `${JSON.stringify({ met: false, reason: 'error', error: err.message })}\n`,
      );
    } else {
      process.stderr.write(`Error: ${err.message}\n`);
    }
    if (!noFailEnabled(args)) {
      process.exitCode = 1;
    }
  } finally {
    disposeSignals();
  }
}

/**
 * Process exit code for a loop run. A clean pause -- the backlog finished or
 * a configured budget was hit -- exits 0; a park (the operator needs to look
 * at something) or a failed git commit exits 1, since both need attention
 * before a rerun would make progress.
 * @param {import('./loop.mjs').LoopResult} result
 * @param {CliArgs} args
 * @returns {number}
 */
export function loopExitCode(result, args) {
  if (noFailEnabled(args)) {
    return 0;
  }
  if (result.reason === 'backlog-empty' || result.reason === 'budget') {
    return 0;
  }
  return 1;
}

/**
 * `kodr loop` — the ratchet examples/loop.sh and examples/phased-loop.sh
 * already implement, promoted into the harness (specs/loop.yaml). Reads the
 * checklist (--tasks, default TASKS.md), drives each item through run() (a
 * plain line) or runGoal() (a `GOAL: ` line), commits on green, retries in
 * place on red, and reverts-and-parks on giving up -- one task at a time,
 * unattended, until the backlog is empty, a park stops it (the default), or
 * a configured budget is hit.
 * @param {CliArgs} args
 */
export async function runLoopCommand(args) {
  const providerName = resolveProviderName(args.provider);
  if (!['lmstudio', 'openrouter', 'ollama'].includes(providerName)) {
    process.stderr.write(
      `Unknown provider "${providerName}" -- must be one of: lmstudio, openrouter, ollama.\n`,
    );
    process.exitCode = 1;
    return;
  }

  const cwd = resolve(args.cwd || '.');
  const tasksFile = resolve(cwd, loopTasksFile(args.tasksFile));
  const quiet = args.quiet || args.json;
  const reporter = quiet ? createNullReporter() : createTerminalReporter();

  const precheck = await validateLoopStart({
    isRepo: () => isGitRepo(cwd),
    tasksFileExists: async () => existsSync(tasksFile),
    hasCommits: () => hasCommits(cwd),
    tasksFileTracked: () => isTracked(cwd, tasksFile),
  });
  if (!precheck.ok) {
    process.stderr.write(`kodr loop: ${precheck.message}\n`);
    process.exitCode = 1;
    return;
  }

  // .kodr/ is where run() and this loop's own record land, written *during*
  // each attempt -- unignored, a green task would sweep a run transcript
  // into its commit as history noise, and a parked task's would be deleted
  // outright by the park's `git clean -fd` (specs/loop-scripts.yaml, bug 6).
  const excludeResult = await registerExcludes(cwd, ['.kodr/']);
  if (!excludeResult.ok) {
    reporter.notice(
      `kodr loop: failed to exclude .kodr/ from git (${excludeResult.error}) -- ` +
        'a green commit may sweep in run transcripts, and a park may delete them',
    );
  }

  const runOptions = buildRunOptions(args, cwd, quiet);
  // Every build this loop drives is told the checklist is the harness's, by
  // the harness -- not by a line someone remembered to add to the workspace's
  // own AGENTS.md (BACKLOG #12). Relative, because that is how the model
  // addresses workspace paths, and named rather than hardcoded because
  // --tasks may have renamed it.
  runOptions.checklistFile = relative(cwd, tasksFile);

  // A dedicated read-only judge client for GOAL: items, same as `kodr goal`
  // (specs/goal.yaml) -- one client amortized across every GOAL: item in the
  // checklist rather than rebuilt per item.
  let client;
  let judgeModelId;
  let judgeContextWindow;
  try {
    client = createProvider({
      provider: args.provider,
      baseUrl: args.baseUrl,
      model: args.model,
      timeout: resolveRequestTimeoutMs(args.requestTimeoutMs),
      maxOutputTokens: args.maxOutputTokens,
      maxRetries: args.modelRetries,
      reasoning: args.reasoning,
      noZdr: args.openrouterNoZdr,
      allowDataCollection: args.openrouterAllowDataCollection,
      providerOrder: args.openrouterProviderOnly,
      cache: args.cache,
    });
    judgeModelId = await client.resolveModel();
    judgeContextWindow = await resolveContextWindow({
      option: args.contextWindow,
      client,
      modelId: judgeModelId,
    });
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const recordPath = join(loopsDir(cwd), loopRecordFilename(new Date()));

  // Declared before the builders below, which close over it: they only run
  // later (inside runLoop), so a later declaration would still work, but
  // reading it as a temporal-dead-zone hazard is a needless invitation to
  // break it.
  const controller = new AbortController();
  runOptions.signal = controller.signal;

  const buildTask = (prompt, continuation) =>
    run(prompt, {
      ...runOptions,
      priorMessages: continuation?.priorMessages,
      priorFilesChanged: continuation?.priorFilesChanged,
    });

  const buildGoal = (goalText) =>
    runGoal({
      goal: goalText,
      maxAttempts: loopGoalMaxAttempts(args.goalMaxAttempts),
      retryBackoffMs: args.retryBackoffMs,
      reporter,
      runTask: buildTask,
      evaluate: withReviewGate(
        (result) =>
          evaluateGoal({
            client,
            modelId: judgeModelId,
            cwd,
            goal: goalText,
            filesChanged: result.filesChanged || [],
            maxRunMs: args.maxRunMs,
            // The judge is bounded by the same per-attempt ceiling as the
            // build it is judging, and counts the build's spend against it --
            // otherwise a run stopped for cost is immediately followed by a
            // judge with a full fresh allowance.
            maxCostUsd: args.maxCostUsd,
            spentUsd: result.usage?.cost || 0,
            contextWindow: judgeContextWindow,
            heartbeatMs: args.heartbeatMs,
            envPassthrough: args.env,
            signal: controller.signal,
            reporter,
          }),
        failOnReviewEnabled(args.failOnReview),
      ),
      signal: controller.signal,
    });

  const disposeSignals = installCancellationHandlers(controller);
  try {
    const result = await runLoop({
      // Both collaborators are built by loop-adapters.mjs rather than inline:
      // BACKLOG #8 was a bug in exactly this wiring, and inline here it was
      // reachable only by running the real CLI against a real model
      // (specs/loop-adapters.yaml).
      signal: controller.signal,
      checklist: checklistAdapter(tasksFile),
      buildTask,
      buildGoal,
      git: gitAdapter(cwd),
      resetPaths: args.resetPaths,
      maxAttempts: args.maxAttempts,
      retryBackoffMs: args.retryBackoffMs,
      stopOnPark: args.stopOnPark,
      failOnReview: args.failOnReview,
      maxLoopMs: args.maxLoopMs,
      maxLoopCost: args.maxLoopCost,
      maxTasks: args.maxTasks,
      reporter,
      recordPath,
      onRecord: (record) => writeLoopRecord(recordPath, record),
    });
    if (args.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stderr.write(
        `kodr loop: ${result.reason} (green ${result.green}, parked ${result.parked})\n`,
      );
    }
    process.exitCode = loopExitCode(result, args);
  } catch (err) {
    if (args.json) {
      process.stdout.write(
        `${JSON.stringify({ reason: 'error', error: err.message })}\n`,
      );
    } else {
      process.stderr.write(`Error: ${err.message}\n`);
    }
    if (!noFailEnabled(args)) {
      process.exitCode = 1;
    }
  } finally {
    disposeSignals();
  }
}

/**
 * Build the ACP run options independently of its stdio server.
 * @param {CliArgs} args
 * @returns {import('./harness.mjs').RunOptions & { continueSeed?: { priorMessages: Array, priorFilesChanged: string[] } }}
 */
export function buildAcpOptions(args) {
  const options = {
    cwd: resolve(args.cwd || '.'),
    provider: args.provider,
    baseUrl: args.baseUrl,
    model: args.model,
    reasoning: args.reasoning,
    vision: visionEnabled(args),
    noZdr: args.openrouterNoZdr,
    allowDataCollection: args.openrouterAllowDataCollection,
    providerOrder: args.openrouterProviderOnly,
    cache: args.cache,
    testCommand: args.test,
    maxHealTurns: args.healTurns,
    maxRunMs: args.maxRunMs,
    maxCostUsd: args.maxCostUsd,
    maxToolTurns: args.maxToolTurns,
    maxRepeatToolErrors: args.maxRepeatToolErrors,
    maxRepeatToolCycles: args.maxRepeatToolCycles,
    maxRepeatToolCycleLength: args.maxRepeatToolCycleLength,
    requestTimeoutMs: args.requestTimeoutMs,
    maxOutputTokens: args.maxOutputTokens,
    commandTimeoutMs: args.commandTimeoutMs,
    heartbeatMs: args.heartbeatMs,
    incidentHeartbeatMs: args.incidentHeartbeatMs,
    maxRetries: args.modelRetries,
    envPassthrough: args.env,
    runsDir: args.runsDir,
    noSave: args.noSave,
    debug: args.debug,
  };
  if (args.contextWindow !== null) {
    options.contextWindow = args.contextWindow;
  }

  return options;
}

/**
 * `kodr acp` — launch the Agent Client Protocol front-end over stdio
 * (specs/acp.yaml). It owns stdin/stdout as a JSON-RPC channel, so it is
 * mutually exclusive with the output modes that scrape or silence them, and
 * needs no TTY (a client drives it as a subprocess). cwd comes per-session
 * from the client's session/new, so it isn't set on the base options here.
 * @param {CliArgs} args
 */
export async function runAcpCommand(args) {
  if (args.json || args.quiet || args.events || args.tui) {
    process.stderr.write(
      'kodr acp cannot be combined with --json, --quiet, --events, or --tui.\n',
    );
    process.exitCode = 1;
    return;
  }

  const providerName = resolveProviderName(args.provider);
  if (!['lmstudio', 'openrouter', 'ollama'].includes(providerName)) {
    process.stderr.write(
      `Unknown provider "${providerName}" -- must be one of: lmstudio, openrouter, ollama.\n`,
    );
    process.exitCode = 1;
    return;
  }

  const options = buildAcpOptions(args);

  // `--continue <ref>` seeds the first ACP session with a prior run's
  // conversation (specs/acp.yaml), so the model resumes it across an editor
  // relaunch — the same continuation the CLI's own --continue uses. One-shot:
  // later sessions started in this process begin fresh. An unresolvable ref is
  // an error rather than a silent fresh start.
  if (args.continue) {
    const prior = await loadPriorRun(
      options.cwd,
      args.continue,
      resolveRunsDir(options.cwd, args.runsDir),
    );
    if (!prior) {
      process.stderr.write('No prior run found to continue from.\n');
      process.exitCode = 1;
      return;
    }
    options.continueSeed = {
      priorMessages: prior.messages,
      priorFilesChanged: prior.filesChanged || [],
    };
  }

  const { runAcp } = await import('./acp.mjs');
  await runAcp(options);
}

async function printVersion() {
  try {
    const pkg = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    );
    process.stdout.write(`kodr ${pkg.version}\n`);
  } catch {
    process.stdout.write('kodr (unknown version)\n');
  }
}

export async function loadPriorRun(cwd, ref, runsDir) {
  const { join } = await import('node:path');
  const { readdir } = await import('node:fs/promises');

  if (ref === 'last') {
    const runDir = runsDir || join(cwd, '.kodr', 'runs');
    try {
      const files = (await readdir(runDir)).filter(isRunRecordFilename).sort();
      if (files.length === 0) {
        return null;
      }
      const last = files[files.length - 1];
      const data = JSON.parse(await readFile(join(runDir, last), 'utf8'));
      return withoutSystemMessages(data);
    } catch {
      return null;
    }
  }

  // Treat ref as a file path
  try {
    const data = JSON.parse(await readFile(resolve(cwd, ref), 'utf8'));
    return withoutSystemMessages(data);
  } catch {
    return null;
  }
}

function withoutSystemMessages(data) {
  if (!Array.isArray(data.messages)) {
    return null;
  }
  const messages = data.messages.filter((message) => message.role !== 'system');
  return {
    ...data,
    messages: sanitizePriorMessages(messages),
  };
}

/**
 * Generated run records have always been timestamp-first; newer ones add a
 * short UUID suffix. Positive matching keeps incidents, heartbeats, and other
 * JSON sidecars out of `--continue last` without relying on sort quirks.
 * @param {string} name
 * @returns {boolean}
 */
export function isRunRecordFilename(name) {
  return RUN_RECORD_FILENAME.test(name);
}

/**
 * Remove an interrupted native tool-call suffix from a saved conversation.
 * A provider expects every assistant tool call to have a matching tool result;
 * an older run could violate that shape when a tool implementation threw.
 * @param {Array<any>} messages
 * @returns {Array<any>}
 */
export function sanitizePriorMessages(messages) {
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) {
      continue;
    }
    if (message.tool_calls.length === 0) {
      continue;
    }

    const callIds = message.tool_calls.map((call) => call?.id);
    const expected = new Set(callIds);
    if (
      callIds.some((id) => typeof id !== 'string' || id.length === 0) ||
      expected.size !== callIds.length
    ) {
      return messages.slice(0, index);
    }
    const found = new Set();
    let invalidResult = false;
    let resultIndex = index + 1;
    while (messages[resultIndex]?.role === 'tool') {
      const toolCallId = messages[resultIndex].tool_call_id;
      if (!expected.has(toolCallId) || found.has(toolCallId)) {
        invalidResult = true;
      } else {
        found.add(toolCallId);
      }
      resultIndex++;
    }
    if (invalidResult || found.size !== expected.size) {
      return messages.slice(0, index);
    }
    index = resultIndex - 1;
  }
  return messages;
}
