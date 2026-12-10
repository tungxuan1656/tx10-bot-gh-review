import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { vi } from 'vitest'

import { createPiRunner } from '../src/review/pi.js'
import { buildInspectionCommand } from '../src/review/codex-completion.js'

const createdDirectories: string[] = []

export const piTestInspectionScope = {
  range: 'refs/codex-review/base...refs/codex-review/head',
  paths: ['src/app.ts'],
}
export const piTestDiffOutput = 'verified-diff\n'

export async function createPiTestWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-workspace-test-'))
  createdDirectories.push(dir)
  return dir
}

export async function cleanupPiTestArtifacts(): Promise<void> {
  await Promise.all(
    createdDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  )
}

export function buildPiEvents(items: unknown[]): string {
  return items.map((item) => JSON.stringify(item)).join('\n') + '\n'
}

export function buildSuccessfulPiStdout(input: {
  workingDirectory: string
  assistantText: string
  diffOutput?: string
  includeInspection?: boolean
  commandOverride?: string
}): string {
  const command =
    input.commandOverride ??
    buildInspectionCommand(input.workingDirectory, piTestInspectionScope).command
  const diffOutput = input.diffOutput ?? piTestDiffOutput
  const events: unknown[] = [
    {
      type: 'session',
      version: 3,
      id: 'sess-1',
      timestamp: '2026-12-10T00:00:00.000Z',
      cwd: input.workingDirectory,
    },
  ]

  if (input.includeInspection !== false) {
    events.push(
      {
        type: 'tool_execution_start',
        toolCallId: 'call_diff_1',
        toolName: 'bash',
        args: { command },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'call_diff_1',
        toolName: 'bash',
        result: {
          content: [{ type: 'text', text: diffOutput }],
          structuredContent: {
            output: diffOutput,
            truncated: false,
            exit_code: 0,
            wall_time_seconds: 0.1,
          },
        },
        isError: false,
        durationMs: 10,
      },
    )
  }

  events.push(
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: input.assistantText }],
        stopReason: 'stop',
      },
    },
    { type: 'agent_settled', aborted: false },
  )

  return buildPiEvents(events)
}

function createLoggerStub() {
  return {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  }
}

export function createPiTestRunner(input: {
  agentDir?: string
  bin: string
  timeoutMs?: number
}) {
  const logger = createLoggerStub()

  return {
    logger,
    runner: createPiRunner({
      bin: input.bin,
      logger: logger as never,
      ...(input.agentDir ? { agentDir: input.agentDir } : {}),
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    }),
  }
}

export async function createFakePiBinary(input: {
  workingDirectory: string
  assistantText?: string
  stdoutOverride?: string
}): Promise<{
  binPath: string
  capturePath: string
}> {
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'pi-runner-test-'))
  createdDirectories.push(tempDirectory)
  const capturePath = path.join(tempDirectory, 'capture.json')
  const binPath = path.join(tempDirectory, 'fake-pi.mjs')

  const defaultStdout =
    input.stdoutOverride ??
    buildSuccessfulPiStdout({
      workingDirectory: input.workingDirectory,
      assistantText:
        input.assistantText ??
        JSON.stringify({
          reviewStatus: 'complete',
          incompleteReason: '',
          summary: 'ok',
          changesOverview: '',
          score: 9,
          decision: 'approve',
          findings: [],
        }),
    })

  await writeFile(
    binPath,
    [
      '#!/usr/bin/env node',
      "import { writeFile } from 'node:fs/promises';",
      'const args = process.argv.slice(2);',
      'const stdin = await new Promise((resolve, reject) => {',
      '  const chunks = [];',
      "  process.stdin.on('data', (chunk) => chunks.push(chunk));",
      "  process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));",
      "  process.stdin.on('error', reject);",
      '});',
      'await writeFile(',
      `  ${JSON.stringify(capturePath)},`,
      '  JSON.stringify({',
      '    args,',
      '    cwd: process.cwd(),',
      '    stdin,',
      '    environment: Object.fromEntries(["GITHUB_TOKEN", "GITHUB_WEBHOOK_SECRET", "UNRELATED_SECRET", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "PI_CODING_AGENT_DIR", "PI_PACKAGE_DIR", "HOME", "PATH"].map((key) => [key, process.env[key]])),',
      '  }),',
      ');',
      `process.stdout.write(${JSON.stringify(defaultStdout)});`,
    ].join('\n'),
    'utf8',
  )
  await chmod(binPath, 0o755)

  return { binPath, capturePath }
}

export async function createSlowFakePiBinary(): Promise<string> {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), 'pi-runner-slow-test-'),
  )
  createdDirectories.push(tempDirectory)
  const binPath = path.join(tempDirectory, 'slow-fake-pi.mjs')

  await writeFile(
    binPath,
    [
      '#!/usr/bin/env node',
      'await new Promise((resolve) => setTimeout(resolve, 200));',
      "process.stdout.write('still running');",
    ].join('\n'),
    'utf8',
  )
  await chmod(binPath, 0o755)

  return binPath
}

export async function createFailingFakePiBinary(input: {
  stderr: string
  stdout?: string
}): Promise<string> {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), 'pi-runner-fail-test-'),
  )
  createdDirectories.push(tempDirectory)
  const binPath = path.join(tempDirectory, 'fail-fake-pi.mjs')

  await writeFile(
    binPath,
    [
      '#!/usr/bin/env node',
      `console.error(${JSON.stringify(input.stderr)})`,
      `process.stdout.write(${JSON.stringify(input.stdout ?? '')})`,
      'process.exit(1)',
    ].join('\n'),
    'utf8',
  )
  await chmod(binPath, 0o755)

  return binPath
}

export async function createAbortAwareFakePiBinary(): Promise<{
  binPath: string
  cancelPath: string
}> {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), 'pi-runner-cancel-test-'),
  )
  createdDirectories.push(tempDirectory)
  const cancelPath = path.join(tempDirectory, 'cancelled.txt')
  const binPath = path.join(tempDirectory, 'cancel-fake-pi.mjs')

  await writeFile(
    binPath,
    [
      '#!/usr/bin/env node',
      "import { writeFile } from 'node:fs/promises';",
      "process.on('SIGTERM', async () => {",
      `  await writeFile(${JSON.stringify(cancelPath)}, 'sigterm', 'utf8');`,
      '  process.exit(0);',
      '});',
      'await new Promise(() => {});',
    ].join('\n'),
    'utf8',
  )
  await chmod(binPath, 0o755)

  return { binPath, cancelPath }
}

export async function createTwoPhaseFakePiBinary(input: {
  workingDirectory: string
  phase1Stdout: string
  phase2Stdout: string
}): Promise<{
  binPath: string
  capturePath: string
}> {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), 'pi-runner-two-phase-test-'),
  )
  createdDirectories.push(tempDirectory)
  const capturePath = path.join(tempDirectory, 'capture.json')
  const binPath = path.join(tempDirectory, 'two-phase-fake-pi.mjs')

  await writeFile(
    binPath,
    [
      '#!/usr/bin/env node',
      "import { readFile, writeFile } from 'node:fs/promises';",
      'const args = process.argv.slice(2);',
      'const stdin = await new Promise((resolve, reject) => {',
      '  const chunks = [];',
      "  process.stdin.on('data', (chunk) => chunks.push(chunk));",
      "  process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));",
      "  process.stdin.on('error', reject);",
      '});',
      'let capture = [];',
      'try {',
      `  capture = JSON.parse(await readFile(${JSON.stringify(capturePath)}, 'utf8'));`,
      '} catch {}',
      'capture.push({ stdin, args, cwd: process.cwd() });',
      `await writeFile(${JSON.stringify(capturePath)}, JSON.stringify(capture), 'utf8');`,
      `process.stdout.write(capture.length === 1 ? ${JSON.stringify(input.phase1Stdout)} : ${JSON.stringify(input.phase2Stdout)});`,
    ].join('\n'),
    'utf8',
  )
  await chmod(binPath, 0o755)

  return { binPath, capturePath }
}

export async function readPiJsonFile<T>(filePath: string): Promise<T> {
  return JSON.parse(await readFile(filePath, 'utf8')) as T
}
