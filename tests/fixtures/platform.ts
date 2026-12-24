/** Platform-specific paths for tests that exercise the real deployment resolver. */
import { join } from 'node:path'
import { rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { credentialHelper, prepareArgv, workerBin } from '../../src/infra/environment.ts'

export const windows = process.platform === 'win32'
export const exeName = (name: string): string => windows ? name + '.exe' : name
export const fakeCli = (dir: string, name: string): string => join(dir, exeName(name))
/** Only used when the subprocess itself is mocked; the resolver still checks the real filesystem. */
export const stubCli = (path: string): void => writeFileSync(path, '#!/bin/sh\n', { mode: 0o755 })
export const botConfig = (dir: string) => windows ? { configDir: join(dir, 'bot-config') } : {}
export const fixtureCredential = (dir: string, cli: string, provider = 'gh'): string =>
  credentialHelper(windows ? join(workerBin(dir), exeName(provider)) : cli)
export const prepareProgram = prepareArgv('')[0]

/** Compile a real native test process (not a .cmd or a shell script). */
export function nativeFixture(path: string, source: string): string {
  const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  const file = path + '.cs'
  writeFileSync(file, source)
  try { execFileSync(compiler, ['/nologo', '/target:exe', '/out:' + path, file], { windowsHide: true }) }
  finally { rmSync(file, { force: true }) }
  return path
}
