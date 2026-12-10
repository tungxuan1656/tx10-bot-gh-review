import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildInspectionCommand } from '../src/review/codex-completion.js'
import {
  captureIndependentGitDiff,
  isSupportedPiVersion,
  resolveVerifiedGitBin,
} from '../src/review/pi-completion.js'
import { runCommand } from '../src/review/workspace-git.js'
import {
  buildPiEvents,
  buildSuccessfulPiStdout,
  cleanupPiTestArtifacts,
  createFakePiBinary,
  createPiTestRunner,
  createPiTestWorkspace,
  createTwoPhaseFakePiBinary,
  piTestInspectionScope,
} from './pi-test-helpers.js'

vi.mock('../src/review/workspace-git.js', () => ({ runCommand: vi.fn() }))

const patch =
  'diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-before\n+after\n'
const completeResult = {
  reviewStatus: 'complete',
  incompleteReason: '',
  summary: 'No issues.',
  changesOverview: '',
  score: 9,
  decision: 'approve',
  findings: [],
}

function makeStart(command: string, toolCallId = 'call_1') {
  return {
    type: 'tool_execution_start',
    toolCallId,
    toolName: 'bash',
    args: { command },
  }
}

function makeEnd(
  output: string,
  options: {
    toolCallId?: string
    isError?: boolean
    exitCode?: number
    truncated?: boolean
    omitStructuredContent?: boolean
    detailsTruncated?: boolean
  } = {},
) {
  return {
    type: 'tool_execution_end',
    toolCallId: options.toolCallId ?? 'call_1',
    toolName: 'bash',
    isError: options.isError ?? false,
    result: {
      content: [{ type: 'text', text: output }],
      ...(options.detailsTruncated
        ? { details: { truncation: { truncated: true } } }
        : {}),
      ...(options.omitStructuredContent
        ? {}
        : {
            structuredContent: {
              output,
              truncated: options.truncated ?? false,
              exit_code: options.exitCode ?? 0,
            },
          }),
    },
  }
}

function makeAssistant(
  text: string,
  stopReason = 'stop',
  errorMessage?: string,
) {
  return {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
    },
  }
}

const settled = { type: 'agent_settled', aborted: false }

async function runPiCompletionReview(input: {
  result?: unknown
  stdoutBuilder?: (command: string) => string
  expectedOutput?: string
}) {
  const workingDirectory = await createPiTestWorkspace()
  const command = buildInspectionCommand(
    workingDirectory,
    piTestInspectionScope,
  ).command
  const assistantText = JSON.stringify(input.result ?? completeResult)
  const stdout = input.stdoutBuilder
    ? input.stdoutBuilder(command)
    : buildPiEvents([
        makeStart(command),
        makeEnd(patch),
        makeAssistant(assistantText),
        settled,
      ])

  vi.mocked(runCommand).mockResolvedValue(input.expectedOutput ?? patch)
  const { binPath } = await createFakePiBinary({
    workingDirectory,
    stdoutOverride: stdout,
  })
  const { logger, runner } = createPiTestRunner({
    bin: binPath,
    timeoutMs: 5_000,
  })
  return {
    logger,
    workingDirectory,
    outcome: await runner.review({
      prompt: 'Review this diff',
      inspection: piTestInspectionScope,
      workingDirectory,
    }),
  }
}

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  await cleanupPiTestArtifacts()
})

describe('Pi review completion gate', () => {
  it('accepts an empty finding set with settled run, stop reason, and verified diff output', async () => {
    const { outcome, workingDirectory } = await runPiCompletionReview({})
    expect(outcome).toMatchObject({
      ok: true,
      result: { decision: 'approve', findings: [] },
    })
    expect(runCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        bin: buildInspectionCommand(workingDirectory, piTestInspectionScope).bin,
        args: [
          '-C',
          workingDirectory,
          '--no-pager',
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--color=never',
          '--unified=5',
          piTestInspectionScope.range,
          '--',
          ':(literal)src/app.ts',
        ],
      }),
    )
  })

  it('uses structuredContent.output even when model-visible content text was truncated', async () => {
    const { outcome } = await runPiCompletionReview({
      stdoutBuilder: (command) =>
        buildPiEvents([
          makeStart(command),
          {
            type: 'tool_execution_end',
            toolCallId: 'call_1',
            toolName: 'bash',
            isError: false,
            result: {
              content: [{ type: 'text', text: '[truncated model display]' }],
              details: { truncation: { truncated: true } },
              structuredContent: {
                output: patch,
                truncated: false,
                exit_code: 0,
              },
            },
          },
          makeAssistant(JSON.stringify(completeResult)),
          settled,
        ]),
    })
    expect(outcome.ok).toBe(true)
  })

  it('falls back to text content blocks when structuredContent is omitted', async () => {
    const { outcome } = await runPiCompletionReview({
      stdoutBuilder: (command) =>
        buildPiEvents([
          makeStart(command),
          makeEnd(patch, { omitStructuredContent: true }),
          makeAssistant(JSON.stringify(completeResult)),
          settled,
        ]),
    })
    expect(outcome.ok).toBe(true)
  })

  it.each(['incomplete', 'blocked'])(
    'rejects a %s review even with valid JSON and exit code zero',
    async (reviewStatus) => {
      const { outcome } = await runPiCompletionReview({
        result: {
          ...completeResult,
          reviewStatus,
          incompleteReason: 'Cannot inspect required context.',
        },
      })
      expect(outcome).toMatchObject({ ok: false })
    },
  )

  it.each([
    { ...completeResult, reviewStatus: undefined },
    { ...completeResult, incompleteReason: undefined },
    { ...completeResult, incompleteReason: 'Shell did not work.' },
  ])('rejects missing or contradictory completion metadata', async (result) => {
    const { outcome } = await runPiCompletionReview({ result })
    expect(outcome).toMatchObject({ ok: false })
  })

  it.each([
    ['no events', () => ''],
    [
      'no agent_settled',
      (command: string) =>
        buildPiEvents([
          makeStart(command),
          makeEnd(patch),
          makeAssistant(JSON.stringify(completeResult)),
        ]),
    ],
    [
      'aborted agent_settled',
      (command: string) =>
        buildPiEvents([
          makeStart(command),
          makeEnd(patch),
          makeAssistant(JSON.stringify(completeResult)),
          { type: 'agent_settled', aborted: true },
        ]),
    ],
    [
      'assistant error stopReason',
      (command: string) =>
        buildPiEvents([
          makeStart(command),
          makeEnd(patch),
          makeAssistant('', 'error', 'upstream 502 error'),
          settled,
        ]),
    ],
    [
      'assistant length truncation',
      (command: string) =>
        buildPiEvents([
          makeStart(command),
          makeEnd(patch),
          makeAssistant(JSON.stringify(completeResult), 'length'),
          settled,
        ]),
    ],
    [
      'malformed JSONL',
      (command: string) =>
        buildPiEvents([makeStart(command), makeEnd(patch)]) +
        'not-json\n' +
        buildPiEvents([makeAssistant(JSON.stringify(completeResult)), settled]),
    ],
    [
      'only tool_execution_start without end',
      (command: string) =>
        buildPiEvents([
          makeStart(command),
          makeAssistant(JSON.stringify(completeResult)),
          settled,
        ]),
    ],
    [
      'failed bash execution',
      (command: string) =>
        buildPiEvents([
          makeStart(command),
          makeEnd(patch, { isError: true, exitCode: 127 }),
          makeAssistant(JSON.stringify(completeResult)),
          settled,
        ]),
    ],
    [
      'non-zero exit_code in structuredContent',
      (command: string) =>
        buildPiEvents([
          makeStart(command),
          makeEnd(patch, { isError: false, exitCode: 2 }),
          makeAssistant(JSON.stringify(completeResult)),
          settled,
        ]),
    ],
    [
      'wrong refs',
      (command: string) =>
        buildPiEvents([
          makeStart(command.replace('base...', 'previous..')),
          makeEnd(patch),
          makeAssistant(JSON.stringify(completeResult)),
          settled,
        ]),
    ],
    [
      'masked failure via pipe',
      (command: string) =>
        buildPiEvents([
          makeStart(`${command} | head -c 80000`),
          makeEnd(patch),
          makeAssistant(JSON.stringify(completeResult)),
          settled,
        ]),
    ],
    [
      'mismatched diff output',
      (command: string) =>
        buildPiEvents([
          makeStart(command),
          makeEnd(patch.slice(0, 20)),
          makeAssistant(JSON.stringify(completeResult)),
          settled,
        ]),
    ],
  ])('fails closed on %s', async (_label, stdoutBuilder) => {
    const { outcome, logger } = await runPiCompletionReview({ stdoutBuilder })
    expect(outcome).toMatchObject({ ok: false })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'pi.completion_gate_failed' }),
      'Pi completion gate failed',
    )
  })

  it('reports capture truncation with expected and received byte counts', async () => {
    const expectedOutput = 'x'.repeat(1_200_000)
    const capturedOutput = expectedOutput.slice(0, 1_048_576)
    const reason =
      'Pi diff inspection output was truncated (expected 1200000 bytes; received 1048576 bytes).'
    const { outcome, logger } = await runPiCompletionReview({
      expectedOutput,
      stdoutBuilder: (command) =>
        buildPiEvents([
          makeStart(command),
          makeEnd(capturedOutput, { truncated: true }),
          makeAssistant(JSON.stringify(completeResult)),
          settled,
        ]),
    })
    expect(outcome).toEqual({ ok: false, reason })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'pi.completion_gate_failed', reason }),
      'Pi completion gate failed',
    )
  })

  it('reports independent Git verification failures through the completion gate', async () => {
    vi.mocked(runCommand).mockRejectedValueOnce(new Error('spawn git ENOENT'))
    const workingDirectory = await createPiTestWorkspace()
    const { binPath } = await createFakePiBinary({
      workingDirectory,
      stdoutOverride: buildSuccessfulPiStdout({
        workingDirectory,
        assistantText: JSON.stringify(completeResult),
      }),
    })
    const { logger, runner } = createPiTestRunner({
      bin: binPath,
      timeoutMs: 5_000,
    })

    const outcome = await runner.review({
      prompt: 'Review this diff',
      inspection: piTestInspectionScope,
      workingDirectory,
    })

    expect(outcome).toEqual({
      ok: false,
      reason: 'Independent Git diff verification failed.',
    })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'pi.completion_gate_failed',
        reason: 'Independent Git diff verification failed.',
      }),
      'Pi completion gate failed',
    )
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('rejects Pi 1.0.x agent_settled missing boolean aborted with an upgrade hint', async () => {
    const { outcome } = await runPiCompletionReview({
      stdoutBuilder: (command) =>
        buildPiEvents([
          makeStart(command),
          makeEnd(patch),
          makeAssistant(JSON.stringify(completeResult)),
          { type: 'agent_settled' },
        ]),
    })
    expect(outcome).toEqual({
      ok: false,
      reason:
        'Pi emitted agent_settled without a boolean aborted field. Upgrade Pi CLI to >= 1.1.0.',
    })
  })

  it('validates minimum supported Pi CLI semver (>= 1.1.0)', () => {
    expect(isSupportedPiVersion('1.0.9')).toBe(false)
    expect(isSupportedPiVersion('0.9.5')).toBe(false)
    expect(isSupportedPiVersion('invalid')).toBe(false)
    expect(isSupportedPiVersion('1.1.0')).toBe(true)
    expect(isSupportedPiVersion('1.9.0')).toBe(true)
    expect(isSupportedPiVersion('2.0.0')).toBe(true)
  })

  it('fails closed when Git cannot be resolved to an absolute executable path', async () => {
    vi.stubEnv('PATH', '')
    expect(resolveVerifiedGitBin('git', '')).toBeNull()
    expect(resolveVerifiedGitBin('git', '.:relative/bin')).toBeNull()
    expect(resolveVerifiedGitBin('/usr/bin/git', '')).toBe('/usr/bin/git')

    const workingDirectory = await createPiTestWorkspace()
    const outcome = await captureIndependentGitDiff({
      gitBin: 'git',
      inspection: piTestInspectionScope,
      timeoutMs: 5_000,
      workingDirectory,
    })

    expect(outcome).toEqual({
      ok: false,
      reason: 'Independent Git diff verification failed.',
    })
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('never passes an empty PATH to independent Git diff when service PATH is unset', async () => {
    vi.stubEnv('PATH', '')
    vi.mocked(runCommand).mockResolvedValueOnce(patch)
    const workingDirectory = await createPiTestWorkspace()

    const outcome = await captureIndependentGitDiff({
      gitBin: '/usr/bin/git',
      inspection: piTestInspectionScope,
      timeoutMs: 5_000,
      workingDirectory,
    })

    expect(outcome).toEqual({ ok: true, output: patch })
    expect(runCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        bin: '/usr/bin/git',
        env: { PATH: '/usr/bin:/bin' },
      }),
    )
  })

  it('does not reuse phase 1 bash evidence for phase 2', async () => {
    vi.mocked(runCommand).mockResolvedValue(patch)
    const workingDirectory = await createPiTestWorkspace()
    const { binPath } = await createTwoPhaseFakePiBinary({
      workingDirectory,
      phase1Stdout: buildSuccessfulPiStdout({
        workingDirectory,
        assistantText: 'Phase 1 summary',
        includeInspection: true,
      }),
      phase2Stdout: buildSuccessfulPiStdout({
        workingDirectory,
        assistantText: JSON.stringify(completeResult),
        includeInspection: false,
      }),
    })
    const { runner } = createPiTestRunner({ bin: binPath, timeoutMs: 5_000 })
    const outcome = await runner.reviewTwoPhase({
      phase1Prompt: 'Metadata',
      phase2Prompt: () => 'Review',
      inspection: piTestInspectionScope,
      workingDirectory,
    })

    expect(outcome).toMatchObject({ ok: false })
  })
})
