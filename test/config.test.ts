import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { loadConfig } from '../src/config.js'

const baseEnv = {
  NODE_ENV: 'test',
  PORT: '43191',
  GITHUB_TOKEN: 'ghp_test_token',
  GITHUB_BOT_LOGIN: 'review-bot',
  GITHUB_WEBHOOK_SECRET: 'secret',
  CODEX_BIN: 'codex',
  LOG_LEVEL: 'info',
  LOG_PRETTY: 'auto',
} satisfies NodeJS.ProcessEnv

describe('loadConfig', () => {
  it('uses the Codex CLI model configuration unless explicitly overridden', () => {
    expect(loadConfig(baseEnv).codexModel).toBeUndefined()
    expect(loadConfig({ ...baseEnv, CODEX_MODEL: 'configured-model' }).codexModel)
      .toBe('configured-model')
  })

  it('loads the required GitHub machine-user settings', () => {
    const config = loadConfig(baseEnv)

    expect(config.githubToken).toBe('ghp_test_token')
    expect(config.githubBotLogin).toBe('review-bot')
    expect(config.reviewRunner).toBe('codex')
    expect(config.piBin.length).toBeGreaterThan(0)
    expect(config.piAgentDir).toBeUndefined()
    expect(config.piTimeoutMs).toBe(900_000)
    expect(config.reviewApprovedLockEnabled).toBe(true)
    expect(config.reviewDiscussionCacheDir.length).toBeGreaterThan(0)
    expect(config.reviewDiscussionCacheTtlMs).toBeGreaterThan(0)
  })

  it('loads Pi runner configuration and resolves relative PI_BIN and PI_AGENT_DIR at startup', () => {
    const defaultPiConfig = loadConfig({
      ...baseEnv,
      PATH: '/nonexistent-absolute-bin',
      REVIEW_RUNNER: 'pi',
    })

    expect(defaultPiConfig.reviewRunner).toBe('pi')
    expect(defaultPiConfig.piBin).toBe('pi')
    expect(defaultPiConfig.piAgentDir).toBeUndefined()
    expect(defaultPiConfig.piTimeoutMs).toBe(900_000)

    const relativePiConfig = loadConfig({
      ...baseEnv,
      REVIEW_RUNNER: 'pi',
      PI_BIN: './bin/custom-pi',
      PI_AGENT_DIR: './local-pi-agent',
      PI_TIMEOUT_MS: '120000',
    })

    expect(relativePiConfig.piBin).toBe(path.resolve('./bin/custom-pi'))
    expect(relativePiConfig.piAgentDir).toBe(path.resolve('./local-pi-agent'))
    expect(relativePiConfig.piTimeoutMs).toBe(120_000)
  })
})
