import { afterEach, describe, expect, it, vi } from 'vitest'

import { createReviewRunner } from '../src/review/runner.js'
import {
  cleanupPiTestArtifacts,
  createFakePiBinary,
  createPiTestWorkspace,
  piTestDiffOutput,
  piTestInspectionScope,
  readPiJsonFile,
} from './pi-test-helpers.js'
import {
  cleanupCodexTestArtifacts,
  createFakeCodexBinary,
  readJsonFile,
  testInspectionScope,
} from './codex-test-helpers.js'

vi.mock('../src/review/workspace-git.js', () => ({
  runCommand: vi.fn(() => Promise.resolve(piTestDiffOutput)),
}))

function createLoggerStub() {
  return {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  }
}

afterEach(async () => {
  await cleanupPiTestArtifacts()
  await cleanupCodexTestArtifacts()
})

describe('createReviewRunner', () => {
  it('selects Pi runner when reviewRunner is pi', async () => {
    const workingDirectory = await createPiTestWorkspace()
    const { binPath, capturePath } = await createFakePiBinary({
      workingDirectory,
    })

    const runner = createReviewRunner(
      {
        reviewRunner: 'pi',
        codexBin: 'codex',
        codexModel: undefined,
        codexTimeoutMs: 5_000,
        piBin: binPath,
        piAgentDir: '/tmp/pi-agent',
        piTimeoutMs: 5_000,
      },
      createLoggerStub(),
    )

    const outcome = await runner.review({
      prompt: 'Review via Pi',
      inspection: piTestInspectionScope,
      workingDirectory,
    })

    expect(outcome).toMatchObject({ ok: true, result: { decision: 'approve' } })
    const capture = await readPiJsonFile<{ args: string[] }>(capturePath)
    expect(capture.args).toContain('--mode')
    expect(capture.args).toContain('json')
    expect(capture.args).toContain('--agent-dir')
    expect(capture.args).toContain('/tmp/pi-agent')
  })

  it('selects Codex runner when reviewRunner is codex', async () => {
    const { binPath, capturePath } = await createFakeCodexBinary()

    const runner = createReviewRunner(
      {
        reviewRunner: 'codex',
        codexBin: binPath,
        codexModel: undefined,
        codexTimeoutMs: 5_000,
        piBin: 'pi',
        piAgentDir: undefined,
        piTimeoutMs: 5_000,
      },
      createLoggerStub(),
    )

    const outcome = await runner.review({
      prompt: 'Review via Codex',
      inspection: testInspectionScope,
      workingDirectory: '/tmp/pr-workspace',
    })

    expect(outcome).toMatchObject({ ok: true, result: { decision: 'approve' } })
    const capture = await readJsonFile<{ args: string[] }>(capturePath)
    expect(capture.args).toContain('exec')
  })
})
