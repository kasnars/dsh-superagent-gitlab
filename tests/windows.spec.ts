import { ExecutorConfigSchema } from '../src/policy.ts'
import { createServer } from 'node:net'
import { execFile } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { executable, gitlabCliEnvironment, resolveGitlabDeployment } from '../src/deployment.ts'
import { prepareArgv, writeEnvironment, workerBin, workerGitConfig } from '../src/infra/environment.ts'
import { isWindowsShim, windowsShimSource, writeWindowsShim } from '../src/infra/windows-shim.ts'
import { testDeployment, testMachine } from './fixtures/deployment.ts'

const exec = promisify(execFile)
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'DSH bot space ')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

it('keeps the custom-port host, certificate and explicit account configuration distinct', () => {
  expect(gitlabCliEnvironment('http://gitlab.example.test:90', 'C:\\CA cert.pem', 'C:\\bot dir')).toEqual({
    GITLAB_HOST: 'gitlab.example.test', GITLAB_API_HOST: 'gitlab.example.test:90', GLAB_API_PROTOCOL: 'http',
    GLAB_CA_CERT: 'C:\\CA cert.pem', SSL_CERT_FILE: 'C:\\CA cert.pem', GLAB_CONFIG_DIR: 'C:\\bot dir',
  })
})
it('encodes native PowerShell prepare without losing quotes and leaves POSIX behavior unchanged', () => {
  const command = 'git -C "C:/用户 目录" status; exit $LASTEXITCODE'
  const argv = prepareArgv(command, 'win32')
  expect(argv.slice(0, -1)).toEqual(['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
  expect(Buffer.from(argv.at(-1)!, 'base64').toString('utf16le')).toBe(command)
  expect(prepareArgv(command, 'linux')).toEqual(['sh', '-c', command])
})
it('accepts absolute Windows and POSIX execution roots but refuses relative paths', () => {
  for (const directory of ['C:/work tree', 'D:\\work', '\\\\server\\share\\work', '/srv/work', '']) {
    expect(ExecutorConfigSchema.parse({ directory }).directory).toBe(directory)
  }
  for (const directory of ['relative', 'C:relative', '..\\work', '~\\work']) {
    expect(() => ExecutorConfigSchema.parse({ directory })).toThrow('An absolute path')
  }
  for (const name of ['GH.EXE', 'git.exe', 'glab.com', 'LARK-CLI']) {
    expect(() => ExecutorConfigSchema.parse({ blockedCommands: [name] })).toThrow('cannot be blocked')
  }
})
describe.skipIf(process.platform !== 'win32')('native Windows', () => {
  it('resolves a native executable by command name, including in quoted paths', () => {
    const file = join(dir, 'glab.exe')
    copyFileSync(process.execPath, file)
    expect(executable('glab', '"' + dir + '"')).toBe(file)
    expect(executable(file, '')).toBe(file)
    expect(() => executable('relative\\glab', dir)).toThrow('absolute path')
  }, 30000)
  it('requires a dedicated config directory and passes the endpoint as argv, not a shell command', async () => {
    const cli = process.execPath
    const machine = testMachine({ stateDir: dir })
    const common = { baseUrl: 'http://gitlab.example.test:90', project: 'acme/widgets', cli }
    await expect(resolveGitlabDeployment(machine, common, async () => '{}')).rejects.toThrow('dedicated bot configuration')
    const configDir = join(dir, 'bot credentials')
    const resolved = await resolveGitlabDeployment(machine, { ...common, configDir }, async (args, env) => {
      expect(args[0]).toBe(cli)
      expect(env).toMatchObject({ GLAB_CONFIG_DIR: configDir, GITLAB_API_HOST: 'gitlab.example.test:90', GLAB_API_PROTOCOL: 'http' })
      return args.at(-1) === 'user' ? '{"id":7,"username":"test-bot"}' : '{"id":42,"path_with_namespace":"acme/widgets","web_url":"http://gitlab.example.test:90/acme/widgets","permissions":{"project_access":{"access_level":30}}}'
    })
    expect(resolved.gitlab?.configDir).toBe(configDir)
  })
  it('builds a genuine executable forwarding spaces, quotes, Unicode, special characters and configured env without a shell', async () => {
    const shim = join(dir, 'probe.exe')
    const source = windowsShimSource(process.execPath, { GLAB_CONFIG_DIR: join(dir, 'cfg') }, '', dir)
    await writeWindowsShim(shim, source)
    expect(await isWindowsShim(shim)).toBe(true)
    const values = ['', 'a b', 'a"b', 'x\\', '中文', '& | %PATH% !']
    const { stdout } = await exec(shim, ['-e', 'console.log(JSON.stringify([process.env.GLAB_CONFIG_DIR,process.argv.slice(1)]))', '--', ...values])
    expect(JSON.parse(stdout)).toEqual([join(dir, 'cfg'), values])
    await writeWindowsShim(shim, source) // same shim is reusable; no rewrite while in use
  }, 60000)
  it('installs glab/gh guardrails and configures Git to use the native shim', async () => {
    const base = testDeployment({ stateDir: dir, feishu: undefined })
    const dep = { ...base, provider: 'gitlab' as const, gitlab: {
      baseUrl: 'https://gitlab.example.test', host: 'gitlab.example.test', project: 'acme/widgets', projectId: 1,
      webUrl: 'https://gitlab.example.test/acme/widgets', cli: process.execPath, login: 'bot', email: 'bot@example.test',
      noreply: 'bot@example.test', configDir: join(dir, 'config'),
    } }
    await writeEnvironment(dep, ['personal'])
    const glab = join(workerBin(dir), 'glab.exe')
    expect(await isWindowsShim(glab)).toBe(true)
    await expect(exec(join(workerBin(dir), 'gh.exe'), ['anything'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('gh is unavailable') })
    await expect(exec(join(workerBin(dir), 'personal.exe'), [])).rejects.toMatchObject({ code: 1 })
    const config = readFileSync(workerGitConfig(dir), 'utf8')
    expect(config).toContain(glab.replaceAll('\\', '/'))
    const { stdout } = await exec('git', ['config', '--file', workerGitConfig(dir), '--get', 'credential.https://gitlab.example.test.helper'])
    expect(stdout).toContain(glab.replaceAll('\\', '/'))
    await writeEnvironment(dep, [])
  }, 90000)
  it('starts, detects, and gracefully stops a native supervised service without tmux', async () => {
    const scripts = join(dir, 'scripts')
    const bin = join(dir, 'bin')
    const pkg = join(bin, 'node_modules', '@deepseek-ai', 'dsh', 'lib')
    mkdirSync(scripts); mkdirSync(pkg, { recursive: true })
    copyFileSync(join(import.meta.dirname, '..', 'scripts', 'dsh-superagent'), join(scripts, 'dsh-superagent'))
    writeFileSync(join(bin, 'dsh.cmd'), '@exit /b 99') // controller must NOT execute the batch file
    const listener = createServer()
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('missing port')
    const port = address.port
    await new Promise<void>(resolve => listener.close(() => resolve()))
    writeFileSync(join(pkg, 'bin.js'), `const http = require('node:http'); const service = http.createServer((_req,res)=>res.end(JSON.stringify({health:{runtime:{state:'ready'}},setup:{}}))); service.listen(${port}, '127.0.0.1'); process.on('SIGINT',()=>service.close(()=>process.exit(0))); setInterval(()=>{},1000).unref();`)
    const args = [join(scripts, 'dsh-superagent'), '--profile', 'dsh-windows-test-' + process.pid, '--url', 'http://127.0.0.1:' + port, '--timeout', '30', '--stop-timeout', '20']
    const env = { ...process.env, PATH: bin + delimiter + process.env.PATH }
    const run = (action: string) => exec('python', [...args, action], { env, timeout: 60000 })
    try {
      const started = await run('start')
      expect(started.stdout).toContain('Log:')
      expect((await run('status')).stdout).toContain('"ready"')
      const stopped = await run('stop')
      expect(stopped.stdout).toContain('stopped')
      await expect(run('status')).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"manually_stopped": true') })
    } finally { await run('stop').catch(() => {}) }
  }, 120000)
  it('refuses to overwrite a foreign command', async () => {
    mkdirSync(workerBin(dir))
    writeFileSync(join(workerBin(dir), 'foreign.exe'), 'not a shim')
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow('was not written')
  })
})
