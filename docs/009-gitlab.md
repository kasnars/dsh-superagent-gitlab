# 009 GitLab

The prototype originally acts on one GitHub repository. This fork adds a self-hosted **GitLab** Source for one GitLab project. GitHub remains the default; the GitLab Source is disabled until enabled and configured.

## What it supports

- Polls a GitLab project's **Issues**, **Merge Requests**, **notes**, **diff discussions** and **Pipelines** through REST API v4 using `glab api`.
- Maps them into Triggers on `gitlab:issue:<iid>`, `gitlab:mr:<iid>` and `gitlab:ci:<branch>` Threads and replies with idempotent notes on the originating Issue, Merge Request or diff discussion.
- Merge Request lifecycle: merged/closed MRs end bound or source tickets through the normal Engine path, and non-GitLab conversations get an idempotent close/merge notice.
- Pipeline CI: polls the default branch pipeline when `observeCi` is on, and polls the pipeline of each open ticket's Merge Request; emits triggers only when failing jobs change after a baseline, and shows a CI fact on the Thread.
- Issue and MR reads maintain separate cursors. A failed request leaves that stream at its previous cursor for retry. Comment pages are read through the last page.
- Only an explicit successful pipeline clears a recorded failure. A canceled, skipped, or pending pipeline updates the displayed state without sending a recovery notification.
- Uses the configured `baseUrl`, project path, commit email and optional custom CA certificate. `glab` is driven with separate `GITLAB_HOST` (hostname only, the config entry name), `GITLAB_API_HOST` (host:port used for API requests), `GLAB_API_PROTOCOL` (`http`/`https`) and optional `GLAB_CA_CERT`; `GITLAB_HOST=host:port` alone makes glab miss its stored credentials and default to HTTPS, so custom HTTP/port instances need the separate variables.
- The **glab** CLI wrapper runs as a dedicated bot account (Project Access Token or service account PAT). `gh` is replaced by a failing shim in GitLab installations so workers do not silently use a personal GitHub account.
- Workers get a `glab` shim with `GITLAB_HOST`/`GITLAB_API_HOST`/`GLAB_API_PROTOCOL`, git credentials for the GitLab host (`<wrapper> auth git-credential`), SSH-to-HTTPS rewrites, a `gitlab/…` orchestrator_read resource for conversations and pipeline jobs, and a bundled `dsh-superagent-gitlab` skill registered only on a GitLab deployment.
- Prompt text is provider-neutral (gh on GitHub, glab on GitLab; PR/MR, review comment/diff discussion, CI/Pipeline); the shared prompt maps GitHub terms to GitLab terms when the host is GitLab.
- Setup verifies `glab api user` and the project's push access before activating the deployment.

## Enable and configure

For native Windows, use `docs/010-windows.md` instead of the shell wrapper and prepare examples below.

1. Install `glab`, authenticate a dedicated bot account against your instance and wrap it with an isolated config directory:

```sh
mkdir -p -m 700 ~/.config/dsh-superagent/glab-bot
# HTTPS instance on the default port:
GLAB_CONFIG_DIR=~/.config/dsh-superagent/glab-bot glab auth login \
  --hostname gitlab.example.com --stdin --insecure-storage <<< "$GITLAB_BOT_TOKEN"
# Internal HTTP instance / custom port (hostname without port; port/protocol given separately):
# GLAB_CONFIG_DIR=~/.config/dsh-superagent/glab-bot glab auth login \
#   --hostname 10.0.0.10 --api-host 10.0.0.10:90 --api-protocol http --stdin --insecure-storage <<< "$GITLAB_BOT_TOKEN"
chmod 600 ~/.config/dsh-superagent/glab-bot/config.yml
cat > ~/.local/bin/glab-bot <<'SH'
#!/bin/sh
GLAB_CONFIG_DIR="$HOME/.config/dsh-superagent/glab-bot"
export GLAB_CONFIG_DIR
# Do not set GITLAB_HOST/GITLAB_API_HOST here: dsh-superagent passes the configured host, API port, protocol and CA.
# Enable update checks off in the wrapper if the instance is offline: GLAB_CHECK_UPDATE=false; export GLAB_CHECK_UPDATE
exec /opt/homebrew/bin/glab "$@"
SH
chmod 700 ~/.local/bin/glab-bot
```

   Use `--hostname <hostname>` (no port) and `--api-host <hostname>[:port]` + `--api-protocol http|https` when signing in: glab's config entry is keyed by hostname, while `GITLAB_HOST=host:port` makes glab miss the stored credentials and default to HTTPS. `--insecure-storage` keeps the dedicated bot token inside the isolated `GLAB_CONFIG_DIR` rather than the shared macOS Keychain. For an internal HTTPS instance with a private CA, put its certificate at an absolute path, set `caCert` in Source settings (dsh-superagent passes `GLAB_CA_CERT` to setup, API calls and the worker shim), and optionally pass `GLAB_CA_CERT` to `glab auth login`.

2. In the profile's `cordis.patch.yml`, enable the GitLab plugin (the bundle inserts it disabled):

```yaml
- id: dsh-superagent-gitlab
  name: dsh-superagent/gitlab-watch
  disabled: false
```

3. In **Settings → Sources → GitLab**, fill in:

   - **GitLab base URL**: `https://gitlab.example.com` or an internal `http://10.0.0.10:90` (root only, no path)
   - **Project**: `group/project` or `group/subgroup/project`
   - **Agent GitLab CLI**: absolute path to the wrapper, e.g. `/Users/me/.local/bin/glab-bot`
   - **Commit email** (optional), **Custom CA certificate path** (optional)
   - switches for receiving new Issues, Merge Requests, comments, and default-branch Pipeline CI

4. Save; saving runs the account and project-push check and restarts dsh-superagent with GitLab as the active deployment. Disable GitHub and enable GitLab in Sources if both are present; an enabled GitLab source with account fields takes priority. Disabling that source retains its fields and restores GitHub selection.

## Bot permissions

Create a dedicated bot account or Project Access Token with scope `api` + `write_repository` (add `read_repository` if needed). Developer role is enough for branches, pushes, Merge Requests and notes; add Maintainer only if the agent must merge. Never use a personal account token. Do not commit tokens into the repository or settings; keep them in the wrapper or its isolated `GLAB_CONFIG_DIR`.

## Scope and file map

- `src/deployment.ts`: `GitlabAccountsSchema`, `resolveGitlabDeployment`; fills `provider: 'gitlab'`
- `src/infra/commands.ts`: `glabRaw`, `glabApi`, `glabPages`, restricted to the configured project
- `src/infra/environment.ts`: `glab` shim, failing `gh` shim in GitLab mode, GitLab credential helper and host rewrites
- `src/sources/gitlab.ts`, `gitlab-trigger.ts`, `gitlab-channel.ts`, `gitlab-read.ts`, `gitlab-pull.ts`: Source kind, mapping, notes/diff replies, context/resources, CI, MR lifecycle, terminal notices
- `src/app/resources.ts`: `gitlab/…` resources for worker context
- `src/app/prompts.ts`, `src/app/context.ts`, `src/app/sessions.ts`, `skills/dsh-superagent-gitlab/SKILL.md`: provider-neutral prompt wording and conditional GitLab skill
- `src/app/setup.ts`: selects GitLab when the source is enabled and any of `baseUrl`, `project`, `cli` is filled

## Prepare command for GitLab tickets

The Execution **prepare** command must check out from your GitLab project using the environment variables, since the GitHub example in `docs/006-deployment.md` uses GitHub's variables. For example, a local mirror clone at `/srv/widgets` can be updated and a worktree created with:

```sh
GITLAB_URL="$DSH_SUPERAGENT_GITLAB_BASE_URL/$DSH_SUPERAGENT_GITLAB_PROJECT.git"
GITLAB_REF="${DSH_SUPERAGENT_GITLAB_PR_HEAD:-HEAD}"
git -C /srv/widgets fetch --no-tags "$GITLAB_URL" "$GITLAB_REF:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
git -C /srv/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
```

The worker's git uses the credential helper configured for the GitLab host, so the checkout command needs no token. `DSH_SUPERAGENT_GITLAB_PR_HEAD` is `refs/merge-requests/<number>/head` for an MR-origin ticket and empty otherwise, so the `HEAD` fallback covers Issue-origin tickets (adjust the base branch as needed). `glab` is available inside the worker for creating Merge Requests (`glab mr create --source-branch "agent/$DSH_SUPERAGENT_NAME" --target-branch main --fill --yes`).
