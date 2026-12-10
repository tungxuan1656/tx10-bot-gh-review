import type { AppConfig, AppLogger } from '../types/app.js'
import { createCodexRunner } from './codex.js'
import { createPiRunner } from './pi.js'
import type { CodexRunner } from './types.js'

export function createReviewRunner(
  config: Pick<
    AppConfig,
    | 'reviewRunner'
    | 'codexBin'
    | 'codexModel'
    | 'codexTimeoutMs'
    | 'piBin'
    | 'piAgentDir'
    | 'piTimeoutMs'
  >,
  logger: AppLogger,
): CodexRunner {
  if (config.reviewRunner === 'pi') {
    return createPiRunner({
      bin: config.piBin,
      logger,
      ...(config.piAgentDir ? { agentDir: config.piAgentDir } : {}),
      timeoutMs: config.piTimeoutMs,
    })
  }

  return createCodexRunner({
    bin: config.codexBin,
    logger,
    ...(config.codexModel ? { model: config.codexModel } : {}),
    timeoutMs: config.codexTimeoutMs,
  })
}
