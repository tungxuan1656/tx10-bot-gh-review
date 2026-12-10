import { access } from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'

import type { AppLogger } from '../types/app.js'
import type { CodexInspection } from './types.js'
import { buildInspectionCommand } from './codex-completion.js'
import {
  stripJsonFences,
  summarizeOutput,
  summarizeOutputTail,
} from './codex-output.js'
import {
  captureIndependentGitDiff,
  detectPiFailureHint,
  inspectPiCompletion,
} from './pi-completion.js'
import {
  resolveTrustedDirectory,
  sanitizePathEnv,
} from './pi-paths.js'
import { shellQuotePath } from './prompt.js'

export type PiPhaseResult =
  | { ok: true; output: string }
  | { ok: false; reason: string; cancelled?: boolean }

const allowedPiEnvironmentKeys = [
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SystemRoot',
  'WINDIR',
  'PATHEXT',
  'PI_CACHE_RETENTION',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT_ID',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'DEEPSEEK_API_KEY',
  'CEREBRAS_API_KEY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
] as const

async function resolveTrustedSkillsDirectory(
  workingDirectory: string,
  phaseLabel: string,
): Promise<string | undefined> {
  if (phaseLabel !== 'phase2') {
    return undefined
  }

  const skillsDirectory = path.join(workingDirectory, '.agents', 'skills')
  try {
    await access(skillsDirectory)
    return skillsDirectory
  } catch {
    return undefined
  }
}

export async function runPiPhase(input: {
  abortSignal: AbortSignal | undefined
  agentDir: string | undefined
  bin: string
  expectedDiffOutput?: string
  inspection?: CodexInspection
  logger: AppLogger
  phaseLabel: string
  prompt: string
  timeoutMs: number
  validateJson: boolean
  workingDirectory: string
}): Promise<PiPhaseResult> {
  if (input.abortSignal?.aborted) {
    return { ok: false, reason: 'Pi review canceled.', cancelled: true }
  }

  if (!path.isAbsolute(input.bin)) {
    input.logger.warn(
      {
        component: 'pi',
        event: 'pi.failed',
        phase: input.phaseLabel,
        reason: 'unresolved_binary',
        status: 'failed',
      },
      'Pi review failed',
    )
    return {
      ok: false,
      reason: 'Pi executable could not be resolved to an absolute path.',
    }
  }

  if (input.agentDir && !path.isAbsolute(input.agentDir)) {
    throw new Error(
      'PI_AGENT_DIR must be resolved to an absolute path before execution.',
    )
  }

  if (input.validateJson && !input.inspection) {
    throw new Error('JSON review requires a diff inspection scope.')
  }

  const startedAt = Date.now()
  const inspection =
    input.validateJson && input.inspection
      ? buildInspectionCommand(input.workingDirectory, input.inspection)
      : null

  // Capture the ground-truth diff before spawning Pi when not already captured
  // by an outer multi-phase review.
  let expectedDiffOutput = input.expectedDiffOutput
  if (
    input.validateJson &&
    input.inspection &&
    expectedDiffOutput === undefined
  ) {
    const snapshot = await captureIndependentGitDiff({
      abortSignal: input.abortSignal,
      workingDirectory: input.workingDirectory,
      inspection: input.inspection,
      timeoutMs: input.timeoutMs,
    })
    if (!snapshot.ok) {
      if (snapshot.cancelled) {
        input.logger.info(
          {
            component: 'pi',
            durationMs: Date.now() - startedAt,
            event: 'pi.canceled',
            phase: input.phaseLabel,
            status: 'canceled',
          },
          'Pi review canceled',
        )
        return snapshot
      }
      input.logger.warn(
        {
          component: 'pi',
          event: 'pi.completion_gate_failed',
          phase: input.phaseLabel,
          reason: snapshot.reason,
          status: 'failed',
        },
        'Pi completion gate failed',
      )
      return { ok: false, reason: snapshot.reason }
    }
    expectedDiffOutput = snapshot.output
  }

  const prompt = [
    input.prompt,
    '',
    'Tool usage instructions for every inspection call, including skills, discussion, and surrounding file context:',
    'Use the read tool to read workspace files (such as pr-info.yaml, pr-review-comments.md, and .agents/skills/*) in bounded sections as needed.',
    'If a bash command output is truncated and includes a "Full output: <path>" temp file, read the remaining sections of that file with the read tool or inspect individual files before concluding. Never treat partial output as complete context.',
    ...(inspection
      ? [
          '',
          `For all Git inspection commands, including the earlier examples, use this executable: ${shellQuotePath(inspection.bin)}.`,
          `For repository searches, prefer ${shellQuotePath(inspection.bin)} grep -n -I -E <pattern> refs/codex-review/head -- <paths>. Exit code 1 means no matches, not a tool failure.`,
          '',
          'Mandatory diff inspection:',
          'Run this exact command as a standalone bash tool call, without pipes, redirects, prefixes, or modifications:',
          inspection.command,
          'Read its entire output (if the bash tool truncates displayed text and writes a full output file, read the missing parts with the read tool). Report reviewStatus "incomplete" rather than "approve" if required diff content remains unavailable.',
        ]
      : []),
    ...(input.validateJson
      ? [
          '',
          'Strict JSON output requirement:',
          'Your final assistant response MUST be a single raw JSON object matching the required schema (including reviewStatus, incompleteReason, summary, changesOverview, score, decision, findings) with no surrounding prose or markdown code fences.',
        ]
      : []),
  ].join('\n')

  const trustedSkillsDir = await resolveTrustedSkillsDirectory(
    input.workingDirectory,
    input.phaseLabel,
  )

  if (input.abortSignal?.aborted) {
    input.logger.info(
      {
        component: 'pi',
        durationMs: Date.now() - startedAt,
        event: 'pi.canceled',
        phase: input.phaseLabel,
        status: 'canceled',
      },
      'Pi review canceled',
    )
    return { ok: false, reason: 'Pi review canceled.', cancelled: true }
  }

  const args = [
    '--mode',
    'json',
    '--no-session',
    '--no-context-files',
    '--no-approve',
    '--exclude-tools',
    'edit,write',
    ...(trustedSkillsDir ? ['--skill', trustedSkillsDir] : []),
    ...(input.agentDir ? ['--agent-dir', input.agentDir] : []),
  ]

  const sanitizedPath = sanitizePathEnv(process.env.PATH) ?? '/usr/bin:/bin'
  const resolvedPiCodingAgentDir = process.env.PI_CODING_AGENT_DIR?.trim()
    ? resolveTrustedDirectory(process.env.PI_CODING_AGENT_DIR)
    : undefined
  const resolvedPiPackageDir = process.env.PI_PACKAGE_DIR?.trim()
    ? resolveTrustedDirectory(process.env.PI_PACKAGE_DIR)
    : undefined
  const childEnv: Record<string, string> = {
    ...Object.fromEntries(
      allowedPiEnvironmentKeys.flatMap((key) =>
        process.env[key] === undefined ? [] : [[key, process.env[key]]],
      ),
    ),
    PATH: sanitizedPath,
    ...(resolvedPiCodingAgentDir
      ? { PI_CODING_AGENT_DIR: resolvedPiCodingAgentDir }
      : {}),
    ...(resolvedPiPackageDir ? { PI_PACKAGE_DIR: resolvedPiPackageDir } : {}),
  }

  input.logger.debug(
    {
      component: 'pi',
      event: 'pi.phase_started',
      phase: input.phaseLabel,
      promptChars: input.prompt.length,
      status: 'started',
      validateJson: input.validateJson,
      workingDirectory: input.workingDirectory,
    },
    'Pi phase started',
  )

  const child = spawn(input.bin, args, {
    cwd: input.workingDirectory,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv,
  })

  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  let cancelled = false
  let abortListener: (() => void) | undefined
  let stdinWriteError: unknown

  const killChildProcess = () => {
    if (child.exitCode !== null) return
    cancelled = true
    child.kill('SIGTERM')
    const forceKillTimeout = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 2_000)
    forceKillTimeout.unref()
  }

  if (input.abortSignal) {
    abortListener = () => killChildProcess()
    input.abortSignal.addEventListener('abort', abortListener, { once: true })
    if (input.abortSignal.aborted) killChildProcess()
  }

  child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
  child.stdin.on('error', (error: unknown) => {
    stdinWriteError = error
  })
  try {
    child.stdin.end(prompt)
  } catch (error) {
    stdinWriteError = error
  }

  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    killChildProcess()
  }, input.timeoutMs)

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  }).finally(() => {
    clearTimeout(timeout)
    if (input.abortSignal && abortListener) {
      input.abortSignal.removeEventListener('abort', abortListener)
    }
  })

  const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
  const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim()

  if (stdinWriteError && !timedOut && !cancelled) {
    const message =
      stdinWriteError instanceof Error
        ? stdinWriteError.message
        : typeof stdinWriteError === 'string'
          ? stdinWriteError
          : (() => {
              try {
                return JSON.stringify(stdinWriteError) ?? 'Unknown stdin write error'
              } catch {
                return 'Unknown stdin write error'
              }
            })()

    input.logger.warn(
      {
        component: 'pi',
        durationMs: Date.now() - startedAt,
        event: 'pi.stdin_write_failed',
        message,
        phase: input.phaseLabel,
        reason: 'stdin_write_failed',
        status: 'failed',
      },
      'Pi stdin write failed',
    )
  }

  if (timedOut) {
    input.logger.error(
      {
        component: 'pi',
        durationMs: Date.now() - startedAt,
        event: 'pi.failed',
        phase: input.phaseLabel,
        reason: 'timeout',
        stderrBytes: Buffer.byteLength(stderr, 'utf8'),
        stderrPreview: summarizeOutput(stderr),
        stdoutBytes: Buffer.byteLength(stdout, 'utf8'),
        stdoutPreview: summarizeOutput(stdout),
        status: 'failed',
        timeoutMs: input.timeoutMs,
      },
      'Pi review failed',
    )
    return { ok: false, reason: `Pi timed out after ${input.timeoutMs}ms.` }
  }

  if (cancelled) {
    input.logger.info(
      {
        component: 'pi',
        durationMs: Date.now() - startedAt,
        event: 'pi.canceled',
        phase: input.phaseLabel,
        status: 'canceled',
      },
      'Pi review canceled',
    )
    return { ok: false, reason: 'Pi review canceled.', cancelled: true }
  }

  if (exitCode !== 0) {
    const failureHint = detectPiFailureHint(`${stderr}\n${stdout}`)

    input.logger.warn(
      {
        component: 'pi',
        durationMs: Date.now() - startedAt,
        event: 'pi.failed',
        exitCode,
        failureHint,
        phase: input.phaseLabel,
        promptChars: input.prompt.length,
        reason: 'non_zero_exit',
        status: 'failed',
        stderrBytes: Buffer.byteLength(stderr, 'utf8'),
        stderrPreview: summarizeOutput(stderr),
        stderrTailPreview: summarizeOutputTail(stderr),
        stdoutBytes: Buffer.byteLength(stdout, 'utf8'),
        stdoutPreview: summarizeOutput(stdout),
        stdoutTailPreview: summarizeOutputTail(stdout),
      },
      'Pi review failed',
    )

    return {
      ok: false,
      reason:
        failureHint === 'unsupported_model'
          ? 'Pi rejected the default configured model. Check the default model and provider in your Pi CLI configuration.'
          : 'Pi returned a non-zero exit code.',
    }
  }

  const completion = inspectPiCompletion({
    stdout,
    workingDirectory: input.workingDirectory,
    ...(input.validateJson && input.inspection
      ? {
          inspection: input.inspection,
          ...(expectedDiffOutput !== undefined
            ? { expectedDiffOutput }
            : {}),
        }
      : {}),
  })

  if (!completion.ok) {
    input.logger.warn(
      {
        component: 'pi',
        event: 'pi.completion_gate_failed',
        ...(completion.failureHint ? { failureHint: completion.failureHint } : {}),
        phase: input.phaseLabel,
        reason: completion.reason,
        status: 'failed',
      },
      'Pi completion gate failed',
    )
    return { ok: false, reason: completion.reason }
  }

  const rawOutput = input.validateJson
    ? stripJsonFences(completion.output)
    : completion.output

  input.logger.info(
    {
      component: 'pi',
      durationMs: Date.now() - startedAt,
      event: 'pi.phase_completed',
      outputChars: rawOutput.length,
      phase: input.phaseLabel,
      status: 'completed',
    },
    'Pi phase completed',
  )

  return { ok: true, output: rawOutput }
}
