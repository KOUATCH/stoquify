# Read-only verification planner

Run from the Stoquify checkout with Node and Git. Codex and Claude Code use the same command and JSON output.

```powershell
node scripts/verification-planner.cjs --summary -- actions/modules/module-control.actions.ts
node scripts/verification-planner.cjs --base HEAD^ --head HEAD -- docs/ecc/maintenance.md
```

Without `--head`, the planner compares the base commit (default `HEAD`) with the net on-disk working tree and includes untracked, non-ignored paths. Use `--head` for a comparison between two commits. Paths after `--` are literal repository-relative files or directories. Omit them to plan the full comparison. Use an explicit scope when the checkout contains unrelated edits.

The planner matches changed paths to reviewed obligations in `scripts/verification-planner-rules.json`. For POS and payroll it also looks for changed tests and matching test and fixture file names in the selected source tree. Review the suggestion basis, lane, setup and actual assertions. A present path establishes file existence. Fixture setup paths require independent target and side-effect review. Use `when` to decide whether a conditional obligation applies. `needsScopeReview`, `widen` and `unmappedPaths` identify places where the reviewer needs to trace additional scope. Every obligation starts with `evidence: "not-run"`. Ship uses the compact `--summary` output, and the default output remains JSON.

`registry-eligible` classifies the exact npm script in the current checkout against the [command registry](command-registry.json). Review command arguments, setup and target separately. The planner emits `review-required` for historical commands and after registry validation fails. Registry failure returns exit code 1 with the advisory plan and drift details. The planner reads Git and local files and prints JSON. Review [test-lanes.md](test-lanes.md) before executing any proposed check.

## Pilot method

Two Codex reviewers independently prepared the manual checklists before seeing planner output. Each reviewer then timed assisted selection on the same scopes through a checked checklist. Timings include tool waits and focused source review. All assisted passes followed manual review, and the pilot cases informed the rule catalog. The results measure elapsed selection time on familiar cases in this session. Human active time and performance on unseen diffs were outside the measurement.

The working-tree cases used base `6269e7f147a1868d97727b2ad80c1f3dd07630bb` and path-scoped local changes. The documentation case compares its parent `f1ef6efc4146c2de204c864781203c24b9b8f9d8` with that revision for `docs/ecc/maintenance.md` only. The rest of that commit includes implementation and command changes and requires broader review when included.

1. Supplier-payment eligibility, including `services/purchasing/payment-method-eligibility.ts`, `ap-control.service.ts`, `payment-request.service.ts` and `payment-request-read.service.ts` in that directory. The eligibility file was untracked. The checklist includes source, mocked unit, disposable PostgreSQL and browser evidence, independent finance review, and wider invoice-credit and bank-change coverage.
2. `actions/modules/module-control.actions.ts`. The diff changes type exports. The checklist requires source and compiler evidence and conditionally calls for runtime authorization checks if equivalence is uncertain.
3. `components/dashboard/DashboardMobileNavigation.tsx`. The checklist requires source, component and rendered evidence across both locales and representative roles.
4. `components/DataTableComponents/DataTablePagination.tsx`. The checklist requires representative caller review and source, test and rendered evidence for enhanced links, legacy controls and cursor behavior. Data and amount semantic changes trigger wider domain checks.
5. `docs/ecc/maintenance.md`. The scoped change requires source review of Windows Prisma commands, engine behavior and supporting fixtures.

## Pilot results

| Case | Manual | First assisted pass | Revised replay | Missed obligations in replay |
|---|---:|---:|---:|---:|
| Supplier-payment eligibility | 114 s | 29 s | 7 s | 0 |
| Module-control type exports | 59 s | 9 s | 9 s | 0 |
| Mobile dashboard navigation | 48 s | 20 s | 7 s | 0 |
| Shared table pagination | 61 s | 21 s | 7 s | 0 |
| Windows Prisma documentation | 53 s | 12 s | 8 s | 0 |
| Median | 59 s | 20 s | 7 s | |

The first assisted pass reduced median elapsed time by 66%. Reviewers added AP method and proof details, explicit compiler evidence for the module-control case, and concrete browser, caller and documentation checks. The revised replay included the original checklist obligations for all five cases and had an 88% lower elapsed median. This replay uses the same reviewers and diffs after tuning the catalog. It establishes coverage of these cases and provides a timing signal for advisory use. A blind holdout and active developer timing are needed to estimate the effect on ordinary PRs.

Selection was measured separately from executing checks. The planner never ran the proposed application unit tests, PostgreSQL fixtures or browser journeys. Existing CI continues to govern merge and release evidence.

## Blind Ship preflight pilot

An independent reviewer selected two POS and two payroll diffs and prepared the reference obligations without reading the planner or either arm's output. The planner catalog was frozen before the implementer received the case identities. Separate Codex reviewers performed manual and planner-assisted selection. Both received the same immutable commit pairs and literal path scopes. The assisted reviewer confirmed the plan against the current diff and supplemented gaps as the Ship skill directs.

The timing starts before the first case-specific read and ends when each reviewer has a checklist. One-time preparation is excluded. The active-review estimate subtracts recorded blocking tool time from elapsed time. It includes model and uninstrumented harness overhead. It measures agent review in this session, with one reviewer per arm, and cannot establish human active time. The target is at least 40% improvement in the median estimate across all four diffs and zero required omissions in the completed assisted checklists. Planner-only gaps are tracked separately.

| Scope | Base | Head | Changed files included |
|---|---|---|---|
| POS offline sync | `35b4cc6a06a50ee11de5bfce6b04993e38bd589a` | `7736416bd57fc45d3b618ba397850d39320ac3e1` | `services/pos/offline-sync.service.ts`, `services/pos/__tests__/offline-sync.service.test.ts` |
| POS activity access | `80e4abb283216b9f8e04b94e5020393f7dcabf62` | `f1ef6efc4146c2de204c864781203c24b9b8f9d8` | `actions/pos/pos-activity-access.ts`, `actions/pos/pos-activity.actions.ts`, `actions/pos/__tests__/pos-activity.actions.test.ts` |
| Payroll declaration lifecycle | `80e4abb283216b9f8e04b94e5020393f7dcabf62` | `f1ef6efc4146c2de204c864781203c24b9b8f9d8` | `services/payroll/declaration-lifecycle.service.ts`, `services/payroll/__tests__/declaration-lifecycle.service.test.ts` |
| Payroll readiness workbench | `7736416bd57fc45d3b618ba397850d39320ac3e1` | `415789cb005da1d07bf80d5d714d79f32c3c6e10` | `components/payroll/PayrollPaymentAttendanceReadinessWorkbench.tsx` |

The rule catalog SHA-256 at the freeze was `5e0d7c0ae12ff490783f8fc1fc1ae488cd3e2974bfd74779b44c4ae1094c403f`.

| Case | Manual elapsed | Manual tool wait | Manual active estimate | Assisted elapsed | Assisted tool wait | Assisted active estimate |
|---|---:|---:|---:|---:|---:|---:|
| POS offline sync | 34.941 s | 10.588 s | 24.353 s | 80.108 s | 44.735 s | 35.373 s |
| POS activity access | 55.401 s | 22.195 s | 33.206 s | 76.336 s | 37.792 s | 38.544 s |
| Payroll declaration lifecycle | 52.749 s | 22.393 s | 30.356 s | 56.661 s | 21.258 s | 35.403 s |
| Payroll readiness workbench | 74.183 s | 21.847 s | 52.336 s | 68.190 s | 17.014 s | 51.176 s |
| Median active estimate | | | 31.781 s | | | 36.974 s |

The median assisted active estimate was 16.3% higher. Meeting the pilot's 40% reduction would have required 19.069 seconds or less. The assisted reviewer used PowerShell for POS and invoked the same CLI through Node for payroll. Tool waits were measured separately. Each planner invocation returned all scoped paths and asked for scope review. The reviewer still had to find the focused test files, source invariants, and fixture gaps for each case.

The reference reviewer scored the completed assisted checklist without seeing timings or the arm label. The result was **13 of 18 obligations covered**. Partial coverage counts as a miss. The pilot missed both targets.

| Case | Covered | Missing or partial obligations |
|---|---:|---|
| POS offline sync | 4/5 | P5. The PostgreSQL target and replay proof were specified, but independent POS domain review was omitted. |
| POS activity access | 3/4 | B3. The fixture omitted a distinct second cashier within the same organization to prove cashier isolation in list and detail. |
| Payroll declaration lifecycle | 3/5 | D1, D3. The plan omitted the adapter-worker caller trace and explicit stale or revoked replay denial with the corresponding audit call. |
| Payroll readiness workbench | 3/4 | U4. The rendered fixture omitted a fixed date context and a recorded screenshot or trace. |

Ship uses the planner as an advisory preflight and retains manual selection and existing gates. All four scoped CLI checks, six planner fixture tests, and the workflow contract check passed. The pilot selected evidence without running application unit, PostgreSQL or browser checks.

## Fresh holdout after focused test and fixture routing

The revised catalog explicitly requires independent POS domain review for durable effects, a distinct same-organization cashier in list and detail fixtures, the payroll declaration adapter-worker trace, replay-time denial with its audit call, and a pinned-date payroll attendance fixture with a recorded screenshot or trace. The old cases were replayed to verify routing for those five obligations. The planner also looks for matching test and fixture names in the compared source tree. Ship uses the compact advisory summary.

A separate reviewer chose four new scoped diffs without seeing the implementation. The implementation was frozen before the reviewer disclosed any scope. Independent manual and assisted operators received the same literal paths and commit pairs, without the reference checklist. Both used the same timed read protocol with one-time setup excluded. The assisted operator used the Ship summary and included all source review and supplementation in timing. The active estimate subtracts measured blocking tool waits and still includes model and harness overhead. The target remains a 40% reduction in median active estimate and zero missed mandatory obligations across the completed assisted checklists.

| Scope | Base | Head | Changed files included |
|---|---|---|---|
| POS cash history | `a27cb0328e044304590cecf20c47832df5e834d5` | `6e78e9aa01af7d8c86f1795d7105d72fb034a72d` | `services/pos/cash-payment-history.service.ts` |
| POS electronic tender authority | `80e4abb283216b9f8e04b94e5020393f7dcabf62` | `f1ef6efc4146c2de204c864781203c24b9b8f9d8` | `services/payments/pos-electronic-tender-authority.service.ts` |
| Payroll tax rule evaluator | `80e4abb283216b9f8e04b94e5020393f7dcabf62` | `f1ef6efc4146c2de204c864781203c24b9b8f9d8` | `services/payroll/payroll-tax-rule-evaluator.ts`, `services/payroll/__tests__/payroll-tax-rule-evaluator.test.ts` |
| Payroll contract activation | `80e4abb283216b9f8e04b94e5020393f7dcabf62` | `f1ef6efc4146c2de204c864781203c24b9b8f9d8` | `actions/payroll/payroll-contract.actions.ts`, `services/payroll/contract.service.ts` |

The frozen SHA-256 values were `238553c7521ad659da19950dbc314addc85c4eef185685220e3561cef952cb1d` for the catalog and `dd0faebbd6abbfa6ceb6ae3ac0ff70e8a4614d6b5c71bd2b0c6e40a07385838a` for the planner.

| Case | Manual elapsed / tool wait | Manual active estimate | Assisted elapsed / tool wait | Assisted active estimate | Completed assisted obligations |
|---|---:|---:|---:|---:|---:|
| POS cash history | 49.105 / 33.148 s | 15.957 s | 110.310 / 81.498 s | 28.812 s | 3/3 |
| POS electronic tender authority | 94.448 / 70.754 s | 23.694 s | 122.551 / 88.743 s | 33.808 s | 3/3 |
| Payroll tax rule evaluator | 65.661 / 42.681 s | 22.980 s | 136.127 / 94.589 s | 41.538 s | 4/4 |
| Payroll contract activation | 99.215 / 71.845 s | 27.370 s | 212.041 / 152.494 s | 59.547 s | 4/4 |
| Median active estimate | | 23.337 s | | 37.673 s | 14/14 total |

The completed assisted checklists covered all 14 sealed obligations. The independent grader received the anonymized checklists without their timings. Median assisted active time was **61.4% higher**. The speed target required 14.002 seconds or less. The results measure agent selection on this sample of four cases. They do not establish human active time.

The planner surfaced focused tests on three diffs and no fixture setup files on the fresh sample. It marked POS electronic tender authority under `services/payments` as unmapped. The reviewer found the direct authority tests and specified a missing maintained-lane same-receipt PostgreSQL race. An equivalent race exists in archived qualification evidence. For payroll contract activation the reviewer found the reference PostgreSQL suites in `services/hris`. These manual additions count toward both the completed checklist score and assisted timing.

All five previous misses were emitted on regression replay. Seven planner fixture tests, four fresh CLI invocations and the workflow contract check passed. Application unit, PostgreSQL and browser checks were selected as evidence and remained unrun.
