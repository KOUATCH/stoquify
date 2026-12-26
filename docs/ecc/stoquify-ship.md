# Stoquify Ship

Use `$stoquify-ship` in Codex to review a scoped change and prepare its PR. Ask it to publish a ready PR when you want the hosted workflow to take over after local preflight. The local skill uses the [workflow contract](WORKFLOW.md), [verification lanes](test-lanes.md), and [PR template](../../.github/pull_request_template.md).

## Local verification preflight

After the workflow contract check, run the [read-only verification planner](verification-planner.md) on the same base, head or working tree, and paths used to review the change. Confirm its suggestions against the actual diff, including any separately staged changes, then select checks and record outstanding evidence. If the planner is unavailable or misses a changed path, use the verification lanes and current source to complete the selection. Existing CI and reviewer requirements apply to every PR.

## Hosted automation

The [GitHub workflow](../../.github/workflows/stoquify-ship.yml) reconciles ready, same-repository PRs targeting the default branch. PR changes, CI completion, and maintainer comments trigger it. A scheduled sweep picks up review activity and events GitHub coalesces. A manual run on the default branch accepts one PR number.

| `STOQUIFY_SHIP_MODE` | Effect |
|---|---|
| Unset | Hosted jobs stay disabled. |
| `observe` | Review the current diff, record findings and CI evidence, and leave a single updated PR comment. |
| `repair` | Observe plus up to two scoped repair or branch-update attempts on an eligible PR. Each new commit goes through existing CI again. |
| `merge` | Repair plus an exact-head squash-merge request for eligible user-guide Markdown after clean current review, passing Release Gates, and GitHub mergeability checks. |

The policy allows repairs to ordinary user-guide Markdown and a small set of existing display primitives. It reserves authentication, tenant boundaries, policy, financial and payroll logic, dependencies, CI, and release changes for the repository's existing review process. The exact allowlists are in [policy.cjs](../../scripts/stoquify-ship/policy.cjs). An eligible branch can be brought up to date when GitHub reports it as behind and mergeable. Conflicts that require a code decision and unresolved requests for changes surface as blockers.

Automated merge requires strict, administrator-enforced required status checks and GitHub's current `clean` merge state. Required reviewers and other GitHub rules still apply. A current-head merge request is submitted only after rechecking the base, CI, and feedback. Existing release controls govern deployments and schema promotion.

## Activate in GitHub

1. Land the workflow and its scripts on the default branch through the existing PR process. Create environments `stoquify-ship-model` and `stoquify-ship-write`. Restrict each to the default branch. Keep required environment reviewers disabled for unattended runs if repository policy permits it.
2. Add `STOQUIFY_SHIP_OPENAI_API_KEY` to the model environment. Set a project spend budget. `STOQUIFY_SHIP_MODEL` optionally selects a Responses API model that supports structured output. The default is [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol).
3. Set repository variable `STOQUIFY_SHIP_PILOT_PR` to the number of an open, ready, same-repository pilot PR. Set `STOQUIFY_SHIP_MODE` to `observe` and dispatch the workflow on the default branch. Check the model job, publishing job, and PR comment against the actual revisions and CI attempt. Keep the pilot number set throughout the pilot and clear it only when ready to enable broader operation.
4. For `repair` or `merge`, install a dedicated GitHub App on this repository. Give it **Contents** and **Pull requests** write plus **Actions** and **Checks** read permissions. Merge mode also needs **Administration** read for the classic branch protection proof. Keep the App outside branch protection and ruleset bypass lists. Set repository variables `STOQUIFY_SHIP_APP_ID`, `STOQUIFY_SHIP_BOT_LOGIN` (exactly `<app-slug>[bot]`), and `STOQUIFY_SHIP_AUTHORS` (comma-separated trusted PR author logins). Store `STOQUIFY_SHIP_APP_PRIVATE_KEY` in the write environment. The App token lets GitHub start CI on repair commits without a per-run approval prompt.
5. Exercise one bounded repair. Enable `merge` after confirming a user-guide pilot against the actual strict status checks and squash-merge settings on the default branch. Any mandatory human review remains a merge condition.

The review job sends a limited PR diff and related evidence to the configured OpenAI model. It uses structured output with no model tools, skips diffs containing recognized credentials, and requests no API output storage. The publisher uses the App token in a separate job, verifies current GitHub evidence, and applies only bounded regular-file patches. It never runs PR code. The existing Release Gates run the application and test suites in their own CI jobs. The review artifact expires after one day.

The controller reads up to 30 changed files and a 48 KB diff. It uses current CI job results, available check annotations, and a redacted excerpt of the first failed job log for eligible repairs. It leaves a blocker when there is too little evidence to propose a scoped fix. The sweep considers the 25 most recently updated PRs and reviews up to five eligible snapshots. Cached review results are keyed to changes in the exact base, head, feedback, and failing CI attempt. A transient publish failure or interrupted operation gets at most one retry for the same evidence within the repair budget.

## Verification and rollback

After inspecting the command contract and test files, run `npm run agent:workflow:check` and `node --test scripts/stoquify-ship/*.test.cjs`. The focused tests use temporary Git repositories and simulated GitHub and model responses. Confirm hosted publication and protected merging with a pilot before relying on them.

To pause automation, unset `STOQUIFY_SHIP_MODE` and cancel any active Ship runs. Revoke the App installation or credentials if immediate write revocation is needed. Revert bot changes through the existing GitHub PR and release process.
