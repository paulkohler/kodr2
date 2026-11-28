/**
 * The tool loop — the single agent turn loop shared by the main run and the
 * heal pass, so the two cannot diverge.
 *
 * Each turn: ask the model, stream its text, execute any tool calls (native
 * API calls first, then the text-form recovery fallback), and stop when the
 * model finishes an untruncated answer with no tool call, the run budget is spent, or the turn
 * ceiling is hit. Native API tool calls are the primary path; text-form
 * recovery is a narrow compatibility fallback for models that emit
 * `tool_name[ARGS]{...}` as assistant text after receiving tool results.
 */

import { createHash } from 'node:crypto';
import {
  COMPACTION_THRESHOLD,
  compactMessages,
  estimateTokens,
  needsCompaction,
} from './compact.mjs';
import { runPostToolHooks, runPreToolHooks } from './hooks.mjs';
import { isAbortError, isTimeoutError } from './model.mjs';
import { createNullReporter } from './reporter.mjs';
import {
  isUnparseableArgs,
  recoverToolCalls,
  recoverToolName,
} from './tool-recovery.mjs';

export const MAX_TOOL_TURNS = 50;
export const DEFAULT_MAX_REPEAT_TOOL_CYCLES = 2;
export const DEFAULT_MAX_REPEAT_TOOL_CYCLE_LENGTH = 4;

/**
 * State for the repeated-failing-call breaker (createRepeatTracker).
 * @typedef {{ limit: number, key: string|null, count: number, stuck: boolean }} RepeatTracker
 */

/**
 * @typedef {{ limit: number, maxLength: number, turns: string[] }} RepeatCycleTracker
 */

// How many times the same (tool, error) may repeat in a row before the loop
// gives up. The system prompt tells the model "never repeat a failing call
// unchanged", but a small model can ignore it and burn the whole budget
// re-sending an identical broken call (a real run repeated a write_file with
// no path six times over nine minutes). This enforces the contract.
export const DEFAULT_MAX_REPEAT_TOOL_ERRORS = 3;

/**
 * Consecutive-identical-failure ceiling. Resolved from an explicit option, then
 * KODR_MAX_REPEAT_TOOL_ERRORS, then the default; 0 disables the breaker.
 * @param {number} [option]
 * @returns {number}
 */
export function maxRepeatToolErrors(option) {
  if (Number.isInteger(option) && option >= 0) {
    return option;
  }
  const fromEnv = Number.parseInt(process.env.KODR_MAX_REPEAT_TOOL_ERRORS, 10);
  if (Number.isInteger(fromEnv) && fromEnv >= 0) {
    return fromEnv;
  }
  return DEFAULT_MAX_REPEAT_TOOL_ERRORS;
}

/**
 * Repeated successful cycles after their first occurrence before stopping.
 * @param {number} [option]
 * @returns {number}
 */
export function maxRepeatToolCycles(option) {
  if (Number.isInteger(option) && option >= 0) {
    return option;
  }
  const fromEnv = Number.parseInt(process.env.KODR_MAX_REPEAT_TOOL_CYCLES, 10);
  if (Number.isInteger(fromEnv) && fromEnv >= 0) {
    return fromEnv;
  }
  return DEFAULT_MAX_REPEAT_TOOL_CYCLES;
}

/**
 * Largest successful tool-turn sequence considered as a repeated cycle.
 * @param {number} [option]
 * @returns {number}
 */
export function maxRepeatToolCycleLength(option) {
  if (Number.isInteger(option) && option > 0) {
    return option;
  }
  const fromEnv = Number.parseInt(
    process.env.KODR_MAX_REPEAT_TOOL_CYCLE_LENGTH,
    10,
  );
  if (Number.isInteger(fromEnv) && fromEnv > 0) {
    return fromEnv;
  }
  return DEFAULT_MAX_REPEAT_TOOL_CYCLE_LENGTH;
}

/**
 * Spend ceiling for a run, in USD. Resolved from an explicit option, then
 * KODR_MAX_COST_USD, then 0 -- disabled, so the default run is byte-identical
 * to one with no ceiling at all.
 *
 * A float, not an integer: the interesting ceilings are cents. Mirrors
 * loopMaxLoopCost in loop.mjs, which is the same idea one level up (a ceiling
 * across a whole checklist rather than within one run).
 *
 * Only as good as what the provider reports: LM Studio and Ollama report no
 * cost at all, so a ceiling is inert there. It is for hosted providers, and
 * for a single runaway run -- an account-level cap is the real backstop.
 * @param {number} [option]
 * @returns {number}
 */
export function maxCostUsd(option) {
  if (typeof option === 'number' && option >= 0) {
    return option;
  }
  const fromEnv = Number.parseFloat(process.env.KODR_MAX_COST_USD);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) {
    return fromEnv;
  }
  return 0;
}

/**
 * Whether a run has spent its cost budget. A ceiling of 0 (or any falsy
 * value) disables the budget.
 * @param {number} spentUsd - Cost accumulated so far, across every phase
 * @param {number} ceilingUsd
 * @returns {boolean}
 */
export function isCostBudgetExceeded(spentUsd, ceilingUsd) {
  if (!ceilingUsd) {
    return false;
  }
  return spentUsd >= ceilingUsd;
}

/**
 * A chat message, as sent to/received from the model. `tool_calls` is
 * present on an assistant message that invoked tools; `content` carries
 * plain text (or, for a vision result, an array of OpenAI content parts).
 * @typedef {object} Message
 * @property {string} role
 * @property {string|Array} [content]
 * @property {Array<{ id: string, function: { name: string, arguments: string } }>} [tool_calls]
 * @property {string} [tool_call_id]
 */

/**
 * Run the model/tool loop until it completes, exhausts its turn budget, or
 * hits the turn ceiling.
 * @param {object} params
 * @param {import('./provider.mjs').Provider} params.client - Model client
 * @param {string} params.modelId - Model to use
 * @param {Array} params.messages - Conversation so far (mutated in place)
 * @param {import('./tools/index.mjs').ToolRegistry} params.tools - Tool registry
 * @param {import('./reporter.mjs').Reporter} [params.reporter] - Output channel (see specs/reporter.yaml);
 *   defaults to a null (silent) reporter
 * @param {Date} [params.startedAt] - Run start, for the budget check
 * @param {number} [params.maxRunMs] - Stop between turns after this many ms (0 disables)
 * @param {number} [params.maxToolTurns] - Response-turn ceiling, including
 *   truncated continuations (default MAX_TOOL_TURNS). Grounding counts tool turns only.
 * @param {number} [params.maxRepeatToolErrors] - Consecutive identical (tool,
 *   error) failures before the loop gives up with stoppedReason "stuck"
 *   (default DEFAULT_MAX_REPEAT_TOOL_ERRORS; 0 disables, also
 *   KODR_MAX_REPEAT_TOOL_ERRORS)
 * @param {number} [params.maxRepeatToolCycles] - Repeated successful tool
 *   cycles before stopping (default 2 additional repeats; 0 disables)
 * @param {number} [params.maxRepeatToolCycleLength] - Largest cycle length to
 *   detect (default 4 tool turns)
 * @param {number} [params.contextWindow] - Max context window in tokens (0 disables compaction)
 * @param {number} [params.compactThreshold] - Fraction of the window that triggers compaction
 * @param {{ PreToolUse: Array, PostToolUse: Array }} [params.toolHooks] - Tool hooks
 * @param {string} [params.cwd] - Workspace root (for tool hooks)
 * @param {Record<string, string>} [params.commandEnv] - Curated env (for tool hooks)
 * @param {number} [params.heartbeatMs] - Interval for "still waiting on a
 *   model response" notices while a chat request is in flight (0 disables) --
 *   a large prompt can spend minutes in prefill before the first token
 *   streams, which is otherwise silent
 * @param {function} [params.onHeartbeat] - Called with elapsed ms on each heartbeat tick
 * @param {function} [params.onDebug] - Called once per HTTP attempt with the raw
 *   request/response (see specs/debug-log.yaml); forwarded to every chat call
 * @param {boolean} [params.approveCommands] - Require confirm() approval before
 *   each run_command tool call (see specs/tui.yaml). Off by default.
 * @param {function} [params.confirm] - (call) => Promise<{ approved }>; the
 *   approval channel used when approveCommands is on
 * @param {AbortSignal} [params.signal] - Cancellation signal (see specs/cancel.yaml).
 *   Checked between turns and passed to each chat request: an abort mid-request
 *   destroys the socket and the loop stops with stoppedReason "cancelled".
 * @param {number} [params.maxCostUsd] - Spend ceiling in USD for the whole run,
 *   checked between turns (0 disables, also KODR_MAX_COST_USD)
 * @param {number} [params.spentUsd] - Cost already spent by earlier phases of
 *   this run, so the ceiling bounds the run rather than each loop separately.
 *   A heal or review pass starting near the ceiling stops immediately instead
 *   of getting a fresh allowance.
 * @returns {Promise<{ finalText: string, completed: boolean, stoppedReason: string, toolTurns: number, compactions: number, usage: { prompt: number, completion: number, cost: number }, retries: number }>}
 *   stoppedReason is "complete", "tool-limit", "budget-exceeded",
 *   "cost-exceeded", "cancelled", or "stuck" (the same tool call failed
 *   identically maxRepeatToolErrors times)
 */
export async function runToolLoop(params) {
  const { client, modelId, messages, tools } = params;
  const { reporter = createNullReporter() } = params;
  const { startedAt, maxRunMs = 0, maxToolTurns = MAX_TOOL_TURNS } = params;
  const { contextWindow = 0, compactThreshold = COMPACTION_THRESHOLD } = params;
  const { heartbeatMs = 0, onHeartbeat, onDebug, signal } = params;
  // Resolved (not destructured) so KODR_MAX_COST_USD still reaches callers
  // that pass nothing. spentBefore is what earlier phases of this run already
  // cost: the ceiling is a run budget, not a per-loop allowance.
  const costCeilingUsd = maxCostUsd(params.maxCostUsd);
  const spentBeforeUsd = params.spentUsd || 0;
  const hookCtx = buildHookCtx(params);
  // Enforces "never repeat a failing call unchanged": tracks consecutive
  // identical (tool, error) failures across turns, escalates the error the
  // model sees, and flags the loop stuck at the ceiling.
  const repeatTracker = createRepeatTracker(
    maxRepeatToolErrors(params.maxRepeatToolErrors),
  );
  const repeatCycleTracker = createRepeatCycleTracker(
    maxRepeatToolCycles(params.maxRepeatToolCycles),
    maxRepeatToolCycleLength(params.maxRepeatToolCycleLength),
  );
  // Approval gate: only active when both opted in and given a channel, so the
  // default (and every non-TUI run) executes commands exactly as before.
  const gate =
    params.approveCommands && params.confirm
      ? { confirm: params.confirm }
      : null;

  const usage = { prompt: 0, completion: 0, cost: 0 };
  let toolTurns = 0;
  // Truncated responses spend the loop budget without buying grounding.
  let responseTurns = 0;
  let compactions = 0;
  let retries = 0;
  let finalText = '';
  let completed = false;
  let stoppedReason = 'tool-limit';

  try {
    await runLoopBody();
  } catch (err) {
    // A request capped to the last of the run budget times out precisely
    // because the budget is spent -- that is a clean budget-exceeded stop, not
    // a crash. Relabel it rather than reporting a hard error for what is just
    // the run running out of wall-clock.
    if (isAbortError(err)) {
      // A deliberate cancellation mid-request (Ctrl-C, ACP session/cancel).
      // The turn's assistant message was never pushed (chat threw before
      // returning), so the conversation stays well-formed and the loop just
      // returns what it accumulated with a clean cancelled stop.
      stoppedReason = 'cancelled';
    } else if (
      isTimeoutError(err) &&
      isRunBudgetExceeded(startedAt, maxRunMs)
    ) {
      stoppedReason = 'budget-exceeded';
    } else {
      // Preserve the accounting done before the failure. runToolLoop returns
      // usage/turns only on the normal path, so an unhandled throw would
      // otherwise reach the harness catch and be recorded as toolTurns: 0,
      // cost: 0 -- silently corrupting the exact metrics the harness exists
      // to produce. Attach what we accumulated (mirroring how err.retries is
      // already carried) so createErrorResult can report the real numbers.
      err.usage = usage;
      err.toolTurns = toolTurns;
      err.compactions = compactions;
      err.retries = retries + (err.retries || 0);
      throw err;
    }
  }

  return {
    finalText,
    completed,
    stoppedReason,
    toolTurns,
    compactions,
    usage,
    retries,
  };

  function costBudgetSpent() {
    return isCostBudgetExceeded(spentBeforeUsd + usage.cost, costCeilingUsd);
  }

  async function compactIfNeeded(lastPromptTokens) {
    const compacted = await maybeCompact({
      client,
      modelId,
      messages,
      lastPromptTokens,
      contextWindow,
      compactThreshold,
      reporter,
      usage,
      timeoutMs: remainingRunBudgetMs(startedAt, maxRunMs),
      heartbeatMs,
      onHeartbeat,
      onDebug,
      signal,
    });
    if (compacted.compacted) {
      compactions++;
    }
    retries += compacted.retries || 0;
  }

  async function runLoopBody() {
    // Seeded messages (a continuation, or priorMessages carried forward
    // across goal-loop attempts, see specs/goal.yaml) can already be over
    // threshold before this loop ever sends its own first request -- check
    // against an estimate up front rather than waiting for a turn's real
    // usage, which would mean the first (possibly oversized) request has
    // already gone out uncompacted.
    await compactIfNeeded(estimateTokens(messages));

    while (responseTurns < maxToolTurns) {
      // Cancelled before starting a new turn: stop cleanly rather than begin
      // another (paid) model request. An abort mid-request is caught by the
      // try/catch above; this covers a cancel that landed between turns (e.g.
      // during a tool call, which finishes before we re-check here).
      if (signal?.aborted) {
        stoppedReason = 'cancelled';
        break;
      }
      if (isRunBudgetExceeded(startedAt, maxRunMs)) {
        stoppedReason = 'budget-exceeded';
        break;
      }
      // Before the request, not only after it: a phase entered with the
      // budget already spent (heal or review following an expensive build)
      // must not get one more turn on the house.
      if (costBudgetSpent()) {
        stoppedReason = 'cost-exceeded';
        break;
      }

      const response = await client.chat({
        model: modelId,
        messages,
        tools: tools.definitions(),
        onToken: (t) => reporter.token(t),
        onToolCall: (name) => reporter.toolActivity(name),
        timeoutMs: remainingRunBudgetMs(startedAt, maxRunMs),
        heartbeatMs,
        onHeartbeat,
        onDebug,
        signal,
      });
      responseTurns += 1;
      const { usage: turnUsage, retries: turnRetries } = response;

      usage.prompt += turnUsage.prompt;
      usage.completion += turnUsage.completion;
      usage.cost += turnUsage.cost || 0;
      retries += turnRetries || 0;
      // Fall back to an estimate when the provider omits prompt-token usage
      // (e.g. Ollama), so compaction can still trigger instead of letting the
      // context grow unbounded until the backend errors.
      const lastPromptTokens = turnUsage.prompt || estimateTokens(messages);
      const turn = await processModelResponse(response, {
        tools,
        messages,
        reporter,
        hookCtx,
        gate,
        repeatTracker,
        repeatCycleTracker,
      });
      if (turn.completed) {
        finalText = turn.finalText;
        completed = true;
        stoppedReason = 'complete';
        reporter.turnEnd({ completed: true, finalText });
        break;
      }
      if (turn.usedTools) {
        toolTurns++;
      }
      // The model kept re-sending a call that fails the same way. It was warned
      // (the error escalated as the count rose); stop rather than burn the rest
      // of the budget on an identical broken call.
      if (repeatTracker.stuck) {
        stoppedReason = 'stuck';
        break;
      }
      if (
        recordSuccessfulToolCycle(turn.toolEvents || [], repeatCycleTracker)
      ) {
        reporter.notice(
          `stopped after a successful tool-call cycle repeated ${repeatCycleTracker.limit} times`,
        );
        stoppedReason = 'stuck';
        break;
      }
      if (isRunBudgetExceeded(startedAt, maxRunMs)) {
        stoppedReason = 'budget-exceeded';
        break;
      }
      if (costBudgetSpent()) {
        stoppedReason = 'cost-exceeded';
        break;
      }

      // The reported prompt usage measures the request sent *this* turn --
      // before the turn's tool results were appended. Checked alone it lags
      // one turn behind the largest additions: a huge result (a big file
      // read, a long command output) would ride out in the next request
      // uncompacted and fail at the backend instead of compacting here. So
      // check whichever is larger -- the reported usage, or an estimate of
      // what the next request will actually carry.
      await compactIfNeeded(
        Math.max(lastPromptTokens, estimateTokens(messages)),
      );
    }
  }
}

/**
 * Consume one assembled response without making a model request. Kept separate
 * so truncation safety can be exercised against real tools and transcript data.
 * @param {{ message: Message & { reasoning?: string, reasoning_details?: Array }, finishReason?: string|null }} response
 * @param {object} ctx
 * @param {import('./tools/index.mjs').ToolRegistry} ctx.tools
 * @param {Array} ctx.messages
 * @param {import('./reporter.mjs').Reporter} ctx.reporter
 * @param {object} [ctx.hookCtx]
 * @param {object} [ctx.gate]
 * @param {RepeatTracker} [ctx.repeatTracker]
 * @returns {Promise<{ completed: boolean, finalText: string, usedTools: boolean, toolEvents?: Array }>}
 */
export async function processModelResponse(response, ctx) {
  const { message } = response;
  const {
    tools,
    messages,
    reporter,
    hookCtx,
    gate,
    repeatTracker,
  } = ctx;
  const toolEvents = [];
  if (response.finishReason === 'length') {
    appendTruncatedResponse(message, messages);
    reporter.notice(
      'model response reached its token limit -- continuing with shorter output',
    );
    return { completed: false, finalText: '', usedTools: false };
  }
  messages.push(message);
  const native = await executeNativeToolCalls(
    message,
    tools,
    messages,
    reporter,
    hookCtx,
    gate,
    repeatTracker,
    toolEvents,
  );
  let recovered = false;
  if (native === 0) {
    recovered = await executeRecoveredTextToolCall(
      message,
      tools,
      messages,
      reporter,
      hookCtx,
      gate,
      repeatTracker,
      toolEvents,
    );
  }
  if (native > 0 || recovered) {
    return { completed: false, finalText: '', usedTools: true, toolEvents };
  }
  return {
    completed: true,
    finalText: /** @type {string} */ (message.content) || '',
    usedTools: false,
  };
}

function appendTruncatedResponse(message, messages) {
  const { tool_calls: drafts, ...partial } = message;
  let content = partial.content || '';
  if (drafts?.length > 0) {
    content += `\n\nUnexecuted tool-call drafts (incomplete response):\n${JSON.stringify(drafts)}`;
  }
  partial.content = content || '[Response ended at the token limit.]';
  messages.push(partial);
  messages.push({
    role: 'user',
    content:
      'Your response reached the token limit before completion. No tool calls from that response were executed. Continue the task with shorter output and smaller complete tool calls; resend any intended calls in full. Preserve earlier successful work. When finished, provide a complete final answer.',
  });
}

/**
 * Compact the conversation in place when the live context has crossed the
 * threshold. Best effort: a failed summary leaves the conversation untouched
 * and the loop continues.
 * @param {object} params
 * @param {import('./provider.mjs').Provider} params.client
 * @param {string} params.modelId
 * @param {Array} params.messages
 * @param {number} params.lastPromptTokens
 * @param {{ prompt: number, completion: number, cost: number }} params.usage
 * @param {import('./reporter.mjs').Reporter} params.reporter
 * @param {number} params.contextWindow
 * @param {number} params.compactThreshold
 * @param {number} [params.timeoutMs]
 * @param {number} [params.heartbeatMs]
 * @param {function} [params.onHeartbeat]
 * @param {function} [params.onDebug]
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<{ compacted: boolean, retries: number }>} Whether the
 *   conversation was compacted, and retries the summary chat call used
 */
async function maybeCompact(params) {
  const { client, modelId, messages, lastPromptTokens, usage, reporter } =
    params;
  const { contextWindow, compactThreshold, timeoutMs } = params;
  const { heartbeatMs, onHeartbeat, onDebug, signal } = params;

  if (!needsCompaction(lastPromptTokens, contextWindow, compactThreshold)) {
    return { compacted: false, retries: 0 };
  }

  const limit = Math.round(contextWindow * compactThreshold);
  reporter.compaction({ promptTokens: lastPromptTokens, limit });

  const result = await compactMessages({
    client,
    modelId,
    messages,
    reporter,
    timeoutMs,
    heartbeatMs,
    onHeartbeat,
    onDebug,
    signal,
  });
  usage.prompt += result.usage.prompt;
  usage.completion += result.usage.completion;
  usage.cost += result.usage.cost || 0;
  const retries = result.retries || 0;

  if (result.error) {
    reporter.notice(`compaction skipped: ${result.error}`);
    return { compacted: false, retries };
  }

  messages.splice(0, messages.length, ...result.messages);
  return { compacted: true, retries };
}

/**
 * Whether the run was cancelled -- either a tool loop already reported it, or
 * the signal fired afterwards.
 *
 * The second case is the one that bites. A cancel landing after the loop
 * returns -- during a long verify command, say -- leaves stoppedReason
 * "complete", so a gate reading only stoppedReason goes on to heal, review,
 * the memory retrospective, or the next goal attempt, starting fresh model
 * calls after the user asked the run to stop.
 *
 * Lives here beside the budget predicates, and is re-exported by harness.mjs,
 * so the phases outside run() (the goal judge) can gate on it without
 * importing the whole harness.
 * @param {AbortSignal} [signal]
 * @param {string} [stoppedReason]
 * @returns {boolean}
 */
export function runCancelled(signal, stoppedReason) {
  if (signal?.aborted) {
    return true;
  }
  return stoppedReason === 'cancelled';
}

/**
 * Whether the run has exceeded its wall-clock budget. A maxRunMs of 0 (or any
 * falsy value) disables the budget, so startedAt is never required then.
 * @param {Date} startedAt
 * @param {number} maxRunMs
 * @returns {boolean}
 */
export function isRunBudgetExceeded(startedAt, maxRunMs) {
  if (!maxRunMs) {
    return false;
  }
  return Date.now() - startedAt.getTime() >= maxRunMs;
}

/**
 * Time left in the run's wall-clock budget, for capping a single request
 * (e.g. an LLM completion) so it can't outlive the run deadline. Returns
 * undefined when no run budget is set.
 * @param {Date} startedAt
 * @param {number} maxRunMs
 * @returns {number | undefined}
 */
export function remainingRunBudgetMs(startedAt, maxRunMs) {
  if (!maxRunMs) {
    return undefined;
  }
  const remaining = maxRunMs - (Date.now() - startedAt.getTime());
  return Math.max(1, remaining);
}

/**
 * Execute native tool calls from a model message.
 * @param {Message} message
 * @param {import('./tools/index.mjs').ToolRegistry} tools
 * @param {Array} messages
 * @param {import('./reporter.mjs').Reporter} reporter
 * @param {object} [hookCtx]
 * @param {object} [gate]
 * @param {RepeatTracker} [repeatTracker]
 * @returns {Promise<number>} Number of executed calls
 */
export async function executeNativeToolCalls(
  message,
  tools,
  messages,
  reporter,
  hookCtx,
  gate,
  repeatTracker,
  toolEvents,
) {
  if (!message.tool_calls || message.tool_calls.length === 0) {
    return 0;
  }

  let executed = 0;
  for (const tc of message.tool_calls) {
    const result = await executeOneNativeCall(
      tc,
      tools,
      reporter,
      hookCtx,
      gate,
      repeatTracker,
    );
    if (toolEvents) {
      toolEvents.push({
        name: recoverToolName(tc.function.name),
        args: parseToolArguments(tc.function.arguments),
        result,
      });
    }
    appendToolResult(
      messages,
      tc.id,
      recoverToolName(tc.function.name),
      result,
    );
    executed++;
  }

  return executed;
}

/**
 * Serialize a tool result for the model-facing conversation.
 *
 * Successful read_file is the file text itself -- JSON.stringify({ content })
 * double-escapes backslashes and quotes, so a later edit_file old_string
 * copied from the read fails exact match. Errors, and every other tool,
 * stay JSON. The execute() return shape is unchanged.
 *
 * A PostToolUse hook can still attach hookFeedback to a successful read
 * (applyPostToolHooks merges it onto the result); that has to survive the
 * plaintext path too, so it's appended after the file text rather than
 * folded into a JSON blob the model would otherwise never see.
 *
 * @param {string} name
 * @param {any} result
 * @returns {string}
 */
export function formatToolResultForModel(name, result) {
  if (name === 'read_file' && typeof result.content === 'string') {
    return formatReadFileResultForModel(result);
  }
  return JSON.stringify(result);
}

/**
 * @param {{ content: string, note?: string, offset?: number, lines?: number, totalLines?: number, hookFeedback?: string }} result
 * @returns {string}
 */
function formatReadFileResultForModel(result) {
  let body = result.content;
  const header = readFileResultHeader(result);
  if (header) {
    body = joinWithBlankLine(header, result.content);
  }
  if (result.hookFeedback) {
    return joinWithBlankLine(body, result.hookFeedback);
  }
  return body;
}

/**
 * Join two blocks with exactly one blank line, even when the left side
 * already ends in a newline (typical file content).
 * @param {string} left
 * @param {string} right
 * @returns {string}
 */
function joinWithBlankLine(left, right) {
  if (left.endsWith('\n')) {
    return `${left}\n${right}`;
  }
  return `${left}\n\n${right}`;
}

/**
 * @param {{ note?: string, offset?: number, lines?: number, totalLines?: number }} result
 * @returns {string|null}
 */
function readFileResultHeader(result) {
  if (result.note) {
    return result.note;
  }
  if (result.offset === undefined || result.lines === undefined) {
    return null;
  }
  const last = result.offset + result.lines - 1;
  return `lines ${result.offset}-${last} of ${result.totalLines}`;
}

/**
 * Append a tool result to the conversation. A normal result becomes one
 * `tool` message. An image result (from view_image) can't ride in a tool
 * message -- the server rejects image content there -- so it becomes a compact
 * tool ack followed by a `user` message carrying the image as an OpenAI image
 * content part, which is how the model actually sees the pixels. See
 * specs/vision.yaml.
 * @param {Array} messages
 * @param {string} toolCallId
 * @param {string} name
 * @param {{ image?: { path: string, mediaType: string, dataBase64: string }, content?: string }} result
 */
function appendToolResult(messages, toolCallId, name, result) {
  if (result.image) {
    const { path, mediaType, dataBase64 } = result.image;
    messages.push({
      role: 'tool',
      tool_call_id: toolCallId,
      content: JSON.stringify({ viewing: path }),
    });
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: `Image ${path}:` },
        {
          type: 'image_url',
          image_url: { url: `data:${mediaType};base64,${dataBase64}` },
        },
      ],
    });
    return;
  }
  messages.push({
    role: 'tool',
    tool_call_id: toolCallId,
    content: formatToolResultForModel(name, result),
  });
}

/**
 * Execute one native tool call. Untrusted output: a model can emit unparseable
 * arguments (mis-escaped or truncated). Storing that raw and replaying it can
 * break the backend chat template (a deterministic 500 that aborts the run), so
 * repair the stored arguments in place to "{}" and return a clear error telling
 * the model to resend a valid call, rather than dispatching garbage.
 * @param {{ id: string, function: { name: string, arguments: string } }} tc
 * @param {import('./tools/index.mjs').ToolRegistry} tools
 * @param {import('./reporter.mjs').Reporter} reporter
 * @param {object} [hookCtx]
 * @param {object} [gate]
 * @param {RepeatTracker} [repeatTracker]
 * @returns {Promise<object>} The tool result (or a repair error)
 */
async function executeOneNativeCall(
  tc,
  tools,
  reporter,
  hookCtx,
  gate,
  repeatTracker,
) {
  if (isUnparseableArgs(tc.function.arguments)) {
    tc.function.arguments = '{}';
    reporter.notice(
      `repaired malformed arguments for tool call ${recoverToolName(tc.function.name)}`,
    );
    return {
      error:
        'tool-call arguments were not valid JSON; resend the call with the arguments as a single valid JSON object',
    };
  }

  const name = recoverToolName(tc.function.name);
  const args = parseToolArguments(tc.function.arguments);
  return dispatchTool(
    { name, args },
    tools,
    reporter,
    hookCtx,
    gate,
    repeatTracker,
  );
}

/**
 * Execute any text-form tool calls recovered from the message (a compatibility
 * fallback when the model emits calls as text). Runs every recovered call and
 * feeds each result back. Returns true if at least one ran.
 * @param {Message} message
 * @param {import('./tools/index.mjs').ToolRegistry} tools
 * @param {Array} messages
 * @param {import('./reporter.mjs').Reporter} reporter
 * @param {object} [hookCtx]
 * @param {object} [gate]
 * @param {RepeatTracker} [repeatTracker]
 * @returns {Promise<boolean>}
 */
export async function executeRecoveredTextToolCall(
  message,
  tools,
  messages,
  reporter,
  hookCtx,
  gate,
  repeatTracker,
  toolEvents,
) {
  if (message.tool_calls && message.tool_calls.length > 0) {
    return false;
  }
  const calls = recoverToolCalls(/** @type {string} */ (message.content) || '');
  if (calls.length === 0) {
    return false;
  }

  for (const call of calls) {
    const result = await dispatchTool(
      call,
      tools,
      reporter,
      hookCtx,
      gate,
      repeatTracker,
    );
    if (toolEvents) {
      toolEvents.push({ name: call.name, args: call.args, result });
    }
    messages.push({
      role: 'user',
      content: `Recovered text-form tool call ${call.name}. Result:\n${formatToolResultForModel(call.name, result)}`,
    });
  }
  return true;
}

// Re-exported so existing callers and tests keep importing it from here.
export { recoverTextToolCall } from './tool-recovery.mjs';

function parseToolArguments(value) {
  if (!value) {
    return {};
  }
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

async function dispatchTool(
  call,
  tools,
  reporter,
  hookCtx,
  gate,
  repeatTracker,
) {
  reporter.toolCall({ name: call.name, args: call.args });

  const unapproved = await denyByApproval(call, gate);
  if (unapproved) {
    reporter.toolResult({ name: call.name, result: unapproved });
    return unapproved;
  }

  const denial = await denyByPreToolHooks(call, hookCtx);
  if (denial) {
    reporter.toolResult({ name: call.name, result: denial });
    return denial;
  }

  const result = await tools.dispatch(call.name, call.args);
  const withHooks = await applyPostToolHooks(call, result, hookCtx);
  // Enforce the no-repeat contract on the actual tool result (denials above
  // are the operator's choice, not the model's malformed call, so they're
  // excluded): escalate the error and, at the ceiling, flag the loop stuck.
  const finalResult = trackRepeat(call.name, withHooks, repeatTracker);

  reporter.toolResult({ name: call.name, result: finalResult });

  return finalResult;
}

/**
 * State for the repeated-failing-call breaker: the last (tool, error) key seen,
 * how many times in a row, and whether the loop should give up.
 * @param {number} limit - Consecutive-repeat ceiling (0 disables the breaker)
 */
function createRepeatTracker(limit) {
  return { limit, key: null, count: 0, stuck: false };
}

function createRepeatCycleTracker(limit, maxLength) {
  return { limit, maxLength, turns: [] };
}

/**
 * Record one completed tool turn and report when a successful cycle repeats.
 * @param {Array<{ name: string, args: object, result: object }>} events
 * @param {RepeatCycleTracker} tracker
 * @returns {boolean}
 */
function recordSuccessfulToolCycle(events, tracker) {
  if (tracker.limit === 0) {
    return false;
  }
  if (
    events.length === 0 ||
    events.some((event) => resultErrorText(event.result))
  ) {
    tracker.turns = [];
    return false;
  }

  tracker.turns.push(fingerprintToolTurn(events));
  const maxHistory = tracker.maxLength * (tracker.limit + 1);
  if (tracker.turns.length > maxHistory) {
    tracker.turns.splice(0, tracker.turns.length - maxHistory);
  }

  const maxCandidateLength = Math.min(
    tracker.maxLength,
    Math.floor(tracker.turns.length / (tracker.limit + 1)),
  );
  for (
    let cycleLength = 1;
    cycleLength <= maxCandidateLength;
    cycleLength++
  ) {
    const comparedTurns = cycleLength * (tracker.limit + 1);
    if (tracker.turns.length < comparedTurns) {
      continue;
    }
    const start = tracker.turns.length - comparedTurns;
    let matches = true;
    for (let index = cycleLength; index < comparedTurns; index++) {
      if (
        tracker.turns[start + index] !==
        tracker.turns[start + (index % cycleLength)]
      ) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return true;
    }
  }
  return false;
}

function fingerprintToolTurn(events) {
  const normalized = events.map((event) => ({
    name: event.name,
    args: stableValue(event.args),
    result: stableValue(event.result),
  }));
  return createHash('sha256')
    .update(JSON.stringify(normalized))
    .digest('hex');
}

function stableValue(value) {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = stableValue(value[key]);
    }
    return sorted;
  }
  return value;
}

function resultErrorText(result) {
  if (
    result &&
    typeof result === 'object' &&
    typeof result.error === 'string'
  ) {
    return result.error;
  }
  return null;
}

/**
 * Track consecutive identical (tool, error) failures. A success or a different
 * error resets the streak. As the count rises the error the model sees is
 * escalated with an explicit "stop repeating" note; at the ceiling the tracker
 * is flagged stuck so the loop can stop. Returns the (possibly augmented) result.
 * @param {string} name - Tool name
 * @param {object} result - Tool result (after post-tool hooks)
 * @param {RepeatTracker} [tracker]
 * @returns {object}
 */
function trackRepeat(name, result, tracker) {
  if (!tracker?.limit) {
    return result;
  }
  const error = resultErrorText(result);
  if (!error) {
    tracker.key = null;
    tracker.count = 0;
    return result;
  }
  const key = `${name} ${error}`;
  if (key === tracker.key) {
    tracker.count += 1;
  } else {
    tracker.key = key;
    tracker.count = 1;
  }
  if (tracker.count >= tracker.limit) {
    tracker.stuck = true;
    return withGuidance(
      result,
      `This is call #${tracker.count} to ${name} returning the same error. Stopping — do not keep repeating the same failing call.`,
    );
  }
  if (tracker.count >= 2) {
    return withGuidance(
      result,
      `You have now called ${name} ${tracker.count} times and it failed the same way each time. Do not repeat the call unchanged — change the arguments, or use a different tool.`,
    );
  }
  return result;
}

function withGuidance(result, guidance) {
  return { ...result, error: `${result.error}\n\n${guidance}` };
}

/**
 * Assemble the tool-hook context from loop params, or null when no tool hooks
 * are configured (keeping dispatch a no-op fast path).
 */
function buildHookCtx(params) {
  const sets = params.toolHooks;
  if (!sets) {
    return null;
  }
  return {
    pre: sets.PreToolUse || [],
    post: sets.PostToolUse || [],
    cwd: params.cwd,
    env: params.commandEnv,
    startedAt: params.startedAt,
    maxRunMs: params.maxRunMs || 0,
  };
}

/**
 * Command approval (see specs/tui.yaml): when the gate is active, ask the
 * caller's confirm() before a run_command runs. Returns an error result when
 * denied, else null. Only run_command is gated; every other tool runs freely.
 * @returns {Promise<object|null>}
 */
async function denyByApproval(call, gate) {
  if (!gate || call.name !== 'run_command') {
    return null;
  }
  const { approved } = await gate.confirm(call);
  if (approved) {
    return null;
  }
  return { error: 'run_command was not approved by the user' };
}

/**
 * Run PreToolUse hooks; return an error result when the call is denied, else
 * null to let the tool run.
 */
async function denyByPreToolHooks(call, hookCtx) {
  if (!hookCtx || hookCtx.pre.length === 0) {
    return null;
  }
  const { denied, reason } = await runPreToolHooks(
    hookCtx.pre,
    call,
    hookCtx.cwd,
    {
      env: hookCtx.env,
      budgetMs: remainingHookBudgetMs(hookCtx),
    },
  );
  if (denied) {
    return { error: reason };
  }
  return null;
}

/**
 * Run PostToolUse hooks; attach their feedback to the result when any failed.
 */
async function applyPostToolHooks(call, result, hookCtx) {
  if (!hookCtx || hookCtx.post.length === 0) {
    return result;
  }
  const { feedback } = await runPostToolHooks(
    hookCtx.post,
    call,
    result,
    hookCtx.cwd,
    { env: hookCtx.env, budgetMs: remainingHookBudgetMs(hookCtx) },
  );
  if (!feedback) {
    return result;
  }
  return withHookFeedback(result, feedback);
}

function withHookFeedback(result, feedback) {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return { ...result, hookFeedback: feedback };
  }
  return { result, hookFeedback: feedback };
}

function remainingHookBudgetMs(hookCtx) {
  if (!hookCtx.startedAt || !hookCtx.maxRunMs) {
    return undefined;
  }
  const remaining =
    hookCtx.maxRunMs - (Date.now() - hookCtx.startedAt.getTime());
  return Math.max(1, remaining);
}
