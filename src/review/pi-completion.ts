import { z } from 'zod'

import type { CodexInspection } from './types.js'
import { buildInspectionCommand, matchesInspectionCommand } from './codex-completion.js'
import { detectFailureHint } from './codex-output.js'
import { runCommand } from './workspace-git.js'

const piEventSchema = z.object({ type: z.string() }).passthrough()

const agentSettledSchema = z.object({
  type: z.literal('agent_settled'),
  aborted: z.boolean(),
})

const contentBlockSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
})

const assistantMessageEndSchema = z.object({
  type: z.literal('message_end'),
  message: z.object({
    role: z.literal('assistant'),
    content: z.array(contentBlockSchema),
    stopReason: z.string(),
    errorMessage: z.string().optional(),
  }),
})

const toolExecutionStartSchema = z.object({
  type: z.literal('tool_execution_start'),
  toolCallId: z.string().min(1),
  toolName: z.string(),
  args: z.object({
    command: z.string(),
  }),
})

const toolExecutionEndSchema = z.object({
  type: z.literal('tool_execution_end'),
  toolCallId: z.string().min(1),
  toolName: z.string(),
  isError: z.boolean(),
  result: z.object({
    content: z.array(contentBlockSchema).optional(),
    details: z
      .object({
        truncation: z
          .object({
            truncated: z.boolean().optional(),
          })
          .optional(),
      })
      .optional(),
    structuredContent: z
      .object({
        output: z.string(),
        truncated: z.boolean().optional(),
        exit_code: z.number().optional(),
      })
      .optional(),
  }),
})

export function detectPiFailureHint(output: string): string | undefined {
  const lower = output.toLowerCase()

  if (
    (lower.includes('model') &&
      (lower.includes('not found') ||
        lower.includes('not supported') ||
        lower.includes('no models matching'))) ||
    lower.includes('unknown provider')
  ) {
    return 'unsupported_model'
  }

  return detectFailureHint(output)
}

export type PiCompletionResult =
  | { ok: true; output: string }
  | { ok: false; reason: string; failureHint?: string }

export async function inspectPiCompletion(input: {
  stdout: string
  workingDirectory: string
  inspection?: CodexInspection
  timeoutMs: number
}): Promise<PiCompletionResult> {
  let events: z.infer<typeof piEventSchema>[]
  try {
    events = input.stdout
      .split('\n')
      .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        const parsed: unknown = JSON.parse(line)
        return piEventSchema.parse(parsed)
      })
  } catch {
    return {
      ok: false,
      reason: 'Pi emitted an invalid JSONL event stream.',
    }
  }

  const settledEvents = events.flatMap((event) => {
    if (event.type !== 'agent_settled') return []
    const parsed = agentSettledSchema.safeParse(event)
    return parsed.success ? [parsed.data] : []
  })

  if (settledEvents.length === 0) {
    return {
      ok: false,
      reason: 'Pi did not report a settled agent run.',
    }
  }

  if (settledEvents.some((event) => event.aborted)) {
    return {
      ok: false,
      reason: 'Pi reported an aborted agent run.',
    }
  }

  const assistantMessages = events.flatMap((event) => {
    if (event.type !== 'message_end') return []
    const parsed = assistantMessageEndSchema.safeParse(event)
    return parsed.success ? [parsed.data.message] : []
  })

  const finalAssistantMessage = assistantMessages.at(-1)
  if (!finalAssistantMessage) {
    return {
      ok: false,
      reason: 'Pi did not emit a final assistant message.',
    }
  }

  if (finalAssistantMessage.stopReason !== 'stop') {
    const errorMessage = finalAssistantMessage.errorMessage?.trim()
    const failureHint = errorMessage
      ? detectPiFailureHint(errorMessage)
      : undefined
    const reason =
      failureHint === 'unsupported_model'
        ? 'Pi rejected the default configured model. Check the default model and provider in your Pi CLI configuration.'
        : finalAssistantMessage.stopReason === 'length'
          ? 'Pi response was truncated at the model output token limit.'
          : errorMessage
            ? `Pi assistant turn failed (${finalAssistantMessage.stopReason}): ${errorMessage.slice(0, 500)}`
            : `Pi assistant turn did not complete cleanly (stopReason=${finalAssistantMessage.stopReason}).`

    return {
      ok: false,
      reason,
      ...(failureHint ? { failureHint } : {}),
    }
  }

  const output = finalAssistantMessage.content
    .flatMap((block) =>
      block.type === 'text' && typeof block.text === 'string'
        ? [block.text]
        : [],
    )
    .join('')
    .trim()

  if (output.length === 0) {
    return {
      ok: false,
      reason: 'Pi produced an empty final assistant message.',
    }
  }

  if (!input.inspection) {
    return { ok: true, output }
  }

  const required = buildInspectionCommand(
    input.workingDirectory,
    input.inspection,
  )
  const startedCommands = new Map<string, string>()
  const completedCommands: Array<{
    output: string
    truncated: boolean
  }> = []

  for (const event of events) {
    if (event.type === 'tool_execution_start') {
      const parsed = toolExecutionStartSchema.safeParse(event)
      if (parsed.success && parsed.data.toolName === 'bash') {
        startedCommands.set(parsed.data.toolCallId, parsed.data.args.command)
      }
      continue
    }

    if (event.type === 'tool_execution_end') {
      const parsed = toolExecutionEndSchema.safeParse(event)
      if (!parsed.success || parsed.data.toolName !== 'bash') {
        continue
      }

      const startedCommand = startedCommands.get(parsed.data.toolCallId)
      if (
        !startedCommand ||
        !matchesInspectionCommand(startedCommand, required.command)
      ) {
        continue
      }

      if (parsed.data.isError) {
        continue
      }

      const structured = parsed.data.result.structuredContent
      if (structured && structured.exit_code !== undefined && structured.exit_code !== 0) {
        continue
      }

      const textFallback = (parsed.data.result.content ?? [])
        .flatMap((block) =>
          block.type === 'text' && typeof block.text === 'string'
            ? [block.text]
            : [],
        )
        .join('')
      const capturedOutput = structured ? structured.output : textFallback
      const truncated = Boolean(
        structured?.truncated ||
          parsed.data.result.details?.truncation?.truncated,
      )

      completedCommands.push({
        output: capturedOutput,
        truncated,
      })
    }
  }

  if (completedCommands.length === 0) {
    return {
      ok: false,
      reason: 'Pi did not successfully execute the required diff inspection.',
    }
  }

  let expectedOutput: string
  try {
    expectedOutput = await runCommand({
      bin: required.bin,
      args: required.args,
      cwd: input.workingDirectory,
      timeoutMs: input.timeoutMs,
    })
  } catch {
    return {
      ok: false,
      reason: 'Independent Git diff verification failed.',
    }
  }

  if (
    !completedCommands.some(
      (command) => command.output.trimEnd() === expectedOutput.trimEnd(),
    )
  ) {
    const truncatedCommand = completedCommands.find((command) => command.truncated)
    if (truncatedCommand) {
      return {
        ok: false,
        reason: `Pi diff inspection output was truncated (expected ${Buffer.byteLength(expectedOutput, 'utf8')} bytes; received ${Buffer.byteLength(truncatedCommand.output, 'utf8')} bytes).`,
      }
    }

    return {
      ok: false,
      reason: 'Pi diff inspection output did not match the complete required diff.',
    }
  }

  return { ok: true, output }
}
