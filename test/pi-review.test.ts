import { access, mkdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { runCommand } from '../src/review/workspace-git.js'

import {
  buildSuccessfulPiStdout,
  cleanupPiTestArtifacts,
  createAbortAwareFakePiBinary,
  createFailingFakePiBinary,
  createFakePiBinary,
  createPiTestRunner,
  createPiTestWorkspace,
  createSlowFakePiBinary,
  createTwoPhaseFakePiBinary,
  piTestDiffOutput,
  piTestInspectionScope,
  readPiJsonFile,
} from './pi-test-helpers.js'

vi.mock('../src/review/workspace-git.js', () => ({
  runCommand: vi.fn(() => Promise.resolve(piTestDiffOutput)),
}))

afterEach(async () => {
  vi.unstubAllEnvs()
  await cleanupPiTestArtifacts()
})

describe('createPiRunner', () => {
  it('defaults to a 15 minute timeout budget and uses Pi default model and installed user extensions', async () => {
    const workingDirectory = await createPiTestWorkspace()
    const { binPath, capturePath } = await createFakePiBinary({
      workingDirectory,
    })
    const { logger, runner } = createPiTestRunner({
      bin: binPath,
    })

    const outcome = await runner.review({
      prompt: 'Review this diff',
      inspection: piTestInspectionScope,
      workingDirectory,
    })

    expect(outcome).toEqual({
      ok: true,
      result: {
        summary: 'ok',
        changesOverview: '',
        score: 9,
        decision: 'approve',
        findings: [],
      },
    })

    expect(logger.debug).toHaveBeenCalledWith(
      expect.objectContaining({
        component: 'pi',
        event: 'pi.started',
        timeoutMs: 900_000,
      }),
      'Pi review started',
    )

    const capture = await readPiJsonFile<{
      args: string[]
      cwd: string
      stdin: string
    }>(capturePath)

    expect(capture.cwd).toBe(await realpath(workingDirectory))
    expect(capture.args).toEqual([
      '--mode',
      'json',
      '--no-session',
      '--no-context-files',
      '--no-approve',
      '--exclude-tools',
      'edit,write',
    ])
    expect(capture.args).not.toContain('--no-extensions')
    expect(capture.args).not.toContain('--no-mcp')
    expect(capture.args).not.toContain('--model')
    expect(capture.args).not.toContain('--provider')
    expect(capture.args).not.toContain('--thinking')
    expect(capture.stdin).toContain('Review this diff')
    expect(capture.stdin).toContain('Mandatory diff inspection:')
    expect(capture.stdin).toContain('Full output: <path>')
    expect(capture.stdin).toContain('Strict JSON output requirement:')
  })

  it('resolves relative agentDir against service startup cwd rather than PR workspace cwd', async () => {
    const workingDirectory = await createPiTestWorkspace()
    const { binPath, capturePath } = await createFakePiBinary({
      workingDirectory,
    })
    const { runner } = createPiTestRunner({
      agentDir: './custom-pi-agent',
      bin: binPath,
      timeoutMs: 5_000,
    })

    expect(
      await runner.review({
        prompt: 'Review this diff',
        inspection: piTestInspectionScope,
        workingDirectory,
      }),
    ).toMatchObject({ ok: true })

    const capture = await readPiJsonFile<{ args: string[] }>(capturePath)
    expect(capture.args).toContain('--agent-dir')
    expect(capture.args).toContain(path.resolve('./custom-pi-agent'))
  })

  it('resolves relative PI_CODING_AGENT_DIR and PI_PACKAGE_DIR, strips relative PATH entries, and does not inherit secrets', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'github-secret-sentinel')
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'webhook-secret-sentinel')
    vi.stubEnv('UNRELATED_SECRET', 'unrelated-secret-sentinel')
    vi.stubEnv('OPENAI_API_KEY', 'openai-auth-sentinel')
    vi.stubEnv('ANTHROPIC_API_KEY', 'anthropic-auth-sentinel')
    vi.stubEnv('PI_CODING_AGENT_DIR', './relative-pi-agent')
    vi.stubEnv('PI_PACKAGE_DIR', './relative-pi-package')
    vi.stubEnv('PATH', `.${path.delimiter}${path.delimiter}relative/bin${path.delimiter}${process.env.PATH ?? '/usr/bin'}`)

    const workingDirectory = await createPiTestWorkspace()
    const { binPath, capturePath } = await createFakePiBinary({
      workingDirectory,
    })
    const { runner } = createPiTestRunner({ bin: binPath, timeoutMs: 5_000 })

    expect(
      await runner.review({
        prompt: 'Review this diff',
        inspection: piTestInspectionScope,
        workingDirectory,
      }),
    ).toMatchObject({ ok: true })

    const capture = await readPiJsonFile<{
      environment: Record<string, string>
    }>(capturePath)
    expect(capture.environment).not.toHaveProperty('GITHUB_TOKEN')
    expect(capture.environment).not.toHaveProperty('GITHUB_WEBHOOK_SECRET')
    expect(capture.environment).not.toHaveProperty('UNRELATED_SECRET')
    expect(capture.environment.OPENAI_API_KEY).toBe('openai-auth-sentinel')
    expect(capture.environment.ANTHROPIC_API_KEY).toBe(
      'anthropic-auth-sentinel',
    )
    expect(capture.environment.PI_CODING_AGENT_DIR).toBe(
      path.resolve('./relative-pi-agent'),
    )
    expect(capture.environment.PI_PACKAGE_DIR).toBe(
      path.resolve('./relative-pi-package'),
    )
    expect(capture.environment.HOME).toBe(process.env.HOME)
    const childPathEntries = (capture.environment.PATH ?? '').split(path.delimiter)
    expect(childPathEntries.every((entry) => path.isAbsolute(entry))).toBe(true)
    expect(childPathEntries).not.toContain('.')
    expect(childPathEntries).not.toContain('relative/bin')
    expect(runCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        env: {
          PATH: expect.not.stringContaining('relative/bin') as string,
        },
      }),
    )
  })

  it('chains phase 1 markdown summary into phase 2 and loads trusted workspace skills only in phase 2', async () => {
    const workingDirectory = await createPiTestWorkspace()
    const skillsDir = path.join(workingDirectory, '.agents', 'skills')
    await mkdir(skillsDir, { recursive: true })

    const { binPath, capturePath } = await createTwoPhaseFakePiBinary({
      workingDirectory,
      phase1Stdout: buildSuccessfulPiStdout({
        workingDirectory,
        assistantText: '## Summary\nAdds Pi adapter.',
        includeInspection: false,
      }),
      phase2Stdout: buildSuccessfulPiStdout({
        workingDirectory,
        assistantText: JSON.stringify({
          reviewStatus: 'complete',
          incompleteReason: '',
          summary: 'Looks good.',
          changesOverview: 'Added Pi runner.',
          score: 9,
          decision: 'approve',
          findings: [],
        }),
      }),
    })

    const { runner } = createPiTestRunner({ bin: binPath, timeoutMs: 5_000 })
    const outcome = await runner.reviewTwoPhase({
      phase1Prompt: 'Summarize pr-info.yaml',
      phase2Prompt: (phase1Summary) => `Deep review using:\n${phase1Summary}`,
      inspection: piTestInspectionScope,
      workingDirectory,
    })

    expect(outcome).toEqual({
      ok: true,
      result: {
        summary: 'Looks good.',
        changesOverview: 'Added Pi runner.',
        score: 9,
        decision: 'approve',
        findings: [],
      },
    })

    const capture = await readPiJsonFile<
      Array<{ args: string[]; stdin: string }>
    >(capturePath)
    expect(capture).toHaveLength(2)
    expect(capture[0]?.args).not.toContain('--skill')
    expect(capture[0]?.stdin).toContain('Summarize pr-info.yaml')
    expect(capture[0]?.stdin).not.toContain('Mandatory diff inspection:')
    expect(capture[1]?.args).toContain('--skill')
    expect(capture[1]?.args).toContain(skillsDir)
    expect(capture[1]?.stdin).toContain('Adds Pi adapter.')
    expect(capture[1]?.stdin).toContain('Mandatory diff inspection:')
  })

  it('times out using the configured timeout', async () => {
    const workingDirectory = await createPiTestWorkspace()
    const binPath = await createSlowFakePiBinary()
    const { logger, runner } = createPiTestRunner({
      bin: binPath,
      timeoutMs: 50,
    })

    const outcome = await runner.review({
      prompt: 'Review this diff',
      inspection: piTestInspectionScope,
      workingDirectory,
    })

    expect(outcome).toEqual({
      ok: false,
      reason: 'Pi timed out after 50ms.',
    })
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        component: 'pi',
        event: 'pi.failed',
        reason: 'timeout',
        timeoutMs: 50,
      }),
      'Pi review failed',
    )
  })

  it('cancels the Pi process when abort signal is triggered', async () => {
    const workingDirectory = await createPiTestWorkspace()
    const { binPath, cancelPath } = await createAbortAwareFakePiBinary()
    const { logger, runner } = createPiTestRunner({
      bin: binPath,
      timeoutMs: 5_000,
    })
    const controller = new AbortController()

    const reviewPromise = runner.review({
      abortSignal: controller.signal,
      prompt: 'Review this diff',
      inspection: piTestInspectionScope,
      workingDirectory,
    })

    await Promise.resolve()
    controller.abort()
    const outcome = await reviewPromise

    expect(outcome).toEqual({
      ok: false,
      reason: 'Pi review canceled.',
      cancelled: true,
    })
    try {
      expect(await readFile(cancelPath, 'utf8')).toBe('sigterm')
    } catch {
      expect(outcome).toMatchObject({ cancelled: true, ok: false })
    }
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        component: 'pi',
        event: 'pi.canceled',
        status: 'canceled',
      }),
      'Pi review canceled',
    )
  })

  it('aborts before spawning Pi when canceled during pre-spawn Git diff capture', async () => {
    const workingDirectory = await createPiTestWorkspace()
    const { binPath, capturePath } = await createFakePiBinary({
      workingDirectory,
    })
    const { logger, runner } = createPiTestRunner({
      bin: binPath,
      timeoutMs: 5_000,
    })
    const controller = new AbortController()

    vi.mocked(runCommand).mockImplementationOnce((input) => {
      expect(input.abortSignal).toBe(controller.signal)
      controller.abort()
      return Promise.resolve(piTestDiffOutput)
    })

    const outcome = await runner.review({
      abortSignal: controller.signal,
      prompt: 'Review this diff',
      inspection: piTestInspectionScope,
      workingDirectory,
    })

    expect(outcome).toEqual({
      ok: false,
      reason: 'Pi review canceled.',
      cancelled: true,
    })
    await expect(access(capturePath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        component: 'pi',
        event: 'pi.canceled',
        status: 'canceled',
      }),
      'Pi review canceled',
    )
  })

  it('returns non-zero exit failures and logs rate-limit failure hints', async () => {
    const workingDirectory = await createPiTestWorkspace()
    const rateLimitBin = await createFailingFakePiBinary({
      stderr: 'Error: 429 rate limit exceeded',
    })
    const { logger: rateLogger, runner: rateRunner } = createPiTestRunner({
      bin: rateLimitBin,
      timeoutMs: 5_000,
    })

    expect(
      await rateRunner.review({
        prompt: 'Review this diff',
        inspection: piTestInspectionScope,
        workingDirectory,
      }),
    ).toEqual({
      ok: false,
      reason: 'Pi returned a non-zero exit code.',
    })
    expect(rateLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'pi.failed',
        failureHint: 'possible_rate_limited',
        reason: 'non_zero_exit',
      }),
      'Pi review failed',
    )
  })

  it('detects unsupported model errors on non-zero exit', async () => {
    const workingDirectory = await createPiTestWorkspace()
    const badModelBin = await createFailingFakePiBinary({
      stderr: 'Model "bad-model" not found.',
    })
    const { runner: badModelRunner } = createPiTestRunner({
      bin: badModelBin,
      timeoutMs: 5_000,
    })

    expect(
      await badModelRunner.review({
        prompt: 'Review this diff',
        inspection: piTestInspectionScope,
        workingDirectory,
      }),
    ).toEqual({
      ok: false,
      reason:
        'Pi rejected the default configured model. Check the default model and provider in your Pi CLI configuration.',
    })
  })

  it('accepts fenced JSON output from single-phase review', async () => {
    const workingDirectory = await createPiTestWorkspace()
    const fencedBin = await createFakePiBinary({
      workingDirectory,
      assistantText: [
        '```json',
        JSON.stringify({
          reviewStatus: 'complete',
          incompleteReason: '',
          summary: 'ok',
          changesOverview: '',
          score: 8,
          decision: 'approve',
          findings: [],
        }),
        '```',
      ].join('\n'),
    })
    const { runner: fencedRunner } = createPiTestRunner({
      bin: fencedBin.binPath,
      timeoutMs: 5_000,
    })
    expect(
      await fencedRunner.review({
        prompt: 'Review this diff',
        inspection: piTestInspectionScope,
        workingDirectory,
      }),
    ).toMatchObject({ ok: true, result: { decision: 'approve', score: 8 } })
  })

  it('rejects schema-invalid or non-JSON responses', async () => {
    const workingDirectory = await createPiTestWorkspace()
    const proseBin = await createFakePiBinary({
      workingDirectory,
      assistantText: 'Here is my review: looks great!',
    })
    const { logger: proseLogger, runner: proseRunner } = createPiTestRunner({
      bin: proseBin.binPath,
      timeoutMs: 5_000,
    })
    expect(
      await proseRunner.review({
        prompt: 'Review this diff',
        inspection: piTestInspectionScope,
        workingDirectory,
      }),
    ).toEqual({
      ok: false,
      reason: 'Pi returned JSON that did not match the review schema.',
    })
    expect(proseLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'pi.failed',
        reason: 'invalid_json',
      }),
      'Pi review failed',
    )
  })

  it('fails closed without spawning when bare PI_BIN cannot be resolved from absolute PATH entries', async () => {
    vi.stubEnv('PATH', '')
    const workingDirectory = await createPiTestWorkspace()
    const { logger, runner } = createPiTestRunner({
      bin: 'nonexistent-pi-binary-for-test',
      timeoutMs: 5_000,
    })

    const outcome = await runner.review({
      prompt: 'Review this diff',
      inspection: piTestInspectionScope,
      workingDirectory,
    })

    expect(outcome).toEqual({
      ok: false,
      reason: 'Pi executable could not be resolved to an absolute path.',
    })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'pi.failed',
        reason: 'unresolved_binary',
      }),
      'Pi review failed',
    )
  })
})
