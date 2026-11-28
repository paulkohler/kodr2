import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  buildRunOptions,
  createSigintCanceller,
  exitCodeFor,
  installCancellationHandlers,
  main,
  parseArgs,
  shouldFailProcess,
  summarizeResult,
  visionEnabled,
} from '../src/cli.mjs';

/**
 * Test doubles only ever populate the CliArgs fields a given test exercises;
 * this cast documents that the object is deliberately partial rather than
 * accidentally missing fields.
 * @param {Partial<import('../src/cli.mjs').CliArgs>} partial
 * @returns {import('../src/cli.mjs').CliArgs}
 */
function mockArgs(partial) {
  return /** @type {import('../src/cli.mjs').CliArgs} */ (partial);
}

describe('parseArgs', () => {
  it('extracts prompt from "run" command', () => {
    const args = parseArgs(['run', 'fix the bug']);
    assert.equal(args.prompt, 'fix the bug');
    assert.equal(args.command, 'run');
  });

  it('extracts prompt from shorthand (no command)', () => {
    const args = parseArgs(['fix the bug']);
    assert.equal(args.prompt, 'fix the bug');
  });

  it('parses --cwd flag', () => {
    const args = parseArgs(['run', 'do stuff', '--cwd', '/tmp/project']);
    assert.equal(args.cwd, '/tmp/project');
    assert.equal(args.prompt, 'do stuff');
  });

  it('parses --base-url flag', () => {
    const args = parseArgs(['run', 'hi', '--base-url', 'http://other:5000/v1']);
    assert.equal(args.baseUrl, 'http://other:5000/v1');
  });

  it('parses --model flag', () => {
    const args = parseArgs(['run', 'hi', '--model', 'qwen/qwen3']);
    assert.equal(args.model, 'qwen/qwen3');
  });

  it('parses --provider flag', () => {
    const args = parseArgs(['run', 'hi', '--provider', 'openrouter']);
    assert.equal(args.provider, 'openrouter');
  });

  it('parses --vision flag (default off)', () => {
    assert.equal(parseArgs(['run', 'hi']).vision, false);
    assert.equal(parseArgs(['run', 'hi', '--vision']).vision, true);
  });

  it('visionEnabled honors the flag then KODR_VISION', () => {
    const original = process.env.KODR_VISION;
    try {
      delete process.env.KODR_VISION;
      assert.equal(visionEnabled(mockArgs({ vision: true })), true);
      assert.equal(visionEnabled(mockArgs({ vision: false })), false);
      process.env.KODR_VISION = '1';
      assert.equal(visionEnabled(mockArgs({ vision: false })), true);
      process.env.KODR_VISION = 'true';
      assert.equal(visionEnabled(mockArgs({ vision: false })), true);
      process.env.KODR_VISION = '0';
      assert.equal(visionEnabled(mockArgs({ vision: false })), false);
    } finally {
      if (original === undefined) {
        delete process.env.KODR_VISION;
      } else {
        process.env.KODR_VISION = original;
      }
    }
  });

  it('defaults --provider to null (createProvider resolves lmstudio)', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.provider, null);
  });

  it('parses --reasoning as a boolean flag', () => {
    const args = parseArgs(['run', 'hi', '--reasoning']);
    assert.equal(args.reasoning, true);
  });

  it('defaults --reasoning to null so KODR_REASONING can still take effect', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.reasoning, null);
  });

  it('parses --fail-on-review as a boolean flag, off by default', () => {
    assert.equal(parseArgs(['run', 'hi']).failOnReview, false);
    assert.equal(
      parseArgs(['run', 'hi', '--fail-on-review']).failOnReview,
      true,
    );
  });

  it('parses --review-min-tool-calls and --review-max-tool-turns', () => {
    const args = parseArgs([
      'run',
      'hi',
      '--review-min-tool-calls',
      '4',
      '--review-max-tool-turns',
      '20',
    ]);
    assert.equal(args.reviewMinToolCalls, 4);
    assert.equal(args.reviewMaxToolTurns, 20);
  });

  it('defaults --review-min-tool-calls and --review-max-tool-turns to null so their env vars can still take effect', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.reviewMinToolCalls, null);
    assert.equal(args.reviewMaxToolTurns, null);
  });

  it('parses --openrouter-no-zdr as a boolean flag', () => {
    const args = parseArgs(['run', 'hi', '--openrouter-no-zdr']);
    assert.equal(args.openrouterNoZdr, true);
  });

  it('defaults --openrouter-no-zdr to null so KODR_OPENROUTER_NO_ZDR can still take effect', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.openrouterNoZdr, null);
  });

  it('parses --openrouter-allow-data-collection as a boolean flag', () => {
    const args = parseArgs(['run', 'hi', '--openrouter-allow-data-collection']);
    assert.equal(args.openrouterAllowDataCollection, true);
  });

  it('defaults --openrouter-allow-data-collection to null so KODR_OPENROUTER_ALLOW_DATA_COLLECTION can still take effect', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.openrouterAllowDataCollection, null);
  });

  it('parses --openrouter-provider-only into a list of provider slugs', () => {
    const args = parseArgs([
      'run',
      'hi',
      '--openrouter-provider-only',
      'akashml, parasail',
    ]);
    assert.deepEqual(args.openrouterProviderOnly, ['akashml', 'parasail']);
  });

  it('defaults --openrouter-provider-only to an empty list', () => {
    const args = parseArgs(['run', 'hi']);
    assert.deepEqual(args.openrouterProviderOnly, []);
  });

  it('parses --cache as a boolean flag', () => {
    const args = parseArgs(['run', 'hi', '--cache']);
    assert.equal(args.cache, true);
  });

  it('parses --no-cache as a boolean flag', () => {
    const args = parseArgs(['run', 'hi', '--no-cache']);
    assert.equal(args.cache, false);
  });

  it('defaults --cache to null so KODR_CACHE can still take effect', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.cache, null);
  });

  it('parses --test flag', () => {
    const args = parseArgs(['run', 'hi', '--test', 'npm test']);
    assert.equal(args.test, 'npm test');
  });

  it('parses --prompt flag', () => {
    const args = parseArgs(['run', '--prompt', 'fix the bug']);
    assert.equal(args.prompt, 'fix the bug');
    assert.equal(args.command, 'run');
  });

  it('parses -p shorthand', () => {
    const args = parseArgs(['run', '-p', 'fix the bug']);
    assert.equal(args.prompt, 'fix the bug');
    assert.equal(args.command, 'run');
  });

  it('parses --heal-turns flag', () => {
    const args = parseArgs(['run', 'hi', '--heal-turns', '5']);
    assert.equal(args.healTurns, 5);
  });

  it('parses --max-run-ms flag', () => {
    const args = parseArgs(['run', 'hi', '--max-run-ms', '1000']);
    assert.equal(args.maxRunMs, 1000);
  });

  it('parses --max-cost-usd as a float, defaulting to null so the env var still applies', () => {
    // Cents are the interesting ceilings, so parseInt would be wrong here --
    // "0.25" would become 0, which the resolver reads as "no ceiling".
    assert.equal(
      parseArgs(['run', 'hi', '--max-cost-usd', '0.25']).maxCostUsd,
      0.25,
    );
    assert.equal(parseArgs(['run', 'hi']).maxCostUsd, null);
  });

  it('parses --max-tool-turns flag', () => {
    const args = parseArgs(['run', 'hi', '--max-tool-turns', '60']);
    assert.equal(args.maxToolTurns, 60);
  });

  it('defaults --max-tool-turns to 50', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.maxToolTurns, 50);
  });

  it('parses successful tool-cycle limits and leaves env defaults reachable', () => {
    const args = parseArgs([
      'run',
      'hi',
      '--max-repeat-tool-cycles',
      '3',
      '--max-repeat-tool-cycle-length',
      '6',
    ]);
    assert.equal(args.maxRepeatToolCycles, 3);
    assert.equal(args.maxRepeatToolCycleLength, 6);
    assert.equal(parseArgs(['run', 'hi']).maxRepeatToolCycles, null);
    assert.equal(parseArgs(['run', 'hi']).maxRepeatToolCycleLength, null);
  });

  it('rejects invalid successful tool-cycle limits before connecting to a provider', async () => {
    const cli = fileURLToPath(new URL('../bin/kodr.mjs', import.meta.url));
    const exec = promisify(execFile);
    for (const [flag, value, message] of [
      ['--max-repeat-tool-cycles', '-1', 'non-negative integer'],
      ['--max-repeat-tool-cycle-length', '0', 'positive integer'],
    ]) {
      try {
        await exec(process.execPath, [cli, 'run', 'task', flag, value]);
        assert.fail('invalid tool-cycle option should exit nonzero');
      } catch (error) {
        assert.equal(error.code, 1);
        assert.match(error.stderr, new RegExp(message));
      }
    }
  });

  it('parses --request-timeout-ms, defaulting to null so the env var still applies', () => {
    assert.equal(
      parseArgs(['run', 'hi', '--request-timeout-ms', '180000'])
        .requestTimeoutMs,
      180000,
    );
    assert.equal(parseArgs(['run', 'hi']).requestTimeoutMs, null);
  });

  it('parses --command-timeout-ms, defaulting to null so the env var still applies', () => {
    assert.equal(
      parseArgs(['run', 'hi', '--command-timeout-ms', '90000'])
        .commandTimeoutMs,
      90_000,
    );
    assert.equal(parseArgs(['run', 'hi']).commandTimeoutMs, null);
  });

  it('parses --heartbeat-ms flag', () => {
    const args = parseArgs(['run', 'hi', '--heartbeat-ms', '5000']);
    assert.equal(args.heartbeatMs, 5000);
  });

  it('defaults --heartbeat-ms to 30000', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.heartbeatMs, 30000);
  });

  it('parses --model-retries flag', () => {
    const args = parseArgs(['run', 'hi', '--model-retries', '3']);
    assert.equal(args.modelRetries, 3);
  });

  it('defaults --model-retries to 1', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.modelRetries, 1);
  });

  it('parses --context-window flag', () => {
    const args = parseArgs(['run', 'hi', '--context-window', '32768']);
    assert.equal(args.contextWindow, 32768);
  });

  it('defaults context window to null (harness resolves it)', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.contextWindow, null);
  });

  it('parses the "models" subcommand without a prompt', () => {
    const args = parseArgs(['models']);
    assert.equal(args.command, 'models');
    assert.equal(args.prompt, null);
  });

  it('parses the "doctor" subcommand without a prompt', () => {
    const args = parseArgs(['doctor']);
    assert.equal(args.command, 'doctor');
    assert.equal(args.prompt, null);
  });

  it('parses the "stats" subcommand without a prompt', () => {
    const args = parseArgs(['stats']);
    assert.equal(args.command, 'stats');
    assert.equal(args.prompt, null);
  });

  it('parses the "replay" subcommand, capturing the ref as a positional', () => {
    const args = parseArgs(['replay', 'last']);
    assert.equal(args.command, 'replay');
    assert.equal(args.prompt, 'last');
  });

  it('treats "/compact" as the prompt', () => {
    const args = parseArgs(['/compact']);
    assert.equal(args.prompt, '/compact');
    assert.equal(args.command, 'run');
  });

  it('parses --quiet flag', () => {
    const args = parseArgs(['run', 'hi', '--quiet']);
    assert.equal(args.quiet, true);
  });

  it('parses -q shorthand', () => {
    const args = parseArgs(['run', 'hi', '-q']);
    assert.equal(args.quiet, true);
  });

  it('parses --continue flag', () => {
    const args = parseArgs(['run', 'hi', '--continue', 'last']);
    assert.equal(args.continue, 'last');
  });

  it('parses --env into a list of names', () => {
    const args = parseArgs(['run', 'hi', '--env', 'API_URL, CI ,API_URL']);
    assert.deepEqual(args.env, ['API_URL', 'CI']);
  });

  it('parses --runs-dir and --no-save', () => {
    const args = parseArgs([
      'run',
      'hi',
      '--runs-dir',
      '/tmp/jobs',
      '--no-save',
    ]);
    assert.equal(args.runsDir, '/tmp/jobs');
    assert.equal(args.noSave, true);
  });

  it('defaults runs-dir to null and no-save to false', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.runsDir, null);
    assert.equal(args.noSave, false);
  });

  it('parses --json (default false)', () => {
    assert.equal(parseArgs(['run', 'hi', '--json']).json, true);
    assert.equal(parseArgs(['run', 'hi']).json, false);
  });

  it('parses --no-fail (default false)', () => {
    assert.equal(parseArgs(['run', 'hi', '--no-fail']).noFail, true);
    assert.equal(parseArgs(['run', 'hi']).noFail, false);
  });

  it('parses --debug (default false)', () => {
    assert.equal(parseArgs(['run', 'hi', '--debug']).debug, true);
    assert.equal(parseArgs(['run', 'hi']).debug, false);
  });

  it('defaults env to an empty list', () => {
    const args = parseArgs(['run', 'hi']);
    assert.deepEqual(args.env, []);
  });

  it('parses --help flag', () => {
    const args = parseArgs(['--help']);
    assert.equal(args.help, true);
  });

  it('parses --version flag', () => {
    const args = parseArgs(['-v']);
    assert.equal(args.version, true);
  });

  it('defaults heal turns to 3', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.healTurns, 3);
  });

  it('defaults quiet to false', () => {
    const args = parseArgs(['run', 'hi']);
    assert.equal(args.quiet, false);
  });
});

/**
 * summarizeResult's own JSDoc return type is the generic `object`, so this
 * cast documents the real shape it builds (see src/cli.mjs) for the call
 * sites below.
 * @typedef {object} ResultSummary
 * @property {string} [stoppedReason]
 * @property {boolean} completed
 * @property {number} toolTurns
 * @property {{ prompt: number, completion: number, cost: number }} usage
 * @property {number} compactions
 * @property {number} retries
 * @property {boolean|null} healed
 * @property {number|null} healTurns
 * @property {boolean|null} verified
 * @property {boolean} noOpCompletion
 * @property {string[]} filesChanged
 * @property {string[]} packageCommands
 * @property {string} response
 * @property {string|null} error
 * @property {{ raw?: object, fix?: object }|null} commits
 * @property {import('../src/review.mjs').ReviewResult|{skipped:true,reason:string}|null} review
 */

/**
 * @param {import('../src/harness.mjs').RunResult} result
 * @returns {ResultSummary}
 */
function summarize(result) {
  return /** @type {ResultSummary} */ (summarizeResult(result));
}

describe('summarizeResult', () => {
  it('produces a compact machine-readable summary', () => {
    const summary = summarize({
      stoppedReason: 'complete',
      toolTurns: 5,
      usage: { prompt: 100, completion: 20, cost: 0 },
      healed: true,
      healTurns: 2,
      verification: { passed: true },
      filesChanged: ['server.js'],
      packageCommands: [],
      response: 'done',
    });
    assert.equal(summary.completed, true);
    assert.equal(summary.verified, true);
    assert.equal(summary.healed, true);
    assert.equal(summary.toolTurns, 5);
    assert.deepEqual(summary.filesChanged, ['server.js']);
    assert.equal(summary.error, null);
    assert.equal(summary.noOpCompletion, false);
    assert.equal(summary.retries, 0);
  });

  it('marks incomplete runs and surfaces errors', () => {
    const summary = summarize({
      stoppedReason: 'error',
      error: { message: 'HTTP 500' },
    });
    assert.equal(summary.completed, false);
    assert.equal(summary.verified, null);
    assert.equal(summary.error, 'HTTP 500');
  });

  it('surfaces a no-op completion', () => {
    const summary = summarize({
      stoppedReason: 'complete',
      noOpCompletion: true,
      filesChanged: [],
    });
    assert.equal(summary.noOpCompletion, true);
  });

  it('surfaces the total retries count', () => {
    const summary = summarize({ stoppedReason: 'complete', retries: 3 });
    assert.equal(summary.retries, 3);
  });

  it('defaults review to null when absent', () => {
    const summary = summarize({ stoppedReason: 'complete' });
    assert.equal(summary.review, null);
  });

  it('surfaces a completed review pass', () => {
    const summary = summarize({
      stoppedReason: 'complete',
      review: /** @type {import('../src/review.mjs').ReviewResult} */ ({
        findings: 'No findings.',
        grounded: true,
      }),
    });
    assert.deepEqual(summary.review, {
      findings: 'No findings.',
      grounded: true,
    });
  });

  it('distinguishes a review skipped for an incomplete build from no review configured at all', () => {
    const noReview = summarize({ stoppedReason: 'error' });
    const skippedReview = summarize({
      stoppedReason: 'error',
      review: {
        skipped: true,
        reason: 'build did not complete (stoppedReason: error)',
      },
    });
    assert.equal(noReview.review, null);
    assert.equal(skippedReview.review.skipped, true);
  });
});

describe('exitCodeFor', () => {
  it('returns 1 for an incomplete run by default', () => {
    assert.equal(
      exitCodeFor({ stoppedReason: 'budget-exceeded' }, mockArgs({})),
      1,
    );
  });

  it('returns 0 for a completed run', () => {
    assert.equal(exitCodeFor({ stoppedReason: 'complete' }, mockArgs({})), 0);
  });

  it('returns 0 even for failure when --no-fail is set', () => {
    assert.equal(
      exitCodeFor(
        { stoppedReason: 'budget-exceeded' },
        mockArgs({ noFail: true }),
      ),
      0,
    );
    assert.equal(
      exitCodeFor(
        { verification: { passed: false } },
        mockArgs({ noFail: true }),
      ),
      0,
    );
  });
});

describe('shouldFailProcess', () => {
  it('fails the CLI process when verification failed', () => {
    assert.equal(shouldFailProcess({ verification: { passed: false } }), true);
  });

  it('does not fail the CLI process when verification passed', () => {
    assert.equal(shouldFailProcess({ verification: { passed: true } }), false);
  });

  it('does not fail the CLI process when verification did not run', () => {
    assert.equal(shouldFailProcess({}), false);
  });

  it('fails the CLI process when the run did not complete', () => {
    assert.equal(shouldFailProcess({ stoppedReason: 'budget-exceeded' }), true);
  });

  it('fails the CLI process when the run was cancelled', () => {
    assert.equal(shouldFailProcess({ stoppedReason: 'cancelled' }), true);
  });

  const failedReview = /** @type {import('../src/harness.mjs').RunResult} */ ({
    review: { skipped: false, verdict: 'fail', grounded: true },
  });

  it('ignores a blocking review by default', () => {
    assert.equal(shouldFailProcess(failedReview), false);
  });

  it('fails the CLI process on a blocking review when failOnReview is set', () => {
    assert.equal(shouldFailProcess(failedReview, { failOnReview: true }), true);
  });

  it('does not fail on a passing review when failOnReview is set', () => {
    assert.equal(
      shouldFailProcess(
        /** @type {any} */ ({
          review: { skipped: false, verdict: 'pass', grounded: true },
        }),
        { failOnReview: true },
      ),
      false,
    );
  });

  it('does not fail on a skipped review even when failOnReview is set', () => {
    // A reviewer that never ran, or crashed, must not fail the build.
    assert.equal(
      shouldFailProcess(/** @type {any} */ ({ review: { skipped: true } }), {
        failOnReview: true,
      }),
      false,
    );
    assert.equal(
      shouldFailProcess(
        /** @type {any} */ ({
          review: { skipped: true, error: 'ECONNREFUSED' },
        }),
        { failOnReview: true },
      ),
      false,
    );
  });
});

describe('createSigintCanceller', () => {
  for (const signals of [
    ['SIGTERM', 'SIGTERM'],
    ['SIGINT', 'SIGTERM'],
    ['SIGTERM', 'SIGINT'],
  ]) {
    it(`cancels on ${signals[0]} and forces exit on ${signals[1]}`, () => {
      const controller = new AbortController();
      const notices = [];
      const exits = [];
      const cancel = createSigintCanceller(
        controller,
        { write: (s) => notices.push(s) },
        (code) => exits.push(code),
      );
      cancel(signals[0]);
      assert.equal(controller.signal.aborted, true);
      assert.deepEqual(exits, []);
      cancel(signals[1]);
      let code = 130;
      if (signals[1] === 'SIGTERM') {
        code = 143;
      }
      assert.deepEqual(exits, [code]);
      assert.match(notices.join(''), /Cancelling/);
    });
  }

  it('disposes both termination handlers without disturbing existing listeners', () => {
    const before = ['SIGINT', 'SIGTERM'].map((name) =>
      process.listenerCount(name),
    );
    const dispose = installCancellationHandlers(new AbortController());
    try {
      assert.deepEqual(
        ['SIGINT', 'SIGTERM'].map((name) => process.listenerCount(name)),
        before.map((n) => n + 1),
      );
    } finally {
      dispose();
    }
    assert.deepEqual(
      ['SIGINT', 'SIGTERM'].map((name) => process.listenerCount(name)),
      before,
    );
  });

  it('aborts the controller on the first Ctrl-C and does not exit', () => {
    const controller = new AbortController();
    const notices = [];
    let exited = null;
    const handler = createSigintCanceller(
      controller,
      { write: (s) => notices.push(s) },
      (code) => {
        exited = code;
      },
    );

    handler();
    assert.equal(controller.signal.aborted, true);
    assert.equal(exited, null, 'the first Ctrl-C does not force-quit');
    assert.match(notices.join(''), /again to force quit/i);
  });

  it('force-quits on the second Ctrl-C', () => {
    const controller = new AbortController();
    let exited = null;
    const handler = createSigintCanceller(
      controller,
      { write: () => {} },
      (code) => {
        exited = code;
      },
    );

    handler();
    handler();
    assert.equal(exited, 130);
  });
});

describe('kodr models', () => {
  it('reports a clean error instead of an unhandled rejection when the provider is unreachable (non-rich provider)', async () => {
    const originalExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      // Reproduces the exact repro from review: an unreachable ollama
      // (non-rich; goes through client.models(), not richModels()) used to
      // crash with a raw Node stack trace instead of a clean CLI error.
      await assert.doesNotReject(
        main([
          'models',
          '--provider',
          'ollama',
          '--base-url',
          'http://127.0.0.1:1/v1',
        ]),
      );
      assert.equal(process.exitCode, 1);
    } finally {
      process.exitCode = originalExitCode;
    }
  });
});

describe('buildRunOptions', () => {
  it('passes successful tool-cycle limits through to every run it drives', () => {
    const args = parseArgs([
      'loop',
      '--max-repeat-tool-cycles',
      '5',
      '--max-repeat-tool-cycle-length',
      '7',
    ]);
    const options = buildRunOptions(args, '/tmp/ws', false);
    assert.equal(options.maxRepeatToolCycles, 5);
    assert.equal(options.maxRepeatToolCycleLength, 7);
  });

  // kodr goal and kodr loop each carried a byte-identical copy of this
  // object, and both omitted every review option -- so --review-model was
  // documented, accepted, and silently inert on both commands. These lock the
  // shared builder's contract so a third copy can't quietly reappear.
  it('passes the review options through to every run it drives', () => {
    const args = parseArgs([
      'loop',
      '--review-model',
      'microsoft/phi-4-reasoning-plus',
      '--review-min-tool-calls',
      '3',
      '--review-max-tool-turns',
      '9',
      '--review-context-window',
      '32768',
    ]);
    const options = buildRunOptions(args, '/tmp/ws', false);

    assert.equal(options.reviewModel, 'microsoft/phi-4-reasoning-plus');
    assert.equal(options.reviewMinToolCalls, 3);
    assert.equal(options.reviewMaxToolTurns, 9);
    assert.equal(options.reviewContextWindow, 32768);
  });

  it('omits contextWindow and reviewContextWindow when unset, rather than passing null', () => {
    const options = buildRunOptions(parseArgs(['goal', 'x']), '/tmp/ws', false);
    assert.equal('contextWindow' in options, false);
    assert.equal('reviewContextWindow' in options, false);
    // Still present, just carrying the null-sentinel through to the resolver.
    assert.equal(options.reviewModel, null);
    assert.equal(options.reviewMinToolCalls, null);
  });

  it('carries cwd and quiet through', () => {
    const options = buildRunOptions(parseArgs(['goal', 'x']), '/tmp/ws', true);
    assert.equal(options.cwd, '/tmp/ws');
    assert.equal(options.quiet, true);
  });

  it('passes the cost ceiling through to every run it drives', () => {
    // kodr goal and kodr loop drive run() through this builder, so a ceiling
    // that only reached kodr run would leave the two long-running commands --
    // the expensive ones -- unbounded.
    const args = parseArgs(['loop', '--max-cost-usd', '1.5']);
    assert.equal(buildRunOptions(args, '/tmp/ws', false).maxCostUsd, 1.5);
  });

  it('passes the command timeout through to every run it drives', () => {
    const args = parseArgs(['loop', '--command-timeout-ms', '90000']);
    assert.equal(
      buildRunOptions(args, '/tmp/ws', false).commandTimeoutMs,
      90_000,
    );
  });

  it('passes --cache through to every run it drives', () => {
    const args = parseArgs(['loop', '--cache']);
    assert.equal(buildRunOptions(args, '/tmp/ws', false).cache, true);
  });
});
