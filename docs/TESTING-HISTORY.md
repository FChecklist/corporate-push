# Corporate Push: testing history, 18 Oct to 17 Dec 2026

Last updated 17 Dec 2026.

## 1. Scope and sources

- **Product:** Corporate Push, the "notify me" web push service (Cloudflare Worker and D1). Repository `FChecklist/corporate-push`, default branch `main`, not archived.
- **Window:** 18 Oct 2026 to 17 Dec 2026. GitHub run dates are UTC dates. Registry dates are used as written.
- **Master note (source of truth for the group):** https://github.com/FChecklist/ops-register/blob/docs/testing-60-days-2026-12-17/portfolio/TESTING-COMMON-2026-12-17.md (this repository is one of the games-group repositories; the master note does not give it its own section).
- **Registry:** `tests.csv` and `audits.csv` were searched for this repository name on 17 Dec 2026. No row names this repository.
- **CI source:** the GitHub Actions run list for this repository, collated on 17 Dec 2026. The run list was not re-fetched for this document.
- **Repository on `main`:** `README.md` (one line), `SPEC.md` (decision and build spec, dated from the owner's order of 22 Nov 2026). No test code, package file or workflow file is on `main`.
- **Test commands:** none is on `main`. Section 6 says so. No test was run to write this document.

## 2. Dated test and check runs

| Date (UTC) | Layer | What | Count or result | Commit | Source |
|---|---|---|---|---|---|
| 22 Nov 2026 to 25 Nov 2026 | CI, layer `unverified` | Workflow `test` (3 runs, all in window, branch `p1/push-service`) | 3 success, 0 failure, 0 cancelled. Test-case count `unverified` | Latest: `2ee92d1d9641cd967dce8df9b7ce6493ab5a5f52` | CI run list for this repo, workflow `test` |
| 18 Oct 2026 to 17 Dec 2026 | Unit, integration, e2e, browser/UI, API, security, performance, audit, live smoke | No registry row, no audit row, no live check | 0 rows | n/a | `tests.csv`, `audits.csv` (search on repository name, 17 Dec 2026) |

Notes:

- No run for this repository is dated after 25 Nov 2026 in the run list used here.
- The `test` workflow file is not on `main`. Its runs came from branch `p1/push-service`, so the layer and the job content are `unverified`.

## 3. CI run counts in window, per workflow

Three runs were fetched in total; all three fall in the window.

| Workflow | In window | Success | Failure | Cancelled or skipped | Oldest to newest (UTC) |
|---|---|---|---|---|---|
| test | 3 | 3 | 0 | 0 | 22 Nov 2026 to 25 Nov 2026 |

## 4. Latest run per workflow

| Workflow | Date and time (UTC) | Commit | Branch | Result | URL |
|---|---|---|---|---|---|
| test | 25 Nov 2026 06:09 | `2ee92d1d9641cd967dce8df9b7ce6493ab5a5f52` | `p1/push-service` | success | https://github.com/FChecklist/corporate-push/actions/runs/45558477808 |

## 5. Known failures and flaky results

- **Known failures in window:** none recorded. All three `test` runs succeeded.
- **Owner-named failures (master note, section 15):** none names this repository.
- **Flaky results:** none recorded in the registry or in the run list.

## 6. How to run each suite (not run for this document)

- The default branch `main` has no `package.json`, no test script and no workflow file. The commands the `test` workflow ran are `unverified`, because that workflow file is only on branch `p1/push-service`.
- The only commands in the repository are the README and the spec. There is no run command to list.
- The check that the spec asks for on every change is a version bump, a `CHANGELOG` entry and a `KNOWLEDGE.md` update in the same pull request (`SPEC.md`, "Build parts", item 4). `KNOWLEDGE.md` is not on `main` at the time of this document.

## 7. Gaps and open owner steps

- **Never tested in this window (as far as the sources show):**
  - No registry test row, live check or audit row names this repository.
  - The service endpoints in the spec (`POST /subscribe`, `POST /unsubscribe`, `GET /vapid-public`, `POST /send`, daily purge) have no recorded test on `main`.
  - The integration into the home, console and game sites (spec, "Build parts", item 3) is not evidenced in the sources read for this document.
  - The privacy wording on each site (spec, item 4) is not evidenced here.
  - No real-device test on iPhone (the spec says it works only after "Add to Home Screen"; iOS 16.4 or later) is recorded.
  - No security (static analysis or penetration test), performance or load record exists. Master note, section 20, says none exists for any product.
- **Owner test steps still open (master note, section 19):** none names this repository.
- **Master note:** https://github.com/FChecklist/ops-register/blob/docs/testing-60-days-2026-12-17/portfolio/TESTING-COMMON-2026-12-17.md
