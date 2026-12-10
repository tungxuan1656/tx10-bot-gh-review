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
    expect(config.piBin).toBe('pi')
    expect(config.piAgentDir).toBeUndefined()
    expect(config.piTimeoutMs).toBe(900_000)
    expect(config.reviewApprovedLockEnabled).toBe(true)
    expect(config.reviewDiscussionCacheDir.length).toBeGreaterThan(0)
    expect(config.reviewDiscussionCacheTtlMs).toBeGreaterThan(0)
  })

  it('loads Pi runner configuration using Pi CLI defaults unless binary, agent dir, or timeout are overridden', () => {
    const defaultPiConfig = loadConfig({
      ...baseEnv,
      REVIEW_RUNNER: 'pi',
    })

    expect(defaultPiConfig.reviewRunner).toBe('pi')
    expect(defaultPiConfig.piBin).toBe('pi')
    expect(defaultPiConfig.piAgentDir).toBeUndefined()
    expect(defaultPiConfig.piTimeoutMs).toBe(900_000)

    const customPiConfig = loadConfig({
      ...baseEnv,
      REVIEW_RUNNER: 'pi',
      PI_BIN: '/opt/homebrew/bin/pi',
      PI_AGENT_DIR: '/tmp/pi-agent',
      PI_TIMEOUT_MS: '120000',
    })

    expect(customPiConfig.piBin).toBe('/opt/homebrew/bin/pi')
    expect(customPiConfig.piAgentDir).toBe('/tmp/pi-agent')
    expect(customPiConfig.piTimeoutMs).toBe(120_000)
  })
})
