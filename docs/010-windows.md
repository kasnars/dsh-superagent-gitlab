# Native Windows (10/11, experimental until the Windows CI checks pass)

This guide runs the bundle natively, not under WSL or Git Bash. Use a dedicated Windows user for an agent that can modify repositories. These are account-selection guardrails, not an OS sandbox. Give the agent only the permissions it needs.

## Install and profiles

Install native Git for Windows, `glab.exe`, Node.js 24.24+ (the pinned DSH also has its own Node engine requirement), pnpm and Python 3.8+. Ensure `powershell.exe` (Windows PowerShell 5.1) and .NET Framework 4.x's C# compiler are installed. The compiler is used only to build small local .exe wrappers; no administrator privileges or tmux are required.

In PowerShell, from the project checkout:

```powershell
npm install -g @deepseek-ai/dsh@0.3.0-rc.4
pnpm install --frozen-lockfile
pnpm build
dsh --version
# Fresh profile ONLY; do not overwrite an existing profile:
dsh superagent --from-default-profile web --dump-config > $null
dsh plugin --profile superagent add "link:$($PWD.Path)"
```

Configure the same profile patch and GitLab Source as in [deployment](006-deployment.md) and [GitLab](009-gitlab.md). Use absolute drive or UNC paths, with forward slashes or single-quoted YAML strings. Set `stateDir` to a dedicated Windows directory, not the old Unix state directory. Use a directory under the dedicated user’s profile with private inherited Windows ACLs; POSIX chmod modes do not enforce access control on Windows. The Execution ticket directory accepts both drive-qualified and UNC paths.

## Separate bot configuration

Use the official native executables (not `.cmd`, `.bat` or shell wrappers). On Windows the source's new **Bot configuration directory** field is required. It corresponds to `GLAB_CONFIG_DIR` for GitLab, `GH_CONFIG_DIR` for GitHub and `LARKSUITE_CLI_CONFIG_DIR` for Feishu. Sign in with a dedicated account, not a personal token. Protect the config directory with Windows ACLs; don't store tokens in the code, settings, logs or shell history.

For GitLab (replace the example host and directory):

```powershell
$env:GLAB_CONFIG_DIR = Join-Path $env:LOCALAPPDATA 'dsh-superagent\glab-bot'
New-Item -ItemType Directory -Force $env:GLAB_CONFIG_DIR | Out-Null
glab auth login --hostname gitlab.example.com --insecure-storage
glab api user
(Get-Command glab.exe).Source
$env:GLAB_CONFIG_DIR
```

Enter the absolute exe path, the printed config directory, base URL, project path, and optional absolute CA certificate path in Settings → Sources → GitLab. For custom-port HTTP, sign in with separate `--hostname`, `--api-host hostname:port`, and `--api-protocol http`. Prefer HTTPS and the proper private CA if available; do not disable certificate verification.

The native launcher uses the configured executable and environment, forwards argv without a command shell, and makes the isolated Git credential helper use that same launcher. The helper works with Git for Windows. In GitHub mode authenticate the bot under its own GH_CONFIG_DIR, and for Feishu configure a separate bot-only directory as in [deployment](006-deployment.md).

## Start and stop (no tmux)

```powershell
python scripts/dsh-superagent start
python scripts/dsh-superagent status
python scripts/dsh-superagent stop
python scripts/dsh-superagent restart
```

The controller starts a hidden Windows console supervisor, detects the correct DSH profile via WMI/CIM, and asks only its own supervised service to shut down via Ctrl+C. It refuses to stop an externally launched service; stop that service in its original terminal. A timeout leaves the process alone (no forced kill). The existing exit codes, per-profile lock, log and intentional stop behavior remain. npm's dsh.cmd is only used to locate its declared JavaScript entry point, which is launched through node.exe without cmd.exe.

## Prepare command

On native Windows, Execution → Prepare runs under Windows PowerShell. Replace POSIX syntax with PowerShell; preserve explicit nonzero exit propagation. Use a local clone of an approved dummy repository first.

```powershell
$ErrorActionPreference = 'Stop'
$url = "$env:DSH_SUPERAGENT_GITLAB_BASE_URL/$env:DSH_SUPERAGENT_GITLAB_PROJECT.git"
$ref = $env:DSH_SUPERAGENT_GITLAB_PR_HEAD
if (-not $ref) { $ref = 'HEAD' }
$ticketRef = "refs/dsh-superagent/$env:DSH_SUPERAGENT_TICKET"
git -C 'C:/src/widgets' fetch --no-tags $url "${ref}:$ticketRef"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
git -C 'C:/src/widgets' worktree add -b "agent/$env:DSH_SUPERAGENT_NAME" $env:DSH_SUPERAGENT_DIR $ticketRef
exit $LASTEXITCODE
```

## Verification before enabling real GitLab

Run `pnpm check` for type checking, the full test suite, and the build. Native Windows cases use real executables, mocked API responses, spaces in paths, a local fake service, and no GitLab account. Platform-specific POSIX shell/tmux and permission-mode cases run only on POSIX; native Windows equivalents exercise the Windows execution paths. Then verify a throwaway project end to end: setup identity, issue polling, worktree preparation, commit/push/MR and restart. A passing build or mocked test is not proof of live GitLab connectivity or DSH worker compatibility.
