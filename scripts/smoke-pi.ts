import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { createPiRunner } from '../src/review/pi.js'
import {
  isSupportedPiVersion,
  PI_MIN_VERSION,
} from '../src/review/pi-completion.js'
import {
  resolveTrustedDirectory,
  resolveTrustedExecutable,
} from '../src/review/pi-paths.js'
import type { AppLogger } from '../src/types/app.js'

const execFileAsync = promisify(execFile)

function createConsoleLogger(): AppLogger {
  return {
    debug: () => undefined,
    info: (obj, msg) => console.log(msg ?? '', obj),
    warn: (obj, msg) => console.warn(msg ?? '', obj),
    error: (obj, msg) => console.error(msg ?? '', obj),
  }
}

async function main(): Promise<void> {
  const piBin = resolveTrustedExecutable(process.env.PI_BIN ?? 'pi')
  const piAgentDir = process.env.PI_AGENT_DIR
    ? resolveTrustedDirectory(process.env.PI_AGENT_DIR)
    : undefined
  const timeoutMs = Number(process.env.PI_TIMEOUT_MS ?? '120000')

  const { stdout: versionStdout } = await execFileAsync(piBin, ['--version'], {
    timeout: 15_000,
  })
  const version = versionStdout.trim()
  console.log(`Detected Pi CLI (${piBin}): ${version}`)

  if (!isSupportedPiVersion(version)) {
    throw new Error(
      `Unsupported Pi CLI version "${version}". Require Pi CLI >= ${PI_MIN_VERSION} (agent_settled.aborted support).`,
    )
  }

  const workspace = await mkdtemp(path.join(os.tmpdir(), 'pi-smoke-workspace-'))
  try {
    const git = (...args: string[]) =>
      execFileAsync('git', args, { cwd: workspace })
    await git('init', '--initial-branch=main')
    await git('config', 'user.name', 'Smoke Test')
    await git('config', 'user.email', 'smoke@example.com')
    await mkdir(path.join(workspace, 'src'), { recursive: true })
    await writeFile(
      path.join(workspace, 'src/math.ts'),
      'export function add(a: number, b: number): number {\n  return a + b\n}\n',
    )
    await git('add', '.')
    await git('commit', '-m', 'base')
    await git('update-ref', 'refs/codex-review/base', 'HEAD')

    await writeFile(
      path.join(workspace, 'src/math.ts'),
      'export function add(a: number, b: number): number {\n  return a + b\n}\n\nexport function multiply(a: number, b: number): number {\n  return a * b\n}\n',
    )
    await git('add', '.')
    await git('commit', '-m', 'add multiply')
    await git('update-ref', 'refs/codex-review/head', 'HEAD')

    const runner = createPiRunner({
      bin: piBin,
      logger: createConsoleLogger(),
      timeoutMs,
      ...(piAgentDir ? { agentDir: piAgentDir } : {}),
    })

    const outcome = await runner.review({
      prompt: [
        'You are running a smoke test for the GitHub PR review bot.',
        'Run the mandatory diff inspection bash command below and return a valid complete JSON review.',
        'Set reviewStatus="complete", incompleteReason="", summary="Smoke test diff reviewed.", changesOverview="", score=9, decision="approve", findings=[].',
      ].join('\n'),
      inspection: {
        range: 'refs/codex-review/base...refs/codex-review/head',
        paths: ['src/math.ts'],
      },
      workingDirectory: workspace,
    })

    if (!outcome.ok) {
      throw new Error(`Real Pi smoke test failed: ${outcome.reason}`)
    }

    console.log('Real Pi smoke test passed:', outcome.result)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
