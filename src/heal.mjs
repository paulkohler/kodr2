/**
 * Healing loop — bounded repair when verification fails.
 * Feeds failure output back to the model, lets it use tools to fix,
 * re-verifies. Stops on: pass, turn limit, or no-progress.
 */

import { createNullReporter } from './reporter.mjs';
import { isCostBudgetExceeded, maxCostUsd, runToolLoop } from './tool-loop.mjs';

const DEFAULT_MAX_TURNS = 3;

/**
 * Run the healing loop.
 * @param {object} params
 * @param {import('./provider.mjs').Provider} params.client - Model client
 * @param {string} params.modelId - Model to use
 * @param {Array} params.messages - Conversation so far
 * @param {import('./tools/index.mjs').ToolRegistry} params.tools - Tool registry
 * @param {function} params.verifyFn - Verification function () => result
 * @param {{ passed: boolean, output: string }} params.failure - Initial failure
 * @param {number} [params.maxTurns] - Max repair turns
 * @param {import('./reporter.mjs').Reporter} [params.reporter] - Output channel (see specs/reporter.yaml);
 *   defaults to a null (silent) reporter
 * @param {Date} [params.startedAt] - Run start, for the budget check
 * @param {number} [params.maxRunMs] - Stop between turns after this many ms (0 disables)
 * @param {number} [params.maxToolTurns] - Tool-turn ceiling per heal turn (default MAX_TOOL_TURNS)
 * @param {number} [params.maxRepeatToolErrors] - Consecutive identical tool failures before
 *   the heal turn's loop gives up (forwarded to runToolLoop)
 * @param {number} [params.maxRepeatToolCycles] - Repeated successful cycles
 *   before stopping (forwarded to runToolLoop)
 * @param {number} [params.maxRepeatToolCycleLength] - Largest cycle length
 *   to detect (forwarded to runToolLoop)
 * @param {number} [params.contextWindow] - Max context window in tokens (0 disables compaction)
 * @param {number} [params.compactThreshold] - Fraction of the window that triggers compaction
 * @param {{ PreToolUse: Array, PostToolUse: Array }} [params.toolHooks] - Tool hooks for the loop
 * @param {string} [params.cwd] - Workspace root (for tool hooks)
 * @param {Record<string, string>} [params.commandEnv] - Curated env (for tool hooks)
 * @param {number} [params.heartbeatMs] - Interval for "still waiting on a model response" notices (0 disables)
 * @param {function} [params.onHeartbeat] - Called with elapsed ms on each heartbeat tick
 * @param {function} [params.onDebug] - Forwarded to the tool loop (see specs/debug-log.yaml)
 * @param {boolean} [params.approveCommands] - Require confirm() approval before each run_command call
 * @param {function} [params.confirm] - (call) => Promise<{ approved }>; used when approveCommands is on
 * @param {AbortSignal} [params.signal] - Cancellation signal (see specs/cancel.yaml); forwarded to
 *   the tool loop, and a cancelled loop stops the repair early
 * @param {number} [params.maxCostUsd] - Run spend ceiling in USD (0 disables); a
 *   heal turn that crosses it stops the repair
 * @param {number} [params.spentUsd] - What the run cost before repair started
 * @returns {Promise<{ healed: boolean, turns: number, verification: { passed: boolean, output: string }, compactions: number, usage: { prompt: number, completion: number, cost: number }, retries: number }>}
 */
export async function heal(params) {
  const {
    client,
    modelId,
    messages,
    tools,
    verifyFn,
    failure,
    maxTurns = DEFAULT_MAX_TURNS,
    reporter = createNullReporter(),
    startedAt,
    maxRunMs = 0,
    maxToolTurns,
    maxRepeatToolErrors,
    maxRepeatToolCycles,
    maxRepeatToolCycleLength,
    contextWindow = 0,
    compactThreshold,
    toolHooks,
    cwd,
    commandEnv,
    heartbeatMs,
    onHeartbeat,
    onDebug,
    approveCommands,
    confirm,
    signal,
    spentUsd = 0,
  } = params;
  const costCeilingUsd = maxCostUsd(params.maxCostUsd);

  let lastOutput = failure.output;
  let lastResult = null;
  let compactions = 0;
  let totalRetries = 0;
  const totalUsage = { prompt: 0, completion: 0, cost: 0 };

  for (let turn = 1; turn <= maxTurns; turn++) {
    reporter.healTurn({ turn, max: maxTurns });

    // Add failure context
    messages.push({
      role: 'user',
      content: `Verification failed. Fix the issues and try again.

Use the provided tool channel for every tool call. Do not write tool calls as text, Markdown, XML, JSON blocks, or any other text form.

<failure>
${lastOutput}
</failure>`,
    });

    // Let the model use tools to fix, on the same loop the main run uses.
    // The loop's finalText/completed are irrelevant here — we judge progress
    // by re-verifying — but its usage and stop reason are not.
    const loop = await runToolLoop({
      client,
      modelId,
      messages,
      tools,
      reporter,
      startedAt,
      maxRunMs,
      maxToolTurns,
      maxRepeatToolErrors,
      maxRepeatToolCycles,
      maxRepeatToolCycleLength,
      contextWindow,
      compactThreshold,
      toolHooks,
      cwd,
      commandEnv,
      heartbeatMs,
      onHeartbeat,
      onDebug,
      approveCommands,
      confirm,
      signal,
      maxCostUsd: costCeilingUsd,
      // What the build cost, plus what repair has cost so far: the ceiling
      // bounds the run, so heal's own turns have to count against it too.
      spentUsd: spentUsd + totalUsage.cost,
    });
    totalUsage.prompt += loop.usage.prompt;
    totalUsage.completion += loop.usage.completion;
    totalUsage.cost += loop.usage.cost || 0;
    compactions += loop.compactions || 0;
    totalRetries += loop.retries || 0;

    // Cancelled mid-repair: stop now rather than spend the (possibly long)
    // verify command on a run the user already asked to abort. Report the last
    // verification seen, or the initial failure if this was the first turn.
    if (loop.stoppedReason === 'cancelled' || signal?.aborted) {
      return {
        healed: false,
        turns: turn,
        verification: lastResult ?? failure,
        compactions,
        usage: totalUsage,
        retries: totalRetries,
      };
    }

    // Re-verify
    const result = await verifyFn();
    lastResult = result;
    if (result.passed) {
      return {
        healed: true,
        turns: turn,
        verification: result,
        compactions,
        usage: totalUsage,
        retries: totalRetries,
      };
    }

    // Stop early if the run budget -- wall-clock or spend -- went mid-repair.
    // The spend is re-checked here rather than left to the loop's own stop
    // reason: a turn that answers in one request never re-checks anything, so
    // the turn that crosses the ceiling usually comes back "complete".
    if (
      loop.stoppedReason === 'budget-exceeded' ||
      loop.stoppedReason === 'cost-exceeded' ||
      isCostBudgetExceeded(spentUsd + totalUsage.cost, costCeilingUsd)
    ) {
      return {
        healed: false,
        turns: turn,
        verification: result,
        compactions,
        usage: totalUsage,
        retries: totalRetries,
      };
    }

    // No-progress check: same output means the fix didn't help
    if (hasNoProgress(lastOutput, result.output)) {
      return {
        healed: false,
        turns: turn,
        verification: result,
        compactions,
        usage: totalUsage,
        retries: totalRetries,
      };
    }

    lastOutput = result.output;
  }

  // Exhausted turns: report the last verification the loop already observed,
  // rather than running verifyFn() a second, unbudgeted time. Re-verifying here
  // both doubles the cost of the final check (a full test suite) and, on a
  // flaky or timing-sensitive suite, could report a pass the state produced by
  // the last heal turn never actually achieved -- corrupting the healed/verified
  // signal that `kodr stats` aggregates. lastResult is only null when maxTurns
  // is 0 (no repair turn ran), where a single verify is the intended behavior.
  const finalResult = lastResult ?? (await verifyFn());
  return {
    healed: finalResult.passed,
    turns: maxTurns,
    verification: finalResult,
    compactions,
    usage: totalUsage,
    retries: totalRetries,
  };
}

export function hasNoProgress(previousOutput, currentOutput) {
  return normalizeOutput(currentOutput) === normalizeOutput(previousOutput);
}

/**
 * Normalize verification output so that runs which differ only in timing
 * (durations, timestamps) compare equal. Line numbers, counts, and test
 * names are preserved so genuinely different failures still register progress.
 */
function normalizeOutput(output) {
  return (output || '')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?/g, '<ts>')
    .replace(/duration_ms:\s*[\d.]+/g, 'duration_ms: <dur>')
    .replace(/\d+(\.\d+)?\s?ms\b/g, '<dur>')
    .replace(/\d+(\.\d+)?\s?s\b/g, '<dur>')
    .replace(/[ \t]+$/gm, '')
    .trim();
}
