import type { AppLogger } from '../types/app.js'
import { codexReviewResultSchema, reviewResultSchema } from './types.js'
import type { CodexInspection, CodexReviewOutcome, CodexRunner } from './types.js'
import {
  resolveTrustedDirectory,
  resolveTrustedExecutable,
} from './pi-paths.js'
import { captureIndependentGitDiff } from './pi-completion.js'
import { runPiPhase } from './pi-process.js'

function parsePiReviewOutput(input: {
  logger: AppLogger
  output: string
  startedAt: number
  twoPhase: boolean
  workingDirectory: string
}): CodexReviewOutcome {
  let parsed: unknown
  try {
    parsed = JSON.parse(input.output)
  } catch {
    input.logger.warn(
      {
        component: 'pi',
        durationMs: Date.now() - input.startedAt,
        event: 'pi.failed',
        outputChars: input.output.length,
        reason: 'invalid_json',
        status: 'failed',
        workingDirectory: input.workingDirectory,
      },
      input.twoPhase ? 'Pi two-phase review failed' : 'Pi review failed',
    )
    return {
      ok: false,
      reason: 'Pi returned JSON that did not match the review schema.',
    }
  }

  const result = codexReviewResultSchema.safeParse(parsed)

  if (!result.success) {
    input.logger.warn(
      {
        component: 'pi',
        durationMs: Date.now() - input.startedAt,
        event: 'pi.failed',
        issues: result.error.issues,
        outputChars: input.output.length,
        reason: 'invalid_json',
        status: 'failed',
        workingDirectory: input.workingDirectory,
      },
      input.twoPhase ? 'Pi two-phase review failed' : 'Pi review failed',
    )
    return {
      ok: false,
      reason: 'Pi returned JSON that did not match the review schema.',
    }
  }

  if (result.data.reviewStatus !== 'complete') {
    input.logger.warn(
      {
        component: 'pi',
        event: 'pi.completion_gate_failed',
        reason: 'review_incomplete',
        reviewStatus: result.data.reviewStatus,
        status: 'failed',
      },
      'Pi completion gate failed',
    )
    return {
      ok: false,
      reason: `Pi reported a ${result.data.reviewStatus} review: ${result.data.incompleteReason.slice(0, 500)}`,
    }
  }

  input.logger.info(
    {
      component: 'pi',
      decision: result.data.decision,
      durationMs: Date.now() - input.startedAt,
      event: 'pi.completed',
      findingCount: result.data.findings.length,
      score: result.data.score,
      status: 'completed',
      workingDirectory: input.workingDirectory,
    },
    input.twoPhase ? 'Pi two-phase review completed' : 'Pi review completed',
  )

  return { ok: true, result: reviewResultSchema.parse(result.data) }
}

export function createPiRunner(input: {
  agentDir?: string
  bin: string
  logger: AppLogger
  timeoutMs?: number
}): CodexRunner {
  const timeoutMs = input.timeoutMs ?? 900_000
  const resolvedBin = resolveTrustedExecutable(input.bin)
  const resolvedAgentDir = input.agentDir
    ? resolveTrustedDirectory(input.agentDir)
    : undefined

  return {
    async review(
      reviewInput: {
        prompt: string
        inspection: CodexInspection
        workingDirectory: string
        abortSignal?: AbortSignal
      },
      loggerOverride?: AppLogger,
    ): Promise<CodexReviewOutcome> {
      if (reviewInput.abortSignal?.aborted) {
        return { ok: false, reason: 'Pi review canceled.', cancelled: true }
      }

      const logger = loggerOverride ?? input.logger
      const startedAt = Date.now()

      logger.debug(
        {
          component: 'pi',
          event: 'pi.started',
          promptChars: reviewInput.prompt.length,
          status: 'started',
          timeoutMs,
          workingDirectory: reviewInput.workingDirectory,
        },
        'Pi review started',
      )

      try {
        const phaseResult = await runPiPhase({
          abortSignal: reviewInput.abortSignal,
          agentDir: resolvedAgentDir,
          bin: resolvedBin,
          inspection: reviewInput.inspection,
          logger,
          phaseLabel: 'single',
          prompt: reviewInput.prompt,
          timeoutMs,
          validateJson: true,
          workingDirectory: reviewInput.workingDirectory,
        })

        if (!phaseResult.ok) {
          return phaseResult
        }

        return parsePiReviewOutput({
          logger,
          output: phaseResult.output,
          startedAt,
          twoPhase: false,
          workingDirectory: reviewInput.workingDirectory,
        })
      } catch (error) {
        logger.error(
          {
            component: 'pi',
            error,
            event: 'pi.failed',
            reason: 'process_error',
            status: 'failed',
          },
          'Pi review failed',
        )
        return {
          ok: false,
          reason: 'Pi review process could not be started or parsed safely.',
        }
      }
    },

    async reviewTwoPhase(
      chainedInput: {
        phase1Prompt: string
        phase2Prompt: (phase1Output: string) => string
        inspection: CodexInspection
        workingDirectory: string
        abortSignal?: AbortSignal
      },
      loggerOverride?: AppLogger,
    ): Promise<CodexReviewOutcome> {
      if (chainedInput.abortSignal?.aborted) {
        return { ok: false, reason: 'Pi review canceled.', cancelled: true }
      }

      const logger = loggerOverride ?? input.logger
      const startedAt = Date.now()

      logger.debug(
        {
          component: 'pi',
          event: 'pi.two_phase_started',
          status: 'started',
          timeoutMs,
          workingDirectory: chainedInput.workingDirectory,
        },
        'Pi two-phase review started',
      )

      try {
        // Capture the ground-truth diff before Phase 1 starts so mutations in
        // Phase 1 cannot forge a matching diff in Phase 2.
        const snapshot = await captureIndependentGitDiff({
          abortSignal: chainedInput.abortSignal,
          workingDirectory: chainedInput.workingDirectory,
          inspection: chainedInput.inspection,
          timeoutMs,
        })

        if (!snapshot.ok) {
          if (snapshot.cancelled) {
            logger.info(
              {
                component: 'pi',
                durationMs: Date.now() - startedAt,
                event: 'pi.canceled',
                phase: 'pre_phase1',
                status: 'canceled',
              },
              'Pi review canceled',
            )
            return snapshot
          }
          logger.warn(
            {
              component: 'pi',
              event: 'pi.completion_gate_failed',
              phase: 'pre_phase1',
              reason: snapshot.reason,
              status: 'failed',
            },
            'Pi completion gate failed',
          )
          return { ok: false, reason: snapshot.reason }
        }

        const phase1Result = await runPiPhase({
          abortSignal: chainedInput.abortSignal,
          agentDir: resolvedAgentDir,
          bin: resolvedBin,
          logger,
          phaseLabel: 'phase1',
          prompt: chainedInput.phase1Prompt,
          timeoutMs,
          validateJson: false,
          workingDirectory: chainedInput.workingDirectory,
        })

        if (!phase1Result.ok) {
          return phase1Result
        }

        const phase2Result = await runPiPhase({
          abortSignal: chainedInput.abortSignal,
          agentDir: resolvedAgentDir,
          bin: resolvedBin,
          expectedDiffOutput: snapshot.output,
          inspection: chainedInput.inspection,
          logger,
          phaseLabel: 'phase2',
          prompt: chainedInput.phase2Prompt(phase1Result.output),
          timeoutMs,
          validateJson: true,
          workingDirectory: chainedInput.workingDirectory,
        })

        if (!phase2Result.ok) {
          return phase2Result
        }

        return parsePiReviewOutput({
          logger,
          output: phase2Result.output,
          startedAt,
          twoPhase: true,
          workingDirectory: chainedInput.workingDirectory,
        })
      } catch (error) {
        logger.error(
          {
            component: 'pi',
            error,
            event: 'pi.failed',
            reason: 'process_error',
            status: 'failed',
          },
          'Pi two-phase review failed',
        )
        return {
          ok: false,
          reason: 'Pi review process could not be started or parsed safely.',
        }
      }
    },
  }
}
