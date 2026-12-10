import { spawn } from 'node:child_process'
import type { RunCommandInput } from './types.js'

export function redactCommandOutput(text: string, redactions: string[]): string {
  let sanitized = text

  for (const redaction of redactions) {
    if (!redaction) {
      continue
    }

    sanitized = sanitized.split(redaction).join('***')
  }

  return sanitized.replace(/x-access-token:[^@]+@/g, 'x-access-token:***@')
}

export async function runCommand(input: RunCommandInput): Promise<string> {
  const commandLabel = `${input.bin} ${input.args[0] ?? ''}`.trim()
  if (input.abortSignal?.aborted) {
    throw new Error(`Command canceled: ${commandLabel}`)
  }

  const child = spawn(input.bin, input.args, {
    cwd: input.cwd,
    env: {
      ...process.env,
      ...input.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutChunks.push(chunk)
  })
  child.stderr.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk)
  })

  let cancelled = false
  let abortListener: (() => void) | undefined
  const killChild = () => {
    if (child.exitCode !== null) return
    child.kill('SIGTERM')
    const forceKill = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 2_000)
    forceKill.unref()
  }

  if (input.abortSignal) {
    abortListener = () => {
      cancelled = true
      killChild()
    }
    input.abortSignal.addEventListener('abort', abortListener, { once: true })
    if (input.abortSignal.aborted) {
      cancelled = true
      killChild()
    }
  }

  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    killChild()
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

  const stdout = Buffer.concat(stdoutChunks).toString('utf8')
  const stderr = redactCommandOutput(
    Buffer.concat(stderrChunks).toString('utf8').trim(),
    input.redactions ?? [],
  )

  if (cancelled) {
    throw new Error(`Command canceled: ${commandLabel}`)
  }

  if (timedOut) {
    throw new Error(`Command timed out: ${commandLabel}`)
  }

  if (exitCode !== 0) {
    throw new Error(stderr || `Command failed: ${commandLabel}`)
  }

  return stdout
}

export async function fetchRevision(input: {
  cwd: string
  gitBin: string
  remote: string
  revision: string
  fallbackRef: string
  localRef: string
  githubToken: string
  redactions: string[]
  timeoutMs: number
}): Promise<void> {
  const authorization = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${input.githubToken}`).toString('base64')}`
  const env = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: authorization,
  }
  const redactions = [...input.redactions, authorization, authorization.slice('AUTHORIZATION: basic '.length)]

  try {
    await runCommand({
      args: [
        'fetch',
        '--no-tags',
        input.remote,
        `+${input.revision}:${input.localRef}`,
      ],
      bin: input.gitBin,
      cwd: input.cwd,
      env,
      redactions,
      timeoutMs: input.timeoutMs,
    })
  } catch {
    await runCommand({
      args: [
        'fetch',
        '--no-tags',
        input.remote,
        `+refs/heads/${input.fallbackRef}:${input.localRef}`,
      ],
      bin: input.gitBin,
      cwd: input.cwd,
      env,
      redactions,
      timeoutMs: input.timeoutMs,
    })
  }

  const resolvedRevision = (
    await runCommand({
      args: ['rev-parse', input.localRef],
      bin: input.gitBin,
      cwd: input.cwd,
      redactions,
      timeoutMs: input.timeoutMs,
    })
  ).trim()

  if (resolvedRevision !== input.revision) {
    throw new Error(
      `Fetched ${input.localRef} at ${resolvedRevision}, expected ${input.revision}.`,
    )
  }
}
