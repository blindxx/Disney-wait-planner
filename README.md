# Disney Wait Planner

A mobile-first Disney park planning app focused on fast decisions, low cognitive load, and clean UX. Disney Wait Planner pairs live attraction wait times with a local-first, multi-day trip planner — and Tom, a built-in assistant that can answer Disney questions and read-only questions about what you've planned.

---

## 🌐 Overview

Disney Wait Planner supports Disneyland Resort (DLR) and Walt Disney World (WDW). It combines live attraction wait times, a multi-day trip planner (attractions, dining, entertainment, and custom entries), Lightning Lane tracking, and a built-in assistant (Ask Tom) into a single mobile-first interface.

The system enforces a strict boundary between live data and local planner state, and all attraction/plan matching is canonical and deterministic — there is no fuzzy logic.

---

## ✨ Features

### Today

- Resort-local home view with a resort/park selector and a shortcut to **Waits & Shows**

### Waits & Shows

- Live attraction wait times for DLR and WDW, with a resort/park selector (Queue-Times remains the authority for attraction waits and open/closed status)
- Deterministic status handling: planned closures take priority, then live "not operating" status, then a live wait time
- Planned closures are lifecycle-aware — temporary refurbishments (with a known end date or open-ended) and permanent closures are tracked and displayed distinctly, with permanent closures aging out of the active list over time
- Mobile-first ride cards with sorting and land filtering
- Selected-park **park hours** for today (park operating window; shown as "Closed" only when provider data safely establishes it, otherwise "Unavailable")
- **Entertainment showtimes for today** on curated Entertainment entries that are mapped to ThemeParks.wiki, including multi-showtime events. Entries with no posted, remaining, or available showtimes say so rather than guessing; unmapped entries show no showtime line. Showtimes are today-only — there is no future-date showtime lookup

### My Plans

- Manual, day-scoped itinerary builder across attractions, dining, entertainment, and custom entries
- Smart Entry suggestions for known attractions, dining locations, and entertainment, with automatic type detection; unmatched names fall back to a manual type selector
- Multi-day planning with per-day labels/dates, and day-scoped Lightning Lane reservations
- Day-aware park context (auto-derived from your plans, or manually overridden)
- **Exact-date park hours** for the active day: when a day has a valid date, My Plans shows that park's hours for that specific date using the day's existing park context (no separate park selector). Dates the provider hasn't published yet show as not yet available, and failures show as unavailable — hours are never extrapolated
- TXT/CSV import, plus three export/restore scopes — **Full Backup** (all days, Plans and Lightning Lane), **Plans Backup** (all days, Plans only), and **Day Export** (just the active day's Plans and Lightning Lane) — with a metadata preview shown before restoring
- Cross-day duplicate detection (attractions and Lightning Lane) and conflict detection (overlapping times, Lightning Lane vs. plan conflicts), shown as informational signals — the app never modifies your itinerary automatically

### Lightning Lane

- Manual Lightning Lane reservation tracking, day-scoped alongside My Plans
- Live countdown and deterministic bucket sorting, with live wait overlay and inline editing

### Profiles & Sync

- Multiple profiles with isolated planner data
- Optional sign-in with cloud sync across devices
- Signed-in profiles and profile names are available across devices
- Pull-before-push and conflict-safe sync protect cloud data from being silently overwritten

### Ask Tom

Tom is Disney Wait Planner's built-in assistant. Tom can:

- Answer general Disney questions — parks, lands, attractions, dining, entertainment, experiences, and news, including where known attractions, dining locations, and experiences are located
- Answer supported wait time questions
- Use **schedule context** from My Plans: for planner days with a valid date that is today or later, Disney Wait Planner can send that day's park hours (and, for a day dated today, today's Entertainment showtimes) so Tom can reference them. This is optional and bounded — if it can't be gathered quickly, Tom is simply asked without it
- Look up **today's Entertainment showtimes** for a park independent of your planner, via a server-to-server endpoint (`GET /api/tom/showtimes`, authenticated with `DWP_CATALOG_API_KEY`) that Tom calls with a structured park (and optionally a show name). Like all showtimes in the app, this is today-only and covers only curated, ThemeParks-mapped Entertainment
- Answer **Planner Insights** questions: read-only, planner-aware questions and analytics about your local trip planner — what you have planned, conflicts, repeats, park assignments, and simple analytics like "which day has the most planned"
- Hold a conversation, including natural follow-up questions

When an answer uses ThemeParks.wiki schedule data, the Tom page shows a linked "Powered by ThemeParks.wiki" attribution; planner-only answers show none.

Tom does **not** edit your plans, generate or optimize itineraries, reason about transportation or travel time, or make predictions/recommendations it isn't designed to support. Planner data shared with Tom is a compact, read-only summary — Tom cannot write back to your planner. See the in-app **Tom Help Guide** (`/tom/help`, linked from the Ask Tom Help modal) for the full, current list of what Tom can do.

---

## 📡 Live Data

Live attraction wait times are powered by the Queue-Times API, accessed through a server-side proxy rather than called directly from the browser. All wait data flows through a single unified path (`liveWaitApi.ts`), which returns the same shape regardless of source and falls back to a mock dataset if live data is disabled or unavailable — so the UI never breaks on a live-data outage.

Park hours and Entertainment showtimes come from the ThemeParks.wiki (Free API), accessed only server-side (`themeParksApi.ts`; the browser never calls the provider) and normalized before use (`parkHours.ts`, `parkHoursService.ts`, `entertainmentShowtimes.ts`). It is used for:

- Park hours — today's hours on Waits & Shows and exact-date hours in My Plans (`/api/park-hours`)
- Today's Entertainment showtimes on Waits & Shows (`/api/entertainment/showtimes`)
- Optional schedule context for Ask Tom (see above)

ThemeParks.wiki does not replace Queue-Times for attraction waits, and it does not decide which attractions or Entertainment exist: the curated DWP catalog stays the canonical identity authority, and Entertainment is matched to the provider only through an explicit mapping. It works without credentials; the optional server-only `THEMEPARKS_API_KEY` (free ThemeParks key, sent only as `x-api-key` on `/history/daily` requests) widens history-assisted filtering from 7 to 30 days, and a missing or rejected key falls back to the anonymous 7-day window. Surfaces that display ThemeParks.wiki data show the linked attribution via `components/ThemeParksAttribution.tsx` ("Powered by ThemeParks.wiki").

---

## 🏗 Architecture

- **Next.js (App Router) + TypeScript**, in a **pnpm monorepo** (`apps/*`, `packages/*`)
- Deployed on **Vercel** (see Development below for branch/deploy workflow)
- Planner state (My Plans, Lightning Lane) is **local-first**: `localStorage` is the source of truth, and cloud sync mirrors it when signed in
- Live wait data is unified behind a single provider path (see Live Data above)
- Tom is integrated through a server-side proxy (`/api/tom/ask`) to the Tom Railway API — Tom credentials are never exposed to the browser
- Attraction naming is resolved deterministically through coordinated canonical-identity paths — one for live data and planned closures, one for My Plans and Lightning Lane — kept in parity so naming differences never cause mismatches or duplicates

Entertainment lifecycle maintenance metadata for the recurring data audit lives in `apps/web/src/data/entertainmentLifecycleRegistry.json` (Git-tracked audit records; its `hidden` decisions are applied at runtime by the lifecycle visibility module — see `AGENTS.md`). See `AGENTS.md`.
The persistent Data Audit finding ledger (one permanent tracker ID per canonical catalog item, append-only history) lives in `apps/web/src/data/dataAuditTracker.json`; it references, and never duplicates, the lifecycle registry. Maintenance-only, no runtime effect. See `AGENTS.md`.

For implementation-level invariants, data flow details, and correctness constraints, see [`AGENTS.md`](./AGENTS.md).

---

## 📁 Project Structure

This is a pnpm workspace:

- `apps/web` — the Next.js frontend app
- `packages/shared` — shared types and mock data

The Next.js App Router lives at `apps/web/src/app` (not `apps/web/app`).

---

## 🛠 Development

Development happens on feature branches; `main` is the production branch, and Vercel builds a preview deployment for every branch.

```bash
# Install dependencies
pnpm install

# Run the web app locally (http://localhost:3000)
pnpm --filter web dev

# Production build
pnpm --filter web build

# Run a production build
pnpm --filter web start

# Type-check the shared package
pnpm --filter @disney-wait-planner/shared typecheck

# Apply/migrate the Postgres schema (see apps/web/src/lib/db-schema.sql)
DATABASE_URL=... pnpm --filter web run db:migrate
```

Never run `dev`/`build` at the repo root without `--filter web` — the monorepo root has no app of its own to run.

`db:migrate` is safe to run repeatedly against a fresh or already-migrated
database (it's a no-op the second time) — see AGENTS.md's Deployment
section for the required production ordering (migrate schema, then deploy
app code) whenever `db-schema.sql` changes.

### Environment Variables

**Live wait data**

- `NEXT_PUBLIC_WAIT_API_ENABLED` — `true` to enable live wait data; unset or `false` runs the app mock-only
- `NEXT_PUBLIC_WAIT_API_BASE_URL` — optional override for the wait API base URL; defaults to the same-origin proxy

**Authentication & sync** (optional; required for sign-in and cloud sync)

- `NEXTAUTH_URL` — canonical app URL (e.g. `https://your-app.vercel.app`)
- `NEXTAUTH_SECRET` — random secret (`openssl rand -base64 32`)
- `DATABASE_URL` — Postgres connection string used by the auth adapter and sync
- `EMAIL_SERVER`, `EMAIL_FROM` — email provider settings for magic-link sign-in

**Daily park-hours refresh** (server-only)

- `CRON_SECRET` — required by `/api/cron/park-hours` (Vercel Schedule `park-hours`, 02:00 UTC daily via `apps/web/vercel.json`); the route fails closed (500) when unset. Vercel sends it as `Authorization: Bearer`.
- `CRON_SECRET` also gates `/api/cron/entertainment-lifecycle` (Phase 14.5C, twice daily at 03:00 and 06:00 UTC so each resort's end-of-day window is observed): the scheduled entertainment lifecycle monitor, which needs `DATABASE_URL` and the lifecycle tables from `pnpm --filter web run db:migrate` (migrate Production **and** Preview before deploying). `CRON_SECRET` also gates `/api/cron/catalog-lifecycle` (Phases 14.8A/B, daily `0 23 * * *` UTC, provisional Attractions/Dining findings; needs `db:migrate` on Production **and** Preview first; it never hides or retires anything and never edits `plannedClosures.ts`). Read-only audit feed: `GET /api/catalog/lifecycle-audit` with `x-dwp-catalog-api-key` (dedicated `DWP_LIFECYCLE_AUDIT_API_KEY`; legacy `DWP_CATALOG_API_KEY` still accepted on this endpoint only).

**Lifecycle audit snapshot bridge** (Phase 14.5E-B1; GitHub Actions, read-only)

`.github/workflows/lifecycle-audit-snapshot.yml` (dispatched daily by a Vercel Schedule — see "Lifecycle snapshot dispatch" below — plus manual run) reads the protected
`GET /api/catalog/lifecycle-audit` and publishes a sanitized, additive snapshot to the dedicated
`lifecycle-audit-snapshot` branch at `lifecycle-audit/snapshot.json` (never `main`; the repo is public, so only
sanitized findings are exported). One-time setup (no values are committed):

1. Deploy the 14.5E-B1 API first (the bridge refuses an API without the completeness metadata).
2. Generate a new random key and set it as `DWP_LIFECYCLE_AUDIT_API_KEY` in Vercel (Production, and Preview if used;
   redeploy). Repo → Settings → Secrets and variables → Actions: secret `DWP_LIFECYCLE_AUDIT_API_KEY` (same value)
   and variable `DWP_AUDIT_BASE_URL` (`https://dwpapp.com`). The old `DWP_CATALOG_API_KEY` Actions secret is no longer used
   and can be deleted once the new key works.
3. Actions → "Lifecycle audit snapshot" → Run workflow once; confirm the data branch and file appear, and that the
   ChatGPT GitHub connector can read that branch/file (not testable from the repo).
4. The workflow also creates `apps/web/vercel.json` on the data branch (`{"git":{"deploymentEnabled":{"lifecycle-audit-snapshot":false}}}`)
   when missing (first creation or recovery) so Vercel never deploys it; an existing file is preserved and
   `snapshot.json` stays the only routinely updated file. `main`/feature-branch deployments are unaffected.
5. The workflow has no GitHub `schedule` trigger (only `workflow_dispatch`), so GitHub's 60-day inactivity disabling of scheduled workflows does not apply.
The ChatGPT audit must check `completeness.complete`, `generatedAt` age (`staleAfterHours`, 48) and a failed/missing
latest run before trusting the snapshot. The job holds no production write access; nothing here changes catalogs,
the tracker or `audit_status`.
A run retries only HTTP 502/503/504, network errors and timeouts (3 attempts, 30s then 60s apart). If all fail, or on any
other error, the run fails and the last published snapshot stays as it was.

**Lifecycle snapshot dispatch (Phase 14.5E; Vercel Schedules are authoritative since Phase 14.9)**

Vercel Schedule `lifecycle-snapshot-dispatch` (`apps/web/vercel.json`, `0 9 * * *` UTC = 09:00 UTC daily, GET; starts within the jitter window — ≤ 15 min after the scheduled minute) →
`/api/cron/lifecycle-snapshot-dispatch` → GitHub `workflow_dispatch` of `.github/workflows/lifecycle-audit-snapshot.yml` on `main`.
The route only dispatches; processing, validation, completeness, concurrency and the writeback to `lifecycle-audit-snapshot` stay in the workflow.
Timing: 09:00 UTC runs after the 02:00 park-hours and the 03:00 (WDW) / 06:00 (Disneyland Resort) lifecycle monitor schedules, so the snapshot sees the completed daily evaluations. Auth: `CRON_SECRET` (fails closed: unset → 500, bad header → 401, before any outbound call). Reuses server-only `GITHUB_PROBE_DISPATCH_TOKEN`; no new credentials.

- **200 `dispatch: "accepted"` = GitHub answered 204 only**, not workflow success (502 `failed` otherwise). Confirm in Actions → "Lifecycle audit snapshot" (event `workflow_dispatch`, started within ~15 minutes after 09:00 UTC) and the updated `lifecycle-audit/snapshot.json` (`generatedAt`) on `lifecycle-audit-snapshot`.
- **Production verification:** after deploy, check Vercel → project → Schedules for the entry, its execution history / function log for the 200 body, then the Actions run. Manual: `curl -H "Authorization: Bearer $CRON_SECRET" https://dwpapp.com/api/cron/lifecycle-snapshot-dispatch` (401 without the header).
- **Scheduling:** Vercel Schedules are the only scheduler; the workflow has no GitHub `schedule` trigger. `GITHUB_PROBE_DISPATCH_TOKEN` (fine-grained PAT, this repo only, **Actions: Read and write**; name kept for continuity) must stay set in Production.
- **Manual run:** Actions → "Lifecycle audit snapshot" → Run workflow.

**Vercel Schedules (Phase 14.9; replaces the legacy `crons` registration)**

All five scheduled jobs are Vercel **Schedules** (beta) declared under `schedules` in `apps/web/vercel.json`; the legacy `crons`
property is gone (keeping both would run every job twice). Each is a `path` target with `requestMethod: "GET"`, `timezone: "UTC"`
and no `jitter` (Hobby always uses 15 min; Pro/Enterprise default 1 min), so route code, query strings, `CRON_SECRET`
auth (`Authorization: Bearer`) and `maxDuration` are unchanged:

| Schedule name | Cron (UTC) | Path |
| --- | --- | --- |
| `park-hours` | `0 2 * * *` | `/api/cron/park-hours` |
| `entertainment-lifecycle-wdw` | `0 3 * * *` | `/api/cron/entertainment-lifecycle?window=wdw` |
| `entertainment-lifecycle-dlr` | `0 6 * * *` | `/api/cron/entertainment-lifecycle?window=dlr` |
| `catalog-lifecycle` | `0 23 * * *` | `/api/cron/catalog-lifecycle` |
| `lifecycle-snapshot-dispatch` | `0 9 * * *` | `/api/cron/lifecycle-snapshot-dispatch` |

Schedule names are permanent identity (renaming deletes the schedule and its history). Differences from Cron Jobs: (1) runs
start up to the jitter window (≤ 15 min) AFTER the scheduled minute, which keeps each run inside its resort-local
final window across DST (WDW 03:00–03:15Z = 22:00 EST / 23:00 EDT; DLR 06:00–06:15Z; catalog 23:00–23:15Z); (2) a missed
occurrence can be delivered late (expiry = jitter + the shortest interval, i.e. up to ~a day for these daily jobs) — lifecycle finality is decided from the actual
resort-local time of the observation against each park's window (a delayed run still inside the window is final, one outside it is provisional), never wrongly final, and all handlers are idempotent; (3) failed runs are not retried
(unchanged); (4) `CRON_SECRET` is captured from the deployment when it becomes current, so rotate it by updating the variable and
**redeploying** (a value with a trailing newline/invalid header characters fails the build with `INVALID_CRON_SECRET`);
(5) **environments:** static schedules are NOT production-only by configuration — Preview branches and custom environments
register them too but they start **inactive** and never run unless someone enables them (dashboard/CLI). Do not enable Preview
schedules against the Production database or `GITHUB_PROBE_DISPATCH_TOKEN`; (6) the `?window=` query only keeps the two
lifecycle paths distinct (the handler ignores it). Manage/verify in Vercel → project → **Schedules** (run now, enable/disable, execution history)
or `vercel schedules list|invoke|disable <name>`.

Cutover (no dashboard change needed beforehand): confirm Production has `CRON_SECRET` (and `GITHUB_PROBE_DISPATCH_TOKEN`) set, merge, and let the
production deployment become current — Vercel then creates the five schedules and stops the removed Cron Jobs together (the
Cron Jobs tab then lists none). Then, per schedule, **Run Schedule** once from Schedules (or `vercel schedules invoke <name>`) and
check the execution history/function log for the expected status (200/207 report bodies; `lifecycle-snapshot-dispatch` → `dispatch: "accepted"`), and
confirm for `entertainment-lifecycle-*` that both run and are not rejected as a duplicate path. Do not re-enable "Cron Jobs" in the dashboard.
Rollback: Instant Rollback (or promote the previous deployment) restores that deployment's static schedules — i.e. the old `crons` — and its
`CRON_SECRET`; Schedules created by this deployment are deleted when it is no longer current. Alternatively revert the commit and redeploy.

**Ask Tom** (server-only — never expose these as `NEXT_PUBLIC_*`)

- `TOM_API_URL` — Tom Railway API base URL
- `TOM_API_KEY` — Tom Railway API key
- `DWP_TOM_PROXY_KEY` — shared secret used by the server-side Tom proxy
- `DWP_CATALOG_API_KEY` — shared secret Tom presents (via the
  `x-dwp-catalog-api-key` header) to call the read-only
  `GET /api/catalog/query` catalog lookup endpoint

---

## 🧭 Contributing

See [`ROADMAP.md`](./ROADMAP.md) for phase history, active development and future direction.

See [`AGENTS.md`](./AGENTS.md) for repository conventions, scope discipline, and the correctness invariants (local-first/profile safety, canonical attraction identity, planned-closure enforcement, and Tom's read-only planner integration) that must be preserved when touching those areas.
