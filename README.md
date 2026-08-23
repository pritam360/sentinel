# Sentinel — Intelligent PR Reviewer

Sentinel is a GitHub Action that reviews pull requests automatically with OpenAI's Codex capabilities. It combines the pull request diff with repository-aware context and prior review patterns, then posts an actionable review directly on the pull request.

The result is faster, more consistent review feedback: Sentinel helps teams catch likely bugs, regressions, security concerns, and missing tests before human reviewers spend time rediscovering them.

## Overview

Pull-request review is often slowed down by missing repository context and repeated classes of defects. Sentinel analyzes every qualifying PR, grounds its assessment in the changed files and optional Greptile context, and remembers useful historical patterns through an optional Claude-Mem-compatible service.

Sentinel uses the OpenAI Responses API for its model call and returns structured findings so reviews stay concise and predictable. See the [official OpenAI documentation](https://platform.openai.com/overview?height=3448) for API setup details.

## Features

- Automatic PR reviews using Codex capabilities through the OpenAI API
- Repository context from Greptile to inform findings with project conventions and relevant modules
- Optional learning history through Claude-Mem-compatible memory storage
- Native GitHub integration that creates or updates one PR comment automatically
- Works with any GitHub repository that can use GitHub Actions and has the required secrets
- Structured severity, file, line, explanation, and suggested-fix output
- Safe failure behavior: optional context or memory failures do not stop the PR review

## How It Works

1. A pull request is opened, synchronized, reopened, or marked ready for review.
2. GitHub Actions starts Sentinel and supplies the repository token and configured secrets.
3. Sentinel fetches the PR file list and patches from GitHub.
4. Greptile optionally provides concise context about relevant repository code and conventions.
5. Sentinel retrieves prior review patterns from the optional Claude-Mem-compatible service.
6. OpenAI analyzes the changed code, context, and history, returning structured findings.
7. Sentinel posts (or updates) a single review comment on the PR and stores the outcome for future reviews.

## Architecture

| Component | Responsibility |
| --- | --- |
| Codex / OpenAI | Analyzes the PR diff and returns structured review findings. |
| Greptile | Supplies optional codebase context for more grounded reviews. |
| Claude-Mem | Stores and retrieves optional cross-PR patterns through a reachable memory API. |
| GitHub Actions | Triggers the review, supplies secrets, and posts the resulting PR comment. |

## Installation

### Add to Your Repo

Create `.github/workflows/review.yml` in the repository you want Sentinel to review:

```yaml
name: Sentinel pull request review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: write
  issues: write

jobs:
  sentinel:
    # Avoid exposing secrets to pull requests from forks.
    if: github.event.pull_request.draft == false && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 8
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          persist-credentials: false
      - name: Run Sentinel
        uses: pritam360/sentinel@main
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
          greptile-api-key: ${{ secrets.GREPTILE_API_KEY }}
          claude-mem-api-url: ${{ secrets.CLAUDE_MEM_API_URL }}
          claude-mem-api-key: ${{ secrets.CLAUDE_MEM_API_KEY }}
```

For this repository itself, the workflow can use the local action path (`uses: ./`) instead of `pritam360/sentinel@main`.

### Required Secrets

Add these repository secrets in **Settings → Secrets and variables → Actions**:

| Secret | Purpose |
| --- | --- |
| `OPENAI_API_KEY` | Authenticates Sentinel's OpenAI API request. |
| `GREPTILE_API_KEY` | Authenticates optional Greptile codebase-context requests. |

`GITHUB_TOKEN` is provided automatically by GitHub Actions. The workflow must grant it `pull-requests: write`, `issues: write`, and `contents: read` permissions.

### Optional Memory Configuration

| Secret | Purpose |
| --- | --- |
| `CLAUDE_MEM_API_URL` | Base URL of a Claude-Mem-compatible service exposing `POST /retrieve` and `POST /store`. |
| `CLAUDE_MEM_API_KEY` | Optional bearer token for that service. |

GitHub-hosted runners cannot access a Claude-Mem process installed only on a developer laptop. Run a reachable memory service or use a self-hosted runner if you want persistent learning; otherwise Sentinel continues normally without memory.

## Usage

1. Push a branch and open a pull request.
2. Sentinel runs automatically when the PR is opened or updated.
3. Open the **Checks** tab to view the Action run.
4. Read the **Sentinel review** comment on the PR. On later pushes to the same PR, Sentinel updates that comment rather than creating noise.

For example:

```bash
git switch -c fix/session-validation
# make and commit your change
git push origin fix/session-validation
# Open a pull request in GitHub. Sentinel runs automatically.
```

## Example Output

<!-- sentinel-pr-review -->

## Sentinel review

The new session path is clear, but one error path can leave a request unauthenticated and the change lacks a regression test for an expired token.

### HIGH — `src/auth/session.js:42`

`verifyToken` catches validation failures but continues with the previously assigned user object. A malformed or expired token can therefore be treated as authenticated.

**Suggested fix:** Return immediately from the catch block (or rethrow the error) before any authenticated code path runs.

### MEDIUM — `src/auth/session.test.js`

There is no test covering an expired token. Add a test that asserts the request is rejected and no user is attached to the request context.

## Configuration Notes

- `OPENAI_MODEL` optionally overrides the action's default OpenAI model.
- `MAX_DIFF_CHARS` controls the maximum diff size sent to the model; it defaults to `100000`.
- `GREPTILE_API_URL` optionally overrides Greptile's query endpoint.
- Sentinel does not run for forked PRs in the sample workflow because repository secrets must not be exposed to untrusted fork code.

## License

Add a license appropriate for your project before publishing or distributing Sentinel.
