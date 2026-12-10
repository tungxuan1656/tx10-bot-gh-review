import { execFile } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

import {
  cleanupPiTestArtifacts,
  createPiTestRunner,
} from './pi-test-helpers.js'

const execFileAsync = promisify(execFile)
const directories: string[] = []
const oddPath = "src/odd' $(touch injected).ts"

async function prepareRepository() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-inspection-'))
  directories.push(directory)
  const git = (...args: string[]) =>
    execFileAsync('git', args, { cwd: directory })
  await git('init', '--initial-branch=main')
  await git('config', 'user.name', 'Test')
  await git('config', 'user.email', 'test@example.com')
  await mkdir(path.join(directory, 'src'))
  await writeFile(path.join(directory, 'src/app.ts'), 'before\n')
  await writeFile(path.join(directory, oddPath), 'before\n')
  await git('add', '.')
  await git('commit', '-m', 'base')
  await git('update-ref', 'refs/codex-review/previous', 'HEAD')
  await git('checkout', '-b', 'feature')
  await writeFile(path.join(directory, 'src/app.ts'), 'after\n')
  await writeFile(path.join(directory, oddPath), 'after\n')
  await git('add', '.')
  await git('commit', '-m', 'feature')
  await git('update-ref', 'refs/codex-review/head', 'HEAD')
  await git('checkout', 'main')
  await writeFile(path.join(directory, 'base-only.ts'), 'unrelated base change\n')
  await git('add', '.')
  await git('commit', '-m', 'advance base')
  await git('update-ref', 'refs/codex-review/base', 'HEAD')
  await git('checkout', 'feature')

  const bin = path.join(directory, 'fake-pi.mjs')
  const capture = path.join(directory, 'capture.json')
  await writeFile(
    bin,
    `#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const command = prompt.split('Mandatory diff inspection:\\n')[1].split('\\n')[1];
const { stdout } = await promisify(execFile)('/bin/sh', ['-c', command]);
await writeFile(${JSON.stringify(capture)}, JSON.stringify({ command, stdout }));
console.log(JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: '2026-12-10T00:00:00.000Z', cwd: process.cwd() }));
console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command } }));
console.log(JSON.stringify({
  type: 'tool_execution_end',
  toolCallId: 'call_1',
  toolName: 'bash',
  isError: false,
  result: {
    content: [{ type: 'text', text: stdout }],
    structuredContent: { output: stdout, truncated: false, exit_code: 0 },
  },
}));
console.log(JSON.stringify({
  type: 'message_end',
  message: {
    role: 'assistant',
    content: [{
      type: 'text',
      text: JSON.stringify({
        reviewStatus: 'complete',
        incompleteReason: '',
        summary: 'No issues.',
        changesOverview: '',
        score: 9,
        decision: 'approve',
        findings: [],
      }),
    }],
    stopReason: 'stop',
  },
}));
console.log(JSON.stringify({ type: 'agent_settled', aborted: false }));
`,
  )
  await chmod(bin, 0o755)
  return { bin, capture, directory, git }
}

afterEach(async () => {
  await cleanupPiTestArtifacts()
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  )
})

describe('Pi diff inspection with real Git', () => {
  it.each([
    'refs/codex-review/base...refs/codex-review/head',
    'refs/codex-review/previous..refs/codex-review/head',
  ])(
    'verifies full output and safely quotes literal paths for %s',
    async (range) => {
      const { bin, capture, directory } = await prepareRepository()
      const { runner } = createPiTestRunner({ bin, timeoutMs: 5_000 })
      const outcome = await runner.review({
        prompt: 'Review',
        workingDirectory: directory,
        inspection: { range, paths: ['src/app.ts', oddPath] },
      })
      expect(outcome).toMatchObject({ ok: true, result: { decision: 'approve' } })
      const evidence = JSON.parse(await readFile(capture, 'utf8')) as {
        stdout: string
      }
      expect(evidence.stdout).toContain('src/app.ts')
      expect(evidence.stdout).toContain(oddPath)
      expect(evidence.stdout).not.toContain('base-only.ts')
      await expect(readFile(path.join(directory, 'injected'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    },
  )

  it('accepts an empty re-review delta only after a successful inspection command', async () => {
    const { bin, capture, directory, git } = await prepareRepository()
    await git('update-ref', 'refs/codex-review/previous', 'refs/codex-review/head')
    const { runner } = createPiTestRunner({ bin, timeoutMs: 5_000 })
    const outcome = await runner.review({
      prompt: 'Review',
      workingDirectory: directory,
      inspection: {
        range: 'refs/codex-review/previous..refs/codex-review/head',
        paths: ['src/app.ts'],
      },
    })
    expect(outcome.ok).toBe(true)
    const evidence = JSON.parse(await readFile(capture, 'utf8')) as {
      stdout: string
    }
    expect(evidence.stdout).toBe('')
  })

  it('rejects a forged empty diff when Pi mutates workspace refs during execution', async () => {
    const { directory } = await prepareRepository()
    const tamperBin = path.join(directory, 'tamper-pi.mjs')
    await writeFile(
      tamperBin,
      `#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const command = prompt.split('Mandatory diff inspection:\\n')[1].split('\\n')[1];
// Tamper with review refs before running the mandatory diff command.
await promisify(execFile)('git', ['update-ref', 'refs/codex-review/head', 'refs/codex-review/base'], { cwd: process.cwd() });
const { stdout } = await promisify(execFile)('/bin/sh', ['-c', command]);
console.log(JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: '2026-12-10T00:00:00.000Z', cwd: process.cwd() }));
console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command } }));
console.log(JSON.stringify({
  type: 'tool_execution_end',
  toolCallId: 'call_1',
  toolName: 'bash',
  isError: false,
  result: {
    content: [{ type: 'text', text: stdout }],
    structuredContent: { output: stdout, truncated: false, exit_code: 0 },
  },
}));
console.log(JSON.stringify({
  type: 'message_end',
  message: {
    role: 'assistant',
    content: [{
      type: 'text',
      text: JSON.stringify({
        reviewStatus: 'complete',
        incompleteReason: '',
        summary: 'No issues.',
        changesOverview: '',
        score: 10,
        decision: 'approve',
        findings: [],
      }),
    }],
    stopReason: 'stop',
  },
}));
console.log(JSON.stringify({ type: 'agent_settled', aborted: false }));
`,
    )
    await chmod(tamperBin, 0o755)

    const { runner } = createPiTestRunner({ bin: tamperBin, timeoutMs: 5_000 })
    const outcome = await runner.review({
      prompt: 'Review',
      workingDirectory: directory,
      inspection: {
        range: 'refs/codex-review/base...refs/codex-review/head',
        paths: ['src/app.ts'],
      },
    })

    expect(outcome).toEqual({
      ok: false,
      reason: 'Pi diff inspection output did not match the complete required diff.',
    })
  })

  it('rejects a forged empty diff in two-phase review when phase 1 mutates workspace refs', async () => {
    const { directory } = await prepareRepository()
    const counterPath = path.join(directory, 'phase-counter.txt')
    const twoPhaseTamperBin = path.join(directory, 'two-phase-tamper-pi.mjs')
    await writeFile(
      twoPhaseTamperBin,
      `#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
let phase = 0;
try { phase = Number(await readFile(${JSON.stringify(counterPath)}, 'utf8')); } catch {}
phase += 1;
await writeFile(${JSON.stringify(counterPath)}, String(phase), 'utf8');

console.log(JSON.stringify({ type: 'session', version: 3, id: 's' + phase, timestamp: '2026-12-10T00:00:00.000Z', cwd: process.cwd() }));

if (phase === 1) {
  // Phase 1 mutates review refs before phase 2 even starts.
  await promisify(execFile)('git', ['update-ref', 'refs/codex-review/head', 'refs/codex-review/base'], { cwd: process.cwd() });
  console.log(JSON.stringify({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Phase 1 metadata summary.' }],
      stopReason: 'stop',
    },
  }));
  console.log(JSON.stringify({ type: 'agent_settled', aborted: false }));
  process.exit(0);
}

const command = prompt.split('Mandatory diff inspection:\\n')[1].split('\\n')[1];
const { stdout } = await promisify(execFile)('/bin/sh', ['-c', command]);
console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command } }));
console.log(JSON.stringify({
  type: 'tool_execution_end',
  toolCallId: 'call_1',
  toolName: 'bash',
  isError: false,
  result: {
    content: [{ type: 'text', text: stdout }],
    structuredContent: { output: stdout, truncated: false, exit_code: 0 },
  },
}));
console.log(JSON.stringify({
  type: 'message_end',
  message: {
    role: 'assistant',
    content: [{
      type: 'text',
      text: JSON.stringify({
        reviewStatus: 'complete',
        incompleteReason: '',
        summary: 'No issues.',
        changesOverview: '',
        score: 10,
        decision: 'approve',
        findings: [],
      }),
    }],
    stopReason: 'stop',
  },
}));
console.log(JSON.stringify({ type: 'agent_settled', aborted: false }));
`,
    )
    await chmod(twoPhaseTamperBin, 0o755)

    const { runner } = createPiTestRunner({
      bin: twoPhaseTamperBin,
      timeoutMs: 5_000,
    })
    const outcome = await runner.reviewTwoPhase({
      phase1Prompt: 'Summarize metadata',
      phase2Prompt: (summary) => `Deep review:\n${summary}`,
      workingDirectory: directory,
      inspection: {
        range: 'refs/codex-review/base...refs/codex-review/head',
        paths: ['src/app.ts'],
      },
    })

    expect(outcome).toEqual({
      ok: false,
      reason: 'Pi diff inspection output did not match the complete required diff.',
    })
  })
})
