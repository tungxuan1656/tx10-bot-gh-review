import { accessSync, constants, statSync } from 'node:fs'
import path from 'node:path'

export function hasPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\')
}

export function sanitizePathEnv(envPath: string | undefined): string | undefined {
  if (!envPath) {
    return undefined
  }

  const absoluteEntries = envPath
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry))

  return absoluteEntries.length > 0
    ? absoluteEntries.join(path.delimiter)
    : undefined
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stats = statSync(candidate)
    if (!stats.isFile()) {
      return false
    }
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolves a configured CLI executable against the service's own working directory
 * or absolute PATH directories so changing cwd to an untrusted PR workspace can
 * never hijack execution.
 */
export function resolveTrustedExecutable(
  bin: string,
  options: { cwd?: string | undefined; envPath?: string | undefined } = {},
): string {
  const serviceCwd = options.cwd ?? process.cwd()

  if (hasPathSeparator(bin)) {
    return path.resolve(serviceCwd, bin)
  }

  const sanitizedPath = sanitizePathEnv(options.envPath ?? process.env.PATH)
  if (!sanitizedPath) {
    return bin
  }

  for (const directory of sanitizedPath.split(path.delimiter)) {
    const candidate = path.join(directory, bin)
    if (isExecutableFile(candidate)) {
      return candidate
    }
  }

  return bin
}

export function resolveTrustedDirectory(
  directory: string,
  cwd: string = process.cwd(),
): string {
  return path.resolve(cwd, directory)
}
