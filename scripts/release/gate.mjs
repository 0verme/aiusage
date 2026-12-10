import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

export function summary(message) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n\n`);
}

export async function verifyTarget({ sha, dispatchSha, event, ref, attempt, repo, api, checkRules = false }) {
  requireThat(event === 'workflow_dispatch' && ref === 'refs/heads/main' && attempt === '1',
    'Dispatch from main; retries require a fresh dispatch and review.');
  requireThat(/^[a-f0-9]{40}$/.test(sha ?? '') && sha === dispatchSha,
    'Target must be the full SHA captured by this main dispatch.');
  const { workflow_runs: [ci] } = await api(`/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=1`);
  requireThat(ci?.path === '.github/workflows/ci.yml' && ci.event === 'push' && ci.head_branch === 'main' &&
    ci.head_repository?.full_name === repo && ci.head_sha === sha && ci.status === 'completed' &&
    ci.conclusion === 'success', 'Latest CI main-push run for the exact SHA is not green.');
  if (checkRules) {
    const rules = await api('/rules/branches/main');
    requireThat(['non_fast_forward', 'deletion'].every(type => rules.some(rule => rule.type === type)),
      'Production requires active main ruleset rules blocking force pushes and deletion.');
  }
  const main = await api('/git/ref/heads/main');
  requireThat(main.object?.sha === sha, 'Stale target: main has advanced; review and dispatch again.');
  return ci.html_url;
}

export async function verifyApproval({ mode, runId, actor, api }) {
  if (mode === 'manual-custodian') {
    summary('Manual custodian mode: approval evidence and credential custody are external to GitHub environment reviewers.');
    return;
  }
  requireThat(!mode || mode === 'github-reviewer', 'Unrecognized production approval mode.');
  requireThat(/^\d+$/.test(runId ?? '') && actor, 'Missing workflow identity for approval check.');
  const history = await api(`/actions/runs/${runId}/approvals`);
  requireThat(history.some(review => review.state === 'approved' && review.user?.login &&
    review.user.login.toLowerCase() !== actor.toLowerCase() && review.environments?.some(env => env.name === 'production')),
  'Missing independent GitHub reviewer approval for production.');
}

export async function gate({ checkout = false, production = false, approval = false } = {}) {
  const { TARGET_SHA: sha, GITHUB_SHA: dispatchSha, GITHUB_EVENT_NAME: event, GITHUB_REF: ref,
    GITHUB_RUN_ATTEMPT: attempt, GITHUB_REPOSITORY: repo, GH_TOKEN: token, GITHUB_RUN_ID: runId,
    GITHUB_ACTOR: actor, APPROVAL_MODE: mode } = process.env;
  requireThat(token && repo, 'Missing GitHub read access.');
  const api = async path => {
    const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    requireThat(response.ok, `GitHub gate API returned HTTP ${response.status}.`);
    return response.json();
  };
  if (checkout) requireThat(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() === sha,
    'Checked-out source does not match the target.');
  const ci = await verifyTarget({ sha, dispatchSha, event, ref, attempt, repo, api, checkRules: production });
  if (approval) await verifyApproval({ mode, runId, actor, api });
  summary(`Target: \`${sha}\` · CI: ${ci}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const production = process.argv[2] === 'production';
  await gate({ checkout: true, production, approval: production });
}
