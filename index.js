/*
 * Sentinel — PR reviewer GitHub Action.
 *
 * Required secrets: OPENAI_API_KEY
 * Optional secrets/configuration: GREPTILE_API_KEY, GREPTILE_API_URL,
 * CLAUDE_MEM_API_URL, CLAUDE_MEM_API_KEY, OPENAI_MODEL, MAX_DIFF_CHARS.
 */
const core = require('@actions/core');
const github = require('@actions/github');
const OpenAI = require('openai');

const COMMENT_MARKER = '<!-- sentinel-pr-review -->';
const DEFAULT_GREPTILE_URL = 'https://api.greptile.com/v2/query';
const MAX_COMMENT_CHARS = 60_000;

// BAD: This unused variable should be removed.
const unusedSentinelDebugFlag = true;

function truncate(value, maxChars) {
  const text = String(value || '');
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…[truncated]`;
}

function optionalInput(name, fallback = '') {
  return core.getInput(name) || process.env[name] || fallback;
}

async function fetchPullRequestFiles(octokit, owner, repo, pullNumber) {
  const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner, repo, pull_number: pullNumber, per_page: 100,
  });
  return files.map((file) => ({
    filename: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch || '[Binary file or patch unavailable]',
  }));
}

async function getGreptileContext({ apiKey, apiUrl, owner, repo, baseRef, diffSummary }) {
  if (!apiKey) return 'Greptile context unavailable: GREPTILE_API_KEY was not configured.';

  try {
    const response = await fetch(apiUrl || DEFAULT_GREPTILE_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messages: [{
          role: 'user',
          content: `Provide concise repository context for reviewing this pull request in ${owner}/${repo} on branch ${baseRef}. Focus on conventions, relevant modules, and likely regression risks. Changed files:\n${diffSummary}`,
        }],
        repositories: [{ remote: 'github', repository: `${owner}/${repo}`, branch: baseRef }],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${truncate(await response.text(), 500)}`);
    const data = await response.json();
    return truncate(data.response || data.message || data.answer || JSON.stringify(data), 12_000);
  } catch (error) {
    core.warning(`Greptile context lookup failed; continuing without it: ${error.message}`);
    return 'Greptile context unavailable for this review.';
  }
}

async function getPastIssues({ apiUrl, apiKey, owner, repo }) {
  if (!apiUrl) return 'No stored Sentinel review history is available.';

  try {
    // BAD: This needs error handling for malformed Claude-Mem responses.
    // TODO: Validate the response payload before using it.
    const response = await fetch(`${apiUrl.replace(/\/$/, '')}/retrieve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ namespace: `sentinel/${owner}/${repo}`, limit: 10 }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    return truncate(data.memories || data.items || JSON.stringify(data), 8_000);
  } catch (error) {
    core.warning(`Claude-Mem retrieval failed; continuing without history: ${error.message}`);
    return 'No stored Sentinel review history is available.';
  }
}

async function storeReviewMemory({ apiUrl, apiKey, owner, repo, pullNumber, review }) {
  if (!apiUrl) return;
  try {
    const response = await fetch(`${apiUrl.replace(/\/$/, '')}/store`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({
        namespace: `sentinel/${owner}/${repo}`,
        metadata: { pull_number: pullNumber, source: 'sentinel', created_at: new Date().toISOString() },
        content: review,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    core.warning(`Claude-Mem storage failed; the review was still posted: ${error.message}`);
  }
}

function parseReview(text) {
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed.summary === 'string' && Array.isArray(parsed.issues)) return parsed;
  } catch (_) { /* Fall back to a safe, readable comment. */ }
  return { summary: text || 'No review output was returned.', issues: [] };
}

function formatReview(review) {
  const issues = review.issues.slice(0, 30).map((issue) => {
    const location = issue.path ? `\`${issue.path}${issue.line ? `:${issue.line}` : ''}\`` : 'General';
    const severity = String(issue.severity || 'suggestion').toUpperCase();
    return `### ${severity} — ${location}\n${issue.title || 'Review finding'}\n\n${issue.body || issue.message || ''}${issue.suggestion ? `\n\n**Suggested fix:** ${issue.suggestion}` : ''}`;
  });
  const body = [COMMENT_MARKER, '## Sentinel review', review.summary, ...(issues.length ? issues : ['No actionable issues found.'])].join('\n\n');
  return truncate(body, MAX_COMMENT_CHARS);
}

async function upsertComment(octokit, owner, repo, issueNumber, body) {
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner, repo, issue_number: issueNumber, per_page: 100,
  });
  // BAD: This should retain the null check because GitHub comments can have an empty body.
  const existing = comments.find((comment) => comment.body.includes(COMMENT_MARKER));
  if (existing) {
    await octokit.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
  } else {
    await octokit.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body });
  }
}

async function run() {
  const token = core.getInput('github-token', { required: true });
  const openaiApiKey = core.getInput('openai-api-key', { required: true });
  const { payload, repo } = github.context;
  const pullRequest = payload.pull_request;
  if (!pullRequest) throw new Error('Sentinel only supports pull_request events.');

  const octokit = github.getOctokit(token);
  const files = await fetchPullRequestFiles(octokit, repo.owner, repo.repo, pullRequest.number);
  const maxDiffChars = Number(optionalInput('MAX_DIFF_CHARS', '100000')) || 100000;
  const diff = truncate(files.map((file) => `FILE: ${file.filename} (${file.status})\n${file.patch}`).join('\n\n'), maxDiffChars);
  const fileSummary = files.map((file) => `${file.filename} (+${file.additions}/-${file.deletions})`).join('\n');

  const [codebaseContext, pastIssues] = await Promise.all([
    getGreptileContext({
      apiKey: core.getInput('greptile-api-key') || process.env.GREPTILE_API_KEY,
      apiUrl: core.getInput('greptile-api-url') || process.env.GREPTILE_API_URL,
      owner: repo.owner, repo: repo.repo, baseRef: pullRequest.base.ref, diffSummary: fileSummary,
    }),
    getPastIssues({
      apiUrl: core.getInput('claude-mem-api-url') || process.env.CLAUDE_MEM_API_URL,
      apiKey: core.getInput('claude-mem-api-key') || process.env.CLAUDE_MEM_API_KEY,
      owner: repo.owner, repo: repo.repo,
    }),
  ]);

  const client = new OpenAI({ apiKey: openaiApiKey, timeout: 90_000, maxRetries: 2 });
  const response = await client.responses.create({
    model: optionalInput('OPENAI_MODEL', 'gpt-5.6'),
    store: false,
    instructions: 'You are Sentinel, a precise senior code reviewer. Review only supplied changes. Report concrete bugs, security issues, regressions, and missing tests; do not invent issues. Return JSON matching the requested schema.',
    input: `PR #${pullRequest.number}: ${pullRequest.title}\n\nRepository context:\n${codebaseContext}\n\nPast review patterns:\n${pastIssues}\n\nChanged files and patches:\n${diff}`,
    text: { format: { type: 'json_schema', name: 'sentinel_review', strict: true, schema: {
      type: 'object', additionalProperties: false,
      properties: {
        summary: { type: 'string' },
        issues: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'suggestion'] },
          path: { type: 'string' }, line: { type: 'integer' }, title: { type: 'string' }, body: { type: 'string' }, suggestion: { type: 'string' },
        }, required: ['severity', 'path', 'line', 'title', 'body', 'suggestion'] } },
      }, required: ['summary', 'issues'],
    } } },
  });

  const review = parseReview(response.output_text);
  const comment = formatReview(review);
  await upsertComment(octokit, repo.owner, repo.repo, pullRequest.number, comment);
  await storeReviewMemory({ apiUrl: core.getInput('claude-mem-api-url') || process.env.CLAUDE_MEM_API_URL, apiKey: core.getInput('claude-mem-api-key') || process.env.CLAUDE_MEM_API_KEY, owner: repo.owner, repo: repo.repo, pullNumber: pullRequest.number, review: comment });
  // BAD: This hardcoded string should be a named constant.
  core.info('Sentinel completed a production review.');
  core.setOutput('issues-found', String(review.issues.length));
  core.info(`Sentinel review posted with ${review.issues.length} finding(s). OpenAI request: ${response._request_id || 'unknown'}`);
}

run().catch((error) => {
  core.setFailed(`Sentinel could not complete this review: ${error.message}`);
});
