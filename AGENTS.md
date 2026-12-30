# AGENTS.md

## Repository layout & commands

- This is a pnpm workspace (`apps/*`, `packages/*`). The web app lives in
  `apps/web`; shared types/mock data live in `packages/shared`.
- Runtime baseline: Next.js 16, React 19, Node.js 24 (`.nvmrc`), pnpm 12
  (`packageManager`, pinned 12.21.0). `apps/web/package.json` and `pnpm-lock.yaml` are
  authoritative for actual dependency versions; do not rely on the
  versions named here. Next.js 16 uses Turbopack by default for
  `next dev` and `next build`.
- Next.js App Router lives in `apps/web/src/app`, not `apps/web/app`.
- pnpm 12 writes a leading `packageManagerDependencies` document into
  `pnpm-lock.yaml` (the pinned pnpm itself). pnpm 9 cannot read that
  lockfile (`ERR_PNPM_BROKEN_LOCKFILE`), so install must run through
  Corepack / the pinned version (on Vercel: `ENABLE_EXPERIMENTAL_COREPACK=1`;
  without it Vercel selects pnpm 9/10 from `lockfileVersion: 9.0`).
- Use filtered workspace commands rather than running app commands blindly
  at repo root:
  - `pnpm --filter web dev` — start the web app (port 3000)
  - `pnpm --filter web build` — production build; run before considering
    web app work complete
  - `pnpm --filter web start` — run a production build
  - `pnpm --filter @disney-wait-planner/shared typecheck` — typecheck the
    shared package
- There is no lint script, test runner, or CI-wired test suite in this repo
  today. Do not invent `test`/`lint` commands — if you add validation logic,
  follow the existing convention of dev-only `DEV_*_CASES` arrays (see
  `plansMatching.ts`, `plannedClosures.ts`) run manually from Node, not a
  test framework.
- Only document commands that actually exist in the relevant `package.json`.

## Documentation authority & roadmap

| Source | Authoritative for |
| --- | --- |
| Current repository code | Implementation truth |
| `AGENTS.md` | Engineering invariants and development workflow |
| `README.md` | Human-facing project overview |
| `ROADMAP.md` | Completed phases, active development, approved future direction, deferred features, product decisions |
| `/tom/help` | Living user-facing guide to Tom's capabilities (content: `apps/web/src/lib/tomHelpContent.ts`) |

`ROADMAP.md` maintenance rules:

- It is the living reference for product direction, phase history and sequencing. Consult it when
  planning a feature or establishing phase context; routine bug fixes do not require reading all of it.
- Update it when meaningful approved work merges or when Scott changes product direction.
- Keep proposed, in progress, verified, merged and deferred distinct. Unmerged implementation is never
  recorded as completed.
- Preserve established phase numbering and product decisions.
- Do not turn code findings into future commitments, automatically begin the next phase, or reopen a
  completed phase for speculative hardening.
- Keep technical invariants here and user-facing capabilities in `README.md` and `/tom/help`, not in the
  roadmap. Keep milestones concise; Git history and PRs are the development log.
- A future change to user-facing Tom features must update the Help Guide.
- Roadmap edits follow the same Git, PR and independent review workflow as other changes.

## Deployment

- Canonical production origin: **`https://dwpapp.com`**. Vercel builds a
  preview deployment for every branch (see README Development section);
  those preview URLs are previews only and must not be treated as, or
  assumed to behave like, the canonical production origin.
- Production `NEXTAUTH_URL` is `https://dwpapp.com`. Production
  passwordless (magic-link) auth flows should return through this
  canonical production domain.
- Prefer configuration/environment variables (e.g. `NEXTAUTH_URL`) over
  hardcoding the production domain in application code.

### Database schema deployment order

`apps/web/src/lib/db-schema.sql` defines the Postgres schema the app
requires (NextAuth tables, `user_plans`, `user_planner`,
`user_planner_revision_seq`, `user_planner_writes`, `user_profiles`,
`park_regular_hours` — durable verified ThemeParks regular park hours,
written opportunistically by `parkHoursStore.ts`; it has no fallback, so
migrate before deploy, and failures there never affect `/api/park-hours`;
`entertainment_lifecycle_evidence` / `entertainment_lifecycle_state` /
`entertainment_lifecycle_events` — Phase 14.5C lifecycle monitor tables, see
"Active entertainment lifecycle"; migrate before deploy, readers fail open;
Phase 14.8A adds `catalog_lifecycle_evidence` / `catalog_lifecycle_findings` (cross-catalog
provisional findings, see "Cross-catalog lifecycle detection"; migrate before invoking the monitor);
Phase 14.5D widens the state `status` check for legacy comebacks and adds
`entertainment_legacy_identity` (discovered legacy provider identities) — also
migrate before deploy; Phase 14.8D adds `provider_discovery_associations` /
`provider_discovery_rejections` / `provider_discovery_findings` /
`provider_identity_baseline` / `provider_only_lifecycle_state`, see "Provider discovery" — also
migrate before deploy, readers fail open).
It's kept safely rerunnable (`CREATE ... IF NOT EXISTS` /
`ADD COLUMN IF NOT EXISTS`), so fresh setup and migrating an existing
database both go through the same file — never hand-write a separate
migration for a database that already has data in it.

The migration command is `pnpm --filter web run db:migrate` (the
`db:migrate` script in `apps/web/package.json`, which runs
`apps/web/scripts/migrate-db.mjs`). It reads the target database from the
`DATABASE_URL` environment variable, applies `db-schema.sql` in one
transaction, then verifies the objects the sync endpoints need exist with
the expected shape. It exits non-zero and prints `FATAL:` on any failure
(missing `DATABASE_URL`, connection failure, apply failure, or a
partial/incompatible schema) rather than passing silently.

Rules whenever a change touches `db-schema.sql` (e.g. adding a
column/table an endpoint depends on):

1. **Migrate before deploying.** A schema-dependent migration must run
   against the target database *before* the deployment that depends on it
   goes live. Application code must never be live against a database that
   lacks its schema — the sync endpoints have no fallback for missing
   schema and fail at runtime (e.g. code needing `user_profiles` reaching
   Production before its migration made `/api/sync/profiles` fail).
2. **Migrate every database in use.** Production and Preview must each be
   migrated whenever they use separate databases; migrating one does not
   cover the other.
3. **A failed migration or schema verification blocks deployment.** Do
   not deploy/promote until `db:migrate` exits successfully against that
   environment's database.
4. **Never expose or commit `DATABASE_URL`.** Supply it only via the
   shell environment for the run
   (`DATABASE_URL=<target DATABASE_URL> pnpm --filter web run db:migrate`);
   never write a real connection string into the repo, docs, logs, or
   commit messages.
5. Re-running `db:migrate` against an already-migrated database is safe
   and a no-op — re-run it if in doubt before a deploy.

Migrations are run manually; there is no automatic migration step in the
build or deploy pipeline.

## Scope discipline

- Prefer small, isolated, phase-scoped changes.
- Preserve existing architecture; do not restructure modules or introduce
  new abstractions to make a change "cleaner."
- No unrelated cleanup, refactors, or dependency upgrades bundled into a
  feature/fix change.

## Single maintained source of truth

When DWP already has an authoritative internal dataset/helper for a piece
of information, every feature needing that information must consume that
maintained source rather than recreate or independently maintain it.

Before adding new metadata, mappings, aliases, or status data, first
search the repo for an existing maintained source. Extend that source if
necessary rather than creating a parallel one.

This applies repo-wide, including canonical identity/aliases,
resort/park/land metadata, Attractions, Dining, Entertainment, planned
closures, lifecycle/status, and future Experiences/seasonal data.
Consumers may decide presentation, but must not fork the underlying
maintained truth.

## Local-first + profile safety

Planner state (My Plans, Lightning Lane selections) is **local-first**:
localStorage is the source of truth, and cloud sync (when signed in)
mirrors it. Storage is **profile-scoped**: authenticated planner content
is account + profile qualified (`dwp:{userId}:{profileId}:{baseKey}`),
while signed-out/unqualified storage is profile-scoped
(`dwp:{profileId}:{baseKey}`) — see `apps/web/src/lib/profileStorage.ts`,
and `apps/web/src/lib/syncHelper.ts` (debounced push, sync status keys,
`pullPlanner()`). See "Sync architecture invariants" below for the
isolation rules and what is and isn't account-isolated.

Invariants that must be preserved when touching this area:
- Scheduled/debounced work that has not yet started (e.g. a pending
  `scheduleSync()` timer) must be cancelled on relevant profile/auth
  transitions, not allowed to fire for a stale profile/session.
- An already-running, origin-scoped operation (e.g. an in-flight
  `doPush()` fetch) may finish safely rather than being aborted —
  `cancelScheduledSync()` clears the pending timer, not an in-flight
  fetch. Its results and status writes must remain tied to the profile
  captured when it started (`syncHelper.ts` captures `profileId` at
  push-start for exactly this reason), and completion from one
  profile/session must never mutate another profile/account's planner
  content or identity-scoped sync state. (The profile-keyed UI metadata
  `status`/`lastError`/`lastSyncedAt` is tied to the captured profile but
  is not account-isolated — see Sync architecture invariants.)
- Preserve pull-before-push and stale-response protections around
  profile/auth transitions (e.g. `setSyncProfileId()` cancelling pending
  sync, `cancelScheduledSync()` on auth transitions, the caller pulling
  cloud state for a new profile before re-opening the sync gate).
- `/api/sync/planner` is the current combined (plans + Lightning) sync
  endpoint. For the `default` profile only, it falls back to reading the
  legacy plans-only data (`user_plans` table) directly whenever the
  combined row is missing or its `planner_json` fails to parse (no
  further shape/schema validation gates this fallback — syntactically
  valid but unexpected JSON, e.g. `null` or `{}`, does not trigger it),
  then write-through migrates/repairs it into combined storage — this
  fallback reads the legacy data itself, not the separate `/api/sync/plans`
  route. `/api/sync/plans` remains its own standalone legacy plans-only
  endpoint. Do not treat the legacy route as the primary sync path, and
  do not describe it as what `/api/sync/planner` calls internally.

### Sync architecture invariants

- **Account + profile isolation.** Authenticated planner content is keyed
  by account *and* profile: server rows by `(user_id, profile_id)`, and
  authenticated local planner content/sync-baseline storage by
  account-qualified keys (`dwp:{userId}:{profileId}:{baseKey}`; see
  `profileStorage.ts`, `syncHelper.ts`). Signed-out storage remains
  device-local (`dwp:{profileId}:{baseKey}`). One account's or profile's
  planner content, and identity-scoped sync operations and their
  in-flight results (identity captured at operation start, cancellation
  on auth/profile transitions, ownership checks), must never be
  readable, writable, or pushable under another's identity. This
  guarantee does NOT extend to the display-only sync metadata
  `dwp:sync:{profileId}:status` / `lastError` / `lastSyncedAt`: it is
  keyed by profile ID only and is UI/coordination state, not
  account-isolated, so accounts sharing an ID (e.g. `default`) on one
  browser share it and it can persist across accounts. Do not read it as
  account-specific sync state.
  The per-profile local-content-owner marker (`getLocalContentOwner` /
  `setLocalContentOwner` in `syncHelper.ts`) is a separate case: its key
  is also profile-ID-only, but its *value* is the owning account's id —
  deliberate identity-attribution evidence about the legacy/unqualified
  namespace. It has exactly two write boundaries, each only after the
  content is durably written: a successful safe legacy adoption copy
  (`adoptLegacyProfileValueIfSafe`), and a genuine user-originated edit
  that durably commits to a legacy/unqualified key
  (`commitOrdinaryLocalEdit` in `syncHelper.ts`). A normal authenticated
  planner pull is NOT a write boundary: pulls write account-qualified
  storage, which the marker does not describe, so Plans/Lightning
  intentionally do not set it after a pull. Safe legacy adoption
  (`decideLegacyKeyAdoption` in `profileStorage.ts`) and the
  foreign-content checks rely on it to keep one account from adopting or
  pushing another account's local content. Treat it as account-specific
  evidence, not display state, and preserve these two write boundaries (never
  set it speculatively before content is durable, and never set it after
  an authenticated qualified pull).
- **Active profile is device-local.** `dwp.activeProfile` is never
  cloud-synced. Only what value it may point at is corrected, against the
  current account's visible profile list.
- **Planner sync protections.** `/api/sync/planner` + `syncHelper.ts` use
  server revisions with a client `baseRevision` (stale first-delivery
  writes are rejected with 409), client operation ids with a pending-op
  queue and replay/status lookup (`opStatuses`), a confirmed-baseline
  record per domain, conflict/recovery handling, and durable local-commit
  helpers. Do not bypass these with direct localStorage writes or
  unconditional pushes; pull-before-push and destructive-first-sync
  prevention still apply.
- **Profile registry is separate.** `user_profiles` (via
  `/api/sync/profiles`, reconciled client-side by `profileRegistrySync.ts`)
  syncs profile *identity metadata* (id + name) across an account's
  devices. It never carries planner content and has no
  revision/pending-op machinery. Profile deletion is NOT synchronized:
  no code path sets `deleted_at` and there is no delete endpoint, so a
  delete stays device-local, recorded per account on that device
  (`markProfileLocallyDeleted` in `profileStorage.ts`) to keep it from
  being re-discovered there. The `deleted_at` column and the
  tombstone-aware read/adoption logic are groundwork only — never
  document or rely on them as a cross-device delete path. Planner network sync
  and registry reconciliation are separate endpoints/systems with
  independent revision/reconciliation machinery — neither calls into the
  other's sync path. They are not fully decoupled, though: safe legacy
  adoption intentionally consults profile-registry provenance
  (`isProfileUnclaimedByOtherAccount` over the local registry state) plus
  the current user's ownership for cross-account safety; preserve that. Registry adoption is
  additive: a server-known id (active or tombstoned) is never overwritten
  or resurrected by a stale local copy, and a local id owned by a
  different account on this device is not adopted — except the canonical
  shared `default` profile (`CANONICAL_SHARED_PROFILE_ID` in
  `profileStorage.ts`), which is exempt from that cross-account
  exclusion: every account legitimately has its own `default`, so one
  account's registration of it must never block another's. Its planner
  content stays isolated by account + profile like any other id.
- **Root authenticated-lifecycle guards.** `SessionProviderWrapper.tsx`
  (mounted once in the root layout, before page children) owns the
  global, page-independent *baseline* authenticated lifecycle: correcting
  the active profile (`ensureActiveProfileVisible`), safe legacy adoption
  of unqualified local data into account-qualified keys
  (`adoptLegacyProfileValueIfSafe`), and starting registry
  reconciliation. While the session status is `loading` (unresolved
  identity), active-profile correction, legacy adoption, and
  reconciliation startup are all withheld, but the registry identity is
  still cleared (`setRegistryIdentity(null)`) so an in-flight
  reconciliation round from the prior account stops at its next
  currency check. Some page-level calls are intentional supplements, not
  duplicates, and must be kept: Plans/Lightning also call
  `adoptLegacyProfileValueIfSafe` (idempotent, safe to repeat) as part of
  retargeting their own storage identity, and Settings also calls
  `reconcileProfileRegistry` for a prompt UI refresh. Do not remove them
  on the assumption the root guards cover them; do not add new baseline
  lifecycle behavior to a single page — put it in the root guards.
- **Legacy compatibility.** Pre-account local data (unqualified keys,
  legacy `dwp.myPlans`-style values) and legacy server plans remain
  adoptable/readable only through the existing safe-adoption and
  fallback paths above, subject to the same isolation rules.
- Schema for all of the above lives in `db-schema.sql`; see Database
  schema deployment order.

## Planner identity / matching

Canonical attraction identity and alias resolution are shared behavior
used across live wait data and My Plans matching:
- `apps/web/src/lib/liveWaitApi.ts` — name normalization
  (`normalizeAttractionName`), resort alias maps (`ALIASES_WDW`,
  `ALIASES_DLR`), and canonical-identity dedupe for live Queue-Times data.
- `apps/web/src/lib/plansMatching.ts` — normalization (`normalizeKey`),
  tokenization, and alias maps (`ALIASES_DLR`/`ALIASES_WDW`) used to match
  user-entered plan text to attractions.
- `apps/web/src/lib/plannedClosures.ts` — closure entries keyed by
  `${parkId}:${normalizedAttractionName}`, matching `liveWaitApi.ts`'s
  normalization output.

Extend these existing matching/resolution paths when adding new naming
behavior rather than creating a feature-specific duplicate identity
system. When changing attraction identity or alias behavior, preserve
compatibility with import/export, cloud sync restore, and profile
duplication — those all depend on plan items continuing to resolve
against the same canonical identities over time.

## Attraction variants (Phase 14.3.1)

`apps/web/src/lib/attractionVariants.ts` is the single registry (keyed by
Queue-Times ride id) for one physical attraction published as several
simultaneous provider rows (currently only Guardians: Mission BREAKOUT! 329 /
Monsters After Dark 5146). Registered rows bypass the freshest-row dedupe in
`liveWaitApi.ts` and one variant is selected (one open → it; both open →
regular unless the regular row is stale/unusable; none → existing regular
behavior). Park hours only revert the DISPLAY NAME (`applyVariantParkHours`),
never status/wait. Planners get each variant's own record via
`expandVariantWaitRows`; `lookupWait` never substitutes the regular wait for an
alternate variant. Extend the registry rather than adding per-ride special cases.

Limited-run versions (Phase 14.10): a limited-run version of one physical ride is a
`seasonalAttractionOverlays.ts` record (same canonical id), never a new identity.
Records need an OFFICIAL (Disney-owned) start date; `endDate` stays `null` unless a
Disney-owned source states it (third-party-reported dates go in `note` only), so the
name follows the selected provider row and a finished run reverts by itself. Never
infer recurrence: a past run is history, a new run needs a new record. Name-based
aliases (`ALIASES_DLR` in `liveWaitApi.ts`, `plansMatching.ts`) fold the version name
into the canonical identity (Hyperspace Mountain → Space Mountain, Soarin' Over
California → Soarin' Across America). A version is registered in
`attractionVariants.ts` ONLY when Queue-Times publishes it as a separate
simultaneous row with a verified provider id (currently Guardians only); an
unverified id is never registered or guessed.
DEV checks: `runDevAttractionVariantCases()`, `runDevVariantNormalizationCases()`,
`runDevVariantPlannerCases()`.

Seasonal overlay eligibility (policy):
- An overlay requires a distinct, officially recognized ALTERNATE ATTRACTION NAME for the one physical ride.
- Seasonal music, soundtracks, decorations, lighting or theming alone do not qualify.
- Provider (Queue-Times/ThemeParks) naming supports verification but is not mandatory for an officially
  confirmed qualifying overlay.
- A promotional name for a music-only change does not automatically qualify.
- Explicit exclusions: Muppets Obligatory Holiday Overlay, Cosmic Rewind holiday soundtrack, and Alien
  Swirling Saucers holiday music. No overlay record or alias exists or may be added for them.
- Future Data Audits must respect these exclusions unless substantive new evidence changes eligibility.
- An older open-ended overlay record stops applying from Jan 1 of the season year of a later record with the
  same canonical id and name (`isSupersededOpenRun`), so confirmed boundaries of the newer run (e.g. Hyperspace
  Mountain 2027-04-01–2027-05-23) are never overridden by a stale provider name.


## Event-exclusive character meets (Phase 14.4C)

`apps/web/src/lib/eventExclusiveMeets.ts` lists verified, individually
identifiable stationary meets exclusive to a separately ticketed party
(explicit park + exact ThemeParks UUID, optional exact Queue-Times ride id).
Visibility reuses the party associations in `SEASONAL_PROVIDER_ONLY_EVENTS`
(`getSeasonalProviderEntertainmentRank` === "party-night"): shown the whole
resort-local day on confirmed party dates only, never required to be
OPERATING. ThemeParks verifies presence and supplies hours/performances;
Queue-Times supplies a wait only for the registered id (never substituted from
ordinary meets). Provider failure is "unavailable", distinct from absence.
Umbrella "Character Greetings" records and ordinary/roaming meets are never
registered. Providers are only called on confirmed party dates
(`/api/entertainment/event-meets`). DEV checks:
`runDevEventExclusiveMeetCases()`, `runDevEventExclusiveMeetsServiceCases()`.

### Non-meet event offerings (Phase 14.5D)

`EVENT_EXCLUSIVE_MEETS` also lists verified event-specific NON-meet records
(`kind: "entertainment"`: Stitchmas!, Reindeer Wranglers, Pixar Disco, Grand
Avenue Dance Party) — provider SHOW records whose own names carry the party and
that have no DWP catalog entry. Same identity rule (park + exact ThemeParks UUID,
`meetNameMatches` guard, party association in `SEASONAL_PROVIDER_ONLY_EVENTS`),
same date gating (confirmed party day only, registry-decided), same failure
semantics, same window/performance interpretation. They return as
`ParkEventMeets.offerings` (plus `confirmedMeets` / `confirmedOfferings`) and
render in a separate "Party Entertainment" section on Waits & Shows; "Party
Character Meets" is unchanged. Rules:
- Curated party shows (parades, fireworks, stage shows) reach Waits & Shows via
  the catalog + mapping and MUST NOT be registered here (a DEV case rejects any
  registered UUID that resolves to a catalog mapping). Grouping: on a confirmed
  party date the page moves the already-visible curated shows whose explicit
  `SEASONAL_ENTERTAINMENT_EVENTS` party association is confirmed today
  (`partitionPartyEntertainment`, `seasonalVisibility.ts`; "party-night" rank)
  into "Party Entertainment" beside the registered provider-only offerings;
  all others stay in regular "Entertainment". Each show appears exactly once;
  membership is never inferred from showtimes, names or park hours; a
  dual-association show (Frozen Holiday Surprise: Holidays season + MVMCP) is
  party only on a confirmed MVMCP date. The partition runs AFTER seasonal /
  inactivity / lifecycle filtering and never re-decides visibility.
- Never register umbrella "Character Greetings" records, ordinary/roaming
  meets, dining venues, or names matched fuzzily; never carry over a historical
  UUID without verifying the live record's identity (a renamed record is omitted).
- Confirmed offerings with no usable provider record (out of season, or never
  published) go in `PENDING_EVENT_OFFERINGS`: status (`pending_mapping` /
  `no_provider_record` / `unresolved` / `excluded`), tiered evidence
  (`official` = Disney-owned domains only), and next-season verification. It has
  no provider-id field, is never rendered (no static placeholder cards) and is
  not discontinuation evidence; provider absence out of season proves nothing.
- Section order (`getPartySectionOrder`, `entertainmentSectionKeys`): all three
  sections always render, each once. On a confirmed party date (registry,
  `getPartyNightEventIds`) the order flips from regular-first (Entertainment,
  Party Entertainment, Party Character Meets) to party-first (Party
  Entertainment, Party Character Meets, Entertainment) at the event's own start
  — the provider park-hours `TICKETED_EVENT` window described exactly "Special
  Ticketed Event" for that resort-local date (Early Entry never counts), compared
  as offset-aware instants; no hardcoded party hours. Missing/ambiguous start
  (no window, different starts, invalid window, other park/day payload),
  non-party dates and parks without a party stay regular-first. The page
  recomputes on its existing `displayNow` tick, so no reload or refetch is needed.
- A Queue-Times wait is shown only for an exact registered id with matching
  name (Stitch meet: 15402); ordinary rows are never substituted.
- Old API bodies without the new fields resolve as meets-only
  (`resolveEventMeetsResponse`). Smart Entry, planner catalogs, ordinary-day
  filtering and the lifecycle monitor are unaffected.

## Performance-day filtering (Phase 14.4.1)

Waits & Shows and default All Entertainment hide an entry for not performing
today ONLY when `EntertainmentShowtimeEntry.confirmedNoActivityToday` is true
(computed in `entryFromMapping`/`scanDayActivity`, `entertainmentShowtimes.ts`;
consumed by `seasonalVisibility.ts`). An empty showtimes array alone is never
evidence. Registry-confirmed party nights always stay visible; event browsing in
All Entertainment bypasses the rule; party meets are never filtered and show
Queue-Times status/waits only (never generic ThemeParks OPERATING/CLOSED). DEV
checks: `runDevPerformanceDayEvidenceCases()` plus the 14.4.1 cases in the
seasonal-visibility, event-filter and event-meet suites.

## History-assisted performance-day filtering (Phase 14.4.2)

ThemeParks `/entity/{parkId}/history/daily` (client: `getHistoryDaily` +
`historyAccess()` in `themeParksApi.ts`) is a CHANGE LOG: missing rows or
`showCount: 0` alone prove nothing. Access tiers (history requests only; live,
schedule and children calls never carry credentials):
- **Authenticated**: optional server-only `THEMEPARKS_API_KEY`, sent only as
  `x-api-key`; ≤ 30 days, provider pool 600/h. **Anonymous** (missing, blank or
  rejected key): ≤ 7 days, pool 60/h. The provider answers a window beyond the
  tier with 403 `HISTORY_WINDOW_EXCEEDED` and treats a bad key as anonymous; the
  client maps 401/403 to `unauthorized`/`history_window`, stops sending a
  rejected key for an hour, and the service (`entertainmentHistoryService.ts`)
  retries ONCE with the 7-day window (also when the long answer is paged).
  The key never appears in URLs, errors, cache keys, responses or logs.
- Budget: per-tier per-instance local caps (anonymous 50/h, authenticated
  300/h) plus the provider's `RateLimit-History-*` headers (stop at ≤ 5% of the
  pool until the reported reset) — local caps are never assumed to be global.
  One park-level request per park, cached 1 h (stale-if-error 24 h), fetched only
  when a first pass flags a `historyCandidate`; each tier keeps its own 429
  Retry-After backoff, separate from live.

`entertainmentHistory.ts` (pure) turns the window the provider ANSWERED into
per-ref evidence that can only veto hiding (today's row active) or corroborate a
clean, current live-empty day; it never overrides a verified live
performance/operating window. 7-day payloads use the "short" rules (the
anonymous fallback, unchanged); 30-day payloads use the "long" rules (recent-14-day
activity, weekday recurrence, intermittence rate, learned party nights matched to
the SAME event via `getPartyNightEventIds`). Thresholds, rationale and reliability
gates are in the `entertainmentHistory.ts` header. `entryFromMapping` sets
`confirmedNoActivityToday` when live is clean AND every mapped ref is supported by
the forward horizon (14.4.1) or history (`inactivityBasis`). Never hardcode show
schedules or exceptions; lifecycle detection is a later phase. Registered party
meets read "Special Ticketed Event" windows as operating hours on both pages via
`applyRegisteredMeetWindows` (`eventExclusiveMeets.ts`). DEV checks:
`runDevEntertainmentHistoryCases()`, `runDevEntertainmentHistoryLongWindowCases()`,
`runDevHistoryAssistedFilteringCases()`, `runDevHistoryAccessChainCases()`,
`runDevHistoryLongWindowFilteringCases()`, `runDevPartyMeetHoursConsistencyCases()`
(`entertainmentHistoryDev.ts`) plus the history-client cases in
`runDevThemeParksApiCases()`.

## Entertainment lifecycle registry (Phase 14.5A)

`apps/web/src/data/entertainmentLifecycleRegistry.json` is a Git-tracked
MAINTENANCE file for the recurring GPT Data Audit; types, validation and DEV
checks live in `apps/web/src/lib/entertainmentLifecycleRegistry.ts`. It is not
a second catalog: `ENTERTAINMENT_PLACES` stays the only identity/metadata
authority, and a record only points at an existing entry by exact canonical
`(parkId, name)` (key = `entertainmentMappingKey`; duplicates and unknown names
are rejected). Since 14.5C its `hidden` decisions are applied at runtime (only) by
`entertainmentLifecycleVisibility.ts`; there is still no Smart Entry/My Plans
effect, registry auto-edit or catalog retirement.

Active vs legacy: the identity may be in the ACTIVE catalog
(`ENTERTAINMENT_PLACES`) or the LEGACY catalog (read via
`getLegacyEntertainmentPlaces()`), so moving a confirmed discontinued show to
legacy never invalidates its audit record. Legacy records get identical
validation (park qualification, uniqueness, category, seasonal exemption,
confirmation/evidence rules) and are retained for AUDIT HISTORY ONLY:
`isEligibleForInactivityDetection()` is true only for active identities, so
future automatic inactivity detection and any runtime resurfacing must skip
legacy records. An identity lives in exactly one catalog, so one key is one
record regardless of catalog state.

Rules (enforced by `validateEntertainmentLifecycleRegistry`):
- `category` (regular | limited) only guides audits, must equal the catalog's
  availabilityType, and both use identical inactivity rules.
- Seasonal/holiday/festival/party offerings (availabilityType `seasonal`, any
  availabilityTheme, any `SEASONAL_ENTERTAINMENT_EVENTS` association) are
  exempt and cannot have records.
- Provider evidence is never confirmation and must list `coverageLimitations`
  (missing history/empty schedules alone prove nothing). `confirmed` needs a
  verification source with `independent: true`; `discontinued` requires
  `confirmed`; `returning` needs a `futureReturns` entry; a `hidden` decision
  needs a non-active/non-unknown assessment. Since 14.5C the decision is applied
  at runtime (restorable by verified performance unless `discontinued`; see
  "Active entertainment lifecycle").
- Records are never invented: each needs real source URLs/dates. Phase 14.5B
  populated the baseline (Disneyland: Paint the Night, Wondrous Journeys,
  Magic Happens Parade, Main Street Electrical Parade — inactive, hidden
  proposed; Mickey's Mix Magic — monitored, no registry hide, governed by the
  standard lifecycle rules). Seasonal
  entries such as "Disney on Broadway Concert Series" (associated with the
  Festival of the Arts) never get records.
- Announced-but-not-yet-running shows (Dec 2026: Remember… Dreams Come True and
  The Muppets Take Carthay Circle, both beginning 2027-02-19) are active catalog
  entries with NO provider mapping (none invented) plus a record with assessment
  `returning`, a confirmed `futureReturns.expectedDate`, and a `hidden` decision, so
  they are not shown as operating before the start. An unmapped show cannot be restored
  by a verified performance: the start-date review (`re_review_on_date`) flips the
  decision to `visible`. Never state an end date or showtimes the source omits.

**How the recurring audit reads it.** Read the file from `main`
(`apps/web/src/data/entertainmentLifecycleRegistry.json`). Unresolved records
are those whose `nextReviewAction.action` is not `"none"` (this includes every
`provisional` record — validation forbids provisional + `none`); work them
oldest `lastReviewed` first, honoring `dueBy` for `re_review_on_date`. Resolve a
record by updating its evidence/sources/`lastReviewed`/`confirmation` and
setting `nextReviewAction` to `none` once confirmed. Changes land on `main` only
through a reviewed commit/PR that keeps `runDevEntertainmentLifecycleRegistryCases()`
passing. `getUnresolvedLifecycleRecords()` implements the same rule.

**Future runtime-detection path (not built).** Vercel never writes repository
files. A later phase may have a detector persist candidate observations (same
shape as `LifecycleProviderEvidence`) to Postgres and expose them through a
server-key-protected, read-only endpoint (pattern: `/api/catalog/query`) that
the audit reads alongside the registry; the audit then proposes registry
changes via a normal commit/PR. Candidates are never auto-promoted and never
change visibility on their own. Defer tables/endpoints until a detector exists.

## Active entertainment lifecycle (Phase 14.5C)

Server-side automated hiding / resurfacing / re-hiding of ACTIVE regular and
limited entertainment (identical rules for both). Seasonal/holiday/festival/party
entries, legacy identities and unmapped shows are never evaluated (no provider
observation is ever inferred). Modules: `entertainmentLifecycleDetector.ts`
(pure rules), `entertainmentLifecycleMonitor.ts` (scheduled run),
`entertainmentLifecycleStore.ts` (Postgres), `entertainmentLifecycleVisibility.ts`
(the ONE hide-set both pages use), DEV checks in `entertainmentLifecycleDev.ts`.

- **Evidence** = one canonical show (`entertainmentMappingKey`, so provider
  editions like World of Color – ONE/Happiness! never fork identity) × one
  resort-local date, class `active` (verified current performance) | `inactive`
  (existing 14.4.1/14.4.2 `confirmedNoActivityToday` on a healthy park, or a
  validated history "dark" day) | `dormant` (mapped show's entity IS in the fresh,
  healthy feed with status CLOSED, no records, no performance) | `silent` (all
  entities ABSENT, or empty with another status, while the park is healthy) |
  `unknown` (failures, stale/partial/unhealthy, OPERATING-without-times, dropped
  or unrecognized records, weak coverage, missing history rows). "Healthy" = fresh
  current non-stale payload with ≥ 3 PROVIDER entities (any type, `providerCoverage.publishedEntities`,
  the same `countEntitiesActiveToday` the history gate uses) publishing today — so parks
  with few curated shows (EPCOT, DCA) are judged by the whole feed. If the validation layer
  discarded any provider entities (`providerCoverage.droppedEntities > 0`), an absent mapped
  ref is `unknown`, never silent/dormant (a malformed record is not absence). Unknown days, outages
  and elapsed time never count.
- **Hide**: ≥ 21 distinct resort-local dates in the rolling 30 classed `inactive`
  OR `dormant` (or `silent` — sustained absence from a fresh, healthy feed — once
  identity is established: a verified performance was ever observed, kept in
  `last_active_date`, OR the show's canonical provider mapping is validated via
  `isMappingIdentityEstablished`: mapped, structurally valid, every ref owned only
  by that entry; unmapped/ambiguous mappings never qualify, so an already-stale
  catalog show is hideable without a post-deploy performance), counting
  only dates after the latest active-cycle reset. A date has one class, so mixed
  evidence never double counts. The hide is provisional, with a durable `auto_hide`
  event (dates, bases, coverage limitations). **Silence warning** (unchanged
  threshold): ≥ 10 silent/dormant days → audit flag + secondary history evaluation
  (backfills validated dark/performed days; one cached park-level request); silence
  alone never hides. **Restore**: a verified active day newer than the cycle reset
  un-hides and resets the cycle (old evidence cannot re-hide; a later 21-of-30
  pattern can). Future-return announcements are never an input.
- **Registry**: a reviewed `hidden` decision is RESTORABLE by a verified
  performance when the assessment is not `discontinued` (inactive/suspended/
  returning), even if `confirmed`: the monitor persists `registry_restored_at`
  (+ `registry_restore` event, `registry_conflict` flag, cycle reset) and
  the registry JSON is never edited; the audit decides. After that the show follows
  the normal lifecycle (can be auto re-hidden). `discontinued` is locked (a
  performance only raises a `registry_conflict` event); legacy and seasonal
  identities are never evaluated or restored. Requests also un-hide immediately on
  a performance in the response the page already holds.
- **Day boundaries**: a day's NEGATIVE observation is final only when made in the
  resort-local window [22:00, 24:00) (`isDayEndWindow`, DST-safe via Intl); an
  earlier one is stored provisional (`is_final = false`) and never counts. A final
  row replaces a provisional one; `active` is always final and never replaced.
  Cron therefore runs twice daily (each run covers all six parks; a park's rows
  are final only in ITS window): 03:00 UTC (WDW) and 06:00 UTC
  (Disneyland Resort), as Vercel Schedules (`entertainment-lifecycle-wdw` / `-dlr`, Phase 14.9) — a schedule starts
  within its jitter window (≤ 15 min; Hobby always 15) AFTER the scheduled minute, and each full hour stays inside
  [22:00, 24:00) local across DST (WDW 22:xx EST / 23:xx EDT; DLR 22:xx PST / 23:xx PDT); a run is final or provisional per park according to
  the resort-local time of the actual observation (`isDayEndWindow`), not whether delivery was late. Completed-day reconciliation = each date
  is finalized by its own in-window run; provisional rows are never promoted later.
- **Delivery**: `/api/entertainment/{showtimes,all}` attach `lifecycleAutoHidden`
  and `lifecycleRegistryRestored` (bounded, cached, fetched in parallel, fail-open:
  absent = unknown = nothing automatic hidden, registry hides stand). Pages call
  `getLifecycleHiddenNames` and apply the set to the normal list, event browsing,
  synthesized entries and the out-of-season toggle path; no toggle reveals it and
  no second filtering system exists.
- **Monitor**: `/api/cron/entertainment-lifecycle` (`CRON_SECRET`, fail-closed like
  park-hours), reusing the showtimes service so provider caching/history budgets
  are unchanged (twice-daily runs add at most the same cached live calls). Idempotent
  (duplicate/late deliveries safe: newer-evaluation-wins state writes, natural-key
  events, per-park advisory lock → `busy`).
- **Audit**: every hide/restore/silence-flag/registry restore or conflict is an
  `entertainment_lifecycle_events` row (`audit_status = 'unreviewed'`) with evidence
  + coverage limitations, readable via `GET /api/catalog/lifecycle-audit`
  (`x-dwp-catalog-api-key`). No automatic registry edits, catalog retirement or
  legacy restoration (14.5D legacy comebacks, 14.5E research audit).
- **Deploy**: run `db:migrate` against Production AND Preview first (it also upgrades
  a database that applied the first 14.5C revision: `is_final`, `dormant_days`,
  `registry_restored_at`, widened `day_class` check); the monitor needs the tables
  (it reports `db_unavailable` otherwise, never hides).

## Legacy entertainment comebacks (Phase 14.5D)

Automatic, provisional resurfacing of LEGACY catalog entertainment
(`getLegacyEntertainmentPlaces()`) on Waits & Shows and All Entertainment,
inside the 14.5C system (same monitor run/cron, lock, evidence table, state
table, events table, visibility module — no second cron or lifecycle system).
The legacy catalog, canonical identities, historical plans/sync and Smart Entry
exclusion are unchanged; a comeback is display-only until a reviewed catalog
restoration (14.5E audit).

- **Identity** has two sources, merged by `mergeDiscoveredLegacyIdentities`
  (`themeParksEntertainmentMapping.ts`): (1) the manual
  `LEGACY_ENTERTAINMENT_PROVIDER_MAPPING` — explicit, park-qualified, exact-name;
  a `mapped` entry is AUTHORITATIVE and discovery skips that show; (2) identities
  AUTOMATICALLY DISCOVERED by the monitor and persisted in
  `entertainment_legacy_identity` (below). Only identities that pass
  `isLegacyIdentityEstablished` (valid ids, owned by that one legacy entry, not
  claimed by any active mapping, no other legacy/discovered entry) are ever
  observed. Both shipped legacy shows are manually `unmapped` (verified
  2026-11-18: no provider record); they come back automatically once the provider
  publishes a matching SHOW. Registered/discovered ids are never provider-only in
  All Entertainment.
- **Identity discovery** (`discoverLegacyProviderIdentities`, run by the same
  monitor pass under the same per-park lock): only on a fresh, healthy,
  non-stale payload with nothing discarded. A provider entity is a candidate only
  when its name resolves through the maintained `resolveEntertainmentKey`
  (exact normalized canonical name or approved legacy alias — no fuzzy matching)
  to a legacy identity of THIS park that is not an active identity; it is accepted
  only as a SHOW with a canonical UUID owned by the park, the single candidate
  for that show, and unclaimed by any active mapping, manual legacy mapping or
  other persisted identity. Anything else (wrong type/park, malformed id,
  duplicates, conflicts) is flagged `legacy_identity_candidate` (deduplicated
  by identical evidence) and never persisted or surfaced. A provider UUID change
  supersedes the old identity only when the old entity is no longer published and
  the new one is the single clean match (`legacy_identity_change` event; evidence
  history stays under the same canonical show key); otherwise it is a conflict.
  An identity only lets the monitor OBSERVE: surfacing still needs the 7-of-14
  rule. Discovery failure (e.g. table not migrated) never blocks the active
  lifecycle; no catalog edit, registry edit or Smart Entry restoration. The monitor always captures the history answer (production default client included), so that re-normalization keeps the history evidence. After discovery the monitor re-normalizes the ACTIVE entries (and their observations) against the effective legacy registry, so a UUID a legacy identity claims is never also observed for an active show through a provisional association.
- **Evidence**: `observeLegacyParkDay` reuses the active classifier on
  `ParkEntertainmentShowtimes.legacyEntries` (separate from `entries`); a
  failed, stale-if-error or previous-day payload yields NO observation.
- **Comeback**: ≥ 7 distinct resort-local `active` dates (verified current
  performances) in the rolling 14 days, counting only dates after the latest
  legacy re-hide → state `legacy_comeback`, event `legacy_comeback`. **Re-hide**:
  exactly 21-of-30 (`evaluateShowLifecycle`, incl. day-end finality) → state
  `legacy_hidden`, event `legacy_rehide`; later cycles repeat. No silence flags or
  history backfill for legacy shows; registry decisions never apply.
- **Delivery/visibility**: `/api/entertainment/{showtimes,all}` attach
  `lifecycleLegacyComebacks` and `lifecycleLegacyIdentities` (fail-open: unknown
  surfaces nothing; the identity read is its own transaction so a missing table
  cannot affect the 14.5C state read) and build legacy entries from the effective
  registry; both pages use
  only `getLegacyComebackPlaces` / `mergeLegacyComebackEntries` /
  `findShowtimeEntry` (`entertainmentLifecycleVisibility.ts`), which re-validate
  identity and de-duplicate (id, name, provider entity). Waits & Shows retains the
  names across refresh failures like the hide evidence.
- **Audit**: `legacy_comeback`/`legacy_rehide` events (natural-key
  deduplicated, `unreviewed`) plus `legacyComebacks` in
  `GET /api/catalog/lifecycle-audit`; identity events `legacy_identity_discovered`
  / `_change` / `_candidate` use the same table.
- **Deploy**: run `db:migrate` against Production AND Preview first (widened
  `entertainment_lifecycle_state_status_chk`; new table
  `entertainment_legacy_identity`).
- DEV checks: `runDevLegacyComebackCases()`, `runDevLegacyIdentityDiscoveryCases()`
  (`entertainmentLifecycleDev.ts`).

## Cross-catalog lifecycle detection (Phase 14.8A)

Provisional, audit-only monitoring of Attractions and Dining (Experiences and non-park Dining are
`unsupported` = manual audit). Never hides, retires or edits a catalog entry; Entertainment lifecycle is unchanged.
Modules: `themeParksCatalogMapping.ts` (explicit park-qualified ThemeParks identity: `mapped` / `unmapped` with
reason / `unsupported`; exact-name or slug-verified only; drift = missing entity / type / parent, never a rename),
`catalogLifecycleDetector.ts` (pure rules + thresholds in its header), `catalogLifecycleStore.ts`,
`catalogLifecycleMonitor.ts`; DEV checks `runDevCatalogLifecycleCases()` (`catalogLifecycleDev.ts`, includes
`runDevCatalogMappingCases()`).
- Queue-Times stays the guest-facing wait provider; ThemeParks is supplemental, single-provider evidence (the two are
  correlated, never mutual confirmation). Provider CLOSED/REFURBISHMENT counts only while the park is verifiably open;
  a negative day is final only in the resort-local window [15:00, 24:00). Closures are reconciled against
  `plannedClosures.ts` via `isClosureStatusEnforced` (known -> `known_closure`, no closure flag, monitoring continues).
- Dining is identity-drift only (provider restaurant status is sparse; missing hours/reservations prove nothing).
- `/api/cron/catalog-lifecycle` is scheduled daily at `0 23 * * *` UTC (Phase 14.8B, `CATALOG_CRON_SCHEDULE`): 18:00 EST /
  19:00 EDT (WDW) and 15:00 PST / 16:00 PDT (DLR), inside the final window [15:00, 24:00) at both resorts all year, also for
  any delivery within the schedule's jitter window (≤ 15 min). Early-closing parks (e.g. AK) may read "park not open" → unknown, never closure.
- Deploy: run `db:migrate` against Production AND Preview before invoking the monitor.

### Refurbishment intelligence & status (Phase 14.8B)

`refurbishmentIntelligence.ts` (pure; DEV: `runDevRefurbishmentIntelligenceCases()` in `refurbishmentIntelligenceDev.ts`).
`plannedClosures.ts` stays the only closure authority; nothing edits it or invents a reopening date (`reopeningDate: null`).
- **Display** (`resolveClosureDisplay`, used by `liveWaitApi.ts`; enforcement via `isClosureStatusEnforced` unchanged):
  PERMANENT enforced → CLOSED, never overridden (the old sanity override no longer applies to it). TEMPORARY enforced →
  CLOSED with `AttractionWait.refurbishment = true` (badge "Refurbishment", no fallback caption) unless FRESH operating
  evidence (Queue-Times `is_open`, wait > 0, parseable `last_updated` ≤ 20 min old) → live status for that response only.
  Stale/missing-timestamp/wait-0/mock rows never override. Consumers pass `refurbishment` to `getWaitBadgeProps` /
  `getFallbackStatusLabel` (Wait Times, My Plans, Lightning).
- **Findings** (provisional, audit-only, new `catalog_lifecycle_findings` types): `refurbishment_new` (provider REFURBISHMENT ≥ 7
  final days/14, no maintained record), `refurbishment_extension` (maintained TEMPORARY end passed, provider closed ≥ 2 final days
  after it), `early_reopening` (enforced TEMPORARY closure, provider OPERATING ≥ 2 distinct final days/7, no later closed day).
  Isolated/contradictory/stale/PERMANENT signals are held, never persisted. Enforced known refurbishments raise nothing.
  Deploy: `db:migrate` widens `catalog_lifecycle_findings_type_chk` (Production AND Preview, before deploy).
- **Audit/snapshot**: `/api/catalog/lifecycle-audit` adds `catalogFindings` (+ `group`, `provisional`) and `meta.catalog`
  `{available, limit, returned, total, truncated}`; the snapshot bridge REQUIRES them (unavailable/missing → exit 1, truncated →
  `complete: false`, exit 2) and retains `catalogFindings` additively (schemaVersion unchanged).

### Provider mapping + audit handoff (Phase 14.8C)

Integration cleanup only: no new cron, table, tracker, retirement path or Entertainment rule change.
- **Mapping re-verified 2026-12-02** against `GET /v1/entity/{park}/children`. In-park Dining entries whose provider
  name differs from the catalog name ONLY by a diacritic, a leading "The", or a trailing generic descriptor
  ("Restaurant", "Ristorante", "Restaurante", a subtitle, "at the Disneyland Resort") and that are the single non-lounge
  RESTAURANT in their park are mapped (14: Cosmic Ray's, Garden Grill, Via Napoli, Tutto Italia, Biergarten, San Angel
  Inn, Nine Dragons, Regal Eagle Smokehouse, 50's Prime Time Cafe, Hollywood Brown Derby, Tiffins, Tusker House,
  Carnation Cafe, Oga's Cantina (Disneyland)). Still `unmapped` with a specific reason: Living with the Land (the only
  provider record is the Glimmering Greenhouses tour), Space 220 (restaurant + lounge, placeholder slug), Tropical
  Hideaway (only "…Express"), and Rancho del Zocalo, Sunshine Seasons, Katsura Grill (no provider record). Never map by
  fuzzy match; Experiences stay `unsupported` (manual audit).
- **Monthly Data Audit consumption.** Read `lifecycle-audit/snapshot.json` on the `lifecycle-audit-snapshot` branch.
  First gate: `completeness.complete === true`, `generatedAt` within `staleAfterHours` (48), `eventsTruncated` /
  `findingsTruncated` false; otherwise report the gap and do not conclude "no findings". `findingsTotal: 0` means the
  catalog read succeeded with no findings (an unavailable catalog read fails the bridge, it is never "none").
  `catalogFindings` are PROVISIONAL, single-provider (ThemeParks.wiki) signals. Each carries a `findingType` (what to act on) and a coarser `group` (`closure_status`, `provider_coverage`,
  `identity`, `refurbishment_reopening`); filter refurbishment/reopening work by `findingType`, since all three types below
  share the group `refurbishment_reopening`: `refurbishment_new`
  (candidate for `plannedClosures.ts` ONLY if it meets the multi-month trip-planning guidance; confirm dates and scope
  against official Disney sources — never take a reopening date from provider data), `refurbishment_extension` (check the
  maintained TEMPORARY end date against an official announcement), `early_reopening` (confirm officially before shortening a
  closure) and `identity_drift` (entity missing / type / parent change → re-verify the mapping, not a closure). Verified
  items follow the tracker rules (open/advance an item only with sourced evidence; routine or unconfirmed signals create no
  record); catalog and `plannedClosures.ts` edits land by reviewed PR. Silence/hidden/legacy events are handled as in 14.5E.
- Operational evidence is limited to what the repo and GitHub expose (snapshot, Actions runs); Vercel Schedules history/logs and database
  contents need Vercel/DB access (README "Production verification").

## Vercel Schedules (Phase 14.9)

All five scheduled jobs are Vercel **Schedules** (beta; verified against vercel.com/docs/schedules 2026-12-02) declared under
`schedules` in `apps/web/vercel.json`. There is NO `crons` property any more — never re-add it or keep both (every job would run
twice); DEV checks (`runDevEntertainmentLifecycleDetectorCases()`, `runDevRefurbishmentIntelligenceCases()`) read the file and fail
on a legacy `crons` block, a non-GET method, a non-UTC timezone, or a changed expression/path/count. Schedule NAMES are permanent
(rename = delete + recreate with no history): `park-hours` `0 2`, `entertainment-lifecycle-wdw` `0 3` (`?window=wdw`),
`entertainment-lifecycle-dlr` `0 6` (`?window=dlr`), `catalog-lifecycle` `0 23`, `lifecycle-snapshot-dispatch` `0 9` (all `* * *`, UTC).
- Each is a `path` target with `requestMethod: "GET"` (the default is POST — never omit it) and explicit `timezone: "UTC"`; route
  handlers, fail-closed `CRON_SECRET` auth and `maxDuration` are untouched. Every schedule MUST keep `timezone: "UTC"` (never remove it, never change it to a
  resort/local zone: a named zone follows DST and would move the run relative to the UTC-anchored, DST-checked resort windows), and do not set `jitter` unless the plan is known: Hobby accepts only 15.
- **Timing model:** a run starts within the jitter window AFTER the scheduled minute (≤ 15 min), never before, so every
  [22:00, 24:00) / [15:00, 24:00) resort-local window proof still holds (DEV check covers +15 min on DST dates). A missed occurrence may be
  delivered late (expiry = jitter + shortest interval, ~1 day for these jobs); lifecycle finality is decided from the actual observation time against each park's
  resort-local window ([22:00, 24:00) Entertainment, [15:00, 24:00) catalog), not from whether delivery was late: a delayed run that still lands inside the
  window is final; one outside it is provisional, never wrongly final. Failed runs are not retried; handlers stay idempotent (duplicate delivery is possible).
- **Environments:** not production-only by configuration. Preview branches and custom environments register the same schedules in the
  INACTIVE state; they never run unless enabled. Never enable one against the Production database or `GITHUB_PROBE_DISPATCH_TOKEN`.
  Production deployments are the only ones whose schedules start active.
- **Secret:** `CRON_SECRET` is stored per deployment when it becomes current: rotate by editing the variable AND redeploying; rollback restores
  the rolled-back deployment's schedules and secret. It must contain no trailing newline (`INVALID_CRON_SECRET` build failure).
- Query strings in a static `path` pass the `vercel.json` schema (`^/`, ≤ 512) and mirror legacy `crons[].path`, but the docs do not describe them for
  schedules; the handler ignores `window`, so the only dependency is path distinctness. Verify once after cutover (README / PR notes).
- The snapshot workflow stays `workflow_dispatch`-only (no GitHub `schedule` trigger); the data branch `lifecycle-audit-snapshot` keeps its own
  `apps/web/vercel.json` (`git.deploymentEnabled` exclusion only, no schedules) — never add schedules to it.

## Provider discovery (Phase 14.8D)

Automated, provisional discovery/mapping/reconciliation that bridges provider data gaps BETWEEN monthly audits. It never
edits a catalog, maintained mapping, alias table, registry record, `plannedClosures.ts`, the tracker or the repository, and
creates no canonical identity. Reuses the existing Vercel Schedules (no new cron), provider budgets, Postgres and snapshot
bridge; no AI/MCP. Modules: `providerDiscovery.ts` (pure rules), `provisionalMapping.ts` (import-light effective mapping),
`providerOnlyLifecycle.ts` (pure), `providerDiscoveryStore.ts` (Postgres), `providerDiscoveryMonitor.ts` (steps run inside the
EXISTING per-park lock/transactions of `entertainmentLifecycleMonitor.ts` and `catalogLifecycleMonitor.ts`). DEV checks:
`runDevProviderDiscoveryCases()`, `runDevProviderOnlyLifecycleCases()`, and (scratch Postgres only)
`runDevProviderDiscoveryReviewFixCases()` (pure regression cases for the PR #238 review fixes), `runDevDiscoveryDecisionCases()`
(`providerDiscoveryDecisions.ts`), and (scratch Postgres only) `runDevProviderDiscoveryStoreCases(pool)` /
`runDevProviderDiscoveryStepCases(pool)` / `runDevProviderDiscoveryReviewFixStepCases(pool)` in `providerDiscoveryDev.ts`.

- **Provisional mapping.** Maintained data always wins: `effectiveEntertainmentMapping(provisional, maintained)` lets a provisional
  association fill ONLY an identity whose maintained disposition is not `mapped` and whose entity no maintained/legacy mapping,
  other provisional association or registered party offering claims. A provisionally mapped entity is claimed, so it is never
  also a provider-only card (no duplicate, no second identity). A later maintained mapping supersedes the provisional record
  (`planReconciliation`: same entity → supersede; other entity / entity claimed elsewhere → supersede + `mapping_conflict`).
- **Auto-apply rule (entertainment).** A provider SHOW is mapped only when its name resolves through the maintained
  `resolveEntertainmentKey` (exact/approved alias, never fuzzy) to a catalog identity of THIS park, it is the single candidate,
  has a canonical lowercase UUID parented to the park, and is unclaimed. Held, never mapped: registry `hidden` decisions
  (Muppets/Dreams Come True stay hidden until the registry's own review), stale-hidden provider-only records, duplicates, wrong
  type/park, malformed ids, rejected pairs, registered party meets/offerings, character meets. Discovery alone never un-hides.
  Attractions/Dining: exact normalized-name match of in-park ThemeParks children (`discoverCatalogChildAssociations`, honours
  maintained `unmapped` `heldReason`); consumed only by the audit-only catalog monitor. Queue-Times: stable ride id + baseline
  (ids that resolved through maintained data) → a renamed ride becomes a provisional ALIAS; the Queue-Times proxy route rewrites
  the alias name back to the baseline name (`applyProvisionalQueueTimesAliases`), so the client normalizer and wait authority
  are unchanged. Registered attraction variants are never aliased.
- **Atomic, bounded persistence.** An automatic association and its mandatory audit finding are ONE unit (`persistPairs`, inside the
  monitor's per-park locked transaction: a failing finding write rolls the association back). The per-run bound
  (`capDiscovery`, `DISCOVERY_MAX_FINDINGS_PER_PARK_RUN` = 40) counts only NEW finding keys, ranks association pairs first and DEFERS
  an association together with its finding — never an association without its finding, never a discarded finding; deferred pairs
  are re-discovered next run (deterministic order). The pure `discover*` functions are uncapped. `healMissingFindings` recreates the
  finding for any unreviewed provisional association that lacks one.
- **Name drift by stable id** (independent of name matching): every maintained or provisional ref still published under its UUID with
  a different normalized name is flagged — `new_alias` (name resolves nowhere/to the same identity) or `identity_drift` (name now
  matches ANOTHER catalog identity) — for entertainment (`2b` pass) and for attractions/dining (by UUID against `/children`). Nothing
  is remapped or overwritten.
- **Successive renames**: name-drift findings (`provider_name_changed` / `stable_id_now_resolves_elsewhere`) carry the OBSERVED normalized provider name in their key (`…|name:<name>`), so a stable id renamed again opens a new finding even after the earlier one was reviewed; an unchanged name keeps deduplicating.
- **Replacement UUIDs**: when every ref of a maintained OR provisional entertainment/attraction/dining mapping is absent from a
  healthy feed and exactly one unclaimed, in-park, correctly typed entity has the same exact name → `replacement_uuid_candidate`
  (several eligible, entertainment included → `mapping_candidate_ambiguous` for each, never several replacement candidates); never applied.
- **New dining candidates**: an in-park `RESTAURANT` first seen AFTER the park's baseline (`provider_identity_baseline`,
  `provider = 'themeparks'`, `canonical_id = 'dining-seen'`), with no catalog match/claim/rejection and not a lounge →
  `new_catalog_candidate` (dining). The first observation of a park only SEEDS the baseline (no flood from the curated-subset
  catalog); capped candidates are not baselined, so they surface on a later run. The Queue-Times baseline likewise keeps its previous
  row for a stable id whose `identity_drift` finding the cap deferred (baseline changes follow the findings that survive the cap).
- **Queue-Times alias hardening.** The proxy applies a provisional alias only while it is valid at request time
  (`applyProvisionalQueueTimesAliases` + `liveWaitApi` resolver): current name still equals the alias's recorded name, the MAINTAINED
  resolver does not already resolve it (maintained aliases/overlays always win), the ride is not a registered variant, and no other
  row already resolves to that attraction (canonical dedupe; lowest id wins among aliases). Only `name` is restored (original in
  `dwp_provider_name`); status/wait/timestamps are untouched. The catalog step reconciles aliases against each payload
  (`planQueueTimesAliasReconciliation`): maintained resolution supersedes (a different attraction also opens `mapping_conflict`);
  a ride renamed again is re-pointed and re-opened for review under a NEW finding key (`…|rename:<name>`), so a reviewed earlier finding never swallows it; a variant retires it. A superseded alias may be re-applied for a new rename.
- **Repository-maintained decisions** (no production-DB edits): `apps/web/src/data/providerDiscoveryDecisions.json`, validated by
  `providerDiscoveryDecisions.ts` (sourced evidence required; `canonicalId: null` = the entity for every identity). Opened by a
  normal reviewed PR. `rejected`: the match never recurs (merged with DB rejections in discovery), a provisional association for it
  stops being honoured at runtime at once (`readDiscoveryRuntimeState`, entertainment monitor, QT alias reader), and the next run
  retires it, writes a durable rejection and resolves its findings (`rejected_by_repository`). `confirmed`: the association is marked
  confirmed (applied pre-approved if it does not exist yet), its findings resolve (`confirmed_by_repository`) and never reopen; it keeps
  working until a maintained mapping lands. Reconciliation is idempotent; findings resolved by any review decision are never reopened.
  DB `audit_status` decisions still work as before.
- **Findings** (`provider_discovery_findings`, natural key `(park_id, dedupe_key, first_detected_date)`; unchanged discoveries only
  refresh `last_confirmed_date`). Types / groups: `auto_mapping_applied` (mapping), `mapping_candidate_ambiguous` (mapping),
  `mapping_conflict` (mapping), `identity_drift` / `replacement_uuid_candidate` / `new_alias` (identity), `new_catalog_candidate`
  (catalog_gap), `seasonal_data_missing` (seasonal). Every automatic association (including a Queue-Times alias, via `new_alias`)
  yields a finding; each carries category, park, canonical id/name, provider, entity id/name/type, evidence, limitations,
  `audit_status` (`unreviewed|confirmed|rejected`) and timestamps; all are PROVISIONAL, single-provider, never independent
  confirmation. Replacement UUIDs / name drift / conflicts are flagged, never overwritten. `new_catalog_candidate` needs a
  verified performance today (entertainment) or an open Queue-Times ride with a posted wait, excludes meets/party offerings,
  creates no catalog entry and leaves provider-only display unchanged (no dining candidates). `seasonal_data_missing` fires only
  for a CONFIRMED active seasonal window with no provider data (an UNMAPPED show is flagged only when no live SHOW of the park resolves to it through the maintained resolver) (entertainment rank `season`/`party-night`; confirmed overlay
  runs for attractions); it never infers overlay eligibility, names, dates or closures (Muppets/Cosmic Rewind/Alien Swirling
  Saucers exclusions stand).
- **Reconciliation (no catalog maintenance in this phase).** A reviewer either adds a record to `providerDiscoveryDecisions.json` through a reviewed PR (preferred) or
  sets `provider_discovery_findings.audit_status` (and, optionally, `provider_discovery_associations.review_status`) in the database; there is no write endpoint. The next monitor run
  (`reconcileDiscovery`) applies the decision: `rejected` findings
  write a durable `provider_discovery_rejections` row (`canonical_id ''` = every identity) that retires the association and
  suppresses re-discovery; `confirmed` marks it for adoption by a reviewed PR. Open findings are retained until reconciled
  (resolved ones stay readable for `DISCOVERY_FINDINGS_RESOLVED_DAYS` = 30).
- **Provider-only lifecycle** (All Entertainment `source: "provider_only"`, evidence `show_key = provider:{entityId}` in
  `entertainment_lifecycle_evidence`, state in `provider_only_lifecycle_state`). Same 21-of-30 final inactive/dormant days and
  day-end finality as 14.5C; unknown (outage, stale-if-error, partial/unhealthy feed, previous-day payload, unreadable
  timestamp, absent entity, or a feed where validation discarded entities — `absenceReliable === false`: no negative evidence, verified
  performances still restore) records nothing. STALE-RECORD rule: no performances, no published showtimes and provider
  `lastUpdated` ≥ 14 days old is a `stale` day (`PROVIDER_ONLY_STALE_RECORD_DAYS`); stale days NEVER count toward the 21 and
  hide on their own only at ≥ 7 distinct final stale days (`PROVIDER_ONLY_STALE_MIN_DAYS`) since the cycle reset. A verified
  current performance restores at once, resets the cycle (old evidence cannot re-hide) and, because lifecycle runs before
  discovery in the same pass, re-opens mapping eligibility. Routine hides/restores are NOT audit events. Pages: the API returns
  `lifecycleProviderOnlyHidden`; `filterProviderOnlyHiddenEntries` hides only persisted-hidden provider-only cards and shows
  any that perform in the response itself. Curated, seasonal and legacy lifecycle are untouched.
- **Operation.** Entertainment: after the 14.5C/D evaluation, same lock, same showtimes payload (no extra ThemeParks call),
  gated on a fresh, healthy, current-day payload with nothing dropped. Catalog: same `/children` payload plus ONE Queue-Times
  `queue_times.json` request per park per daily run (`QT_MIN_RIDES_FOR_DISCOVERY` = 8 rides; children ≥ `MIN_CHILDREN_FOR_DRIFT`).
  Findings per park per run are capped (`DISCOVERY_MAX_FINDINGS_PER_PARK_RUN` = 40; the rest re-surface, de-duplicated). The budget is ONE
  allowance per park per step shared by every stage (children, Queue-Times, reconciliation re-opens, seasonal gaps: `DiscoveryStepResult.findingBudget`);
  repository-decided and review-resolved findings (which can never reopen) are excluded before the cap, so they cannot starve new signals.
  A Queue-Times alias rename and its replacement finding are one unit: with no budget left the rename is deferred whole (the alias keeps its old
  name and open finding; re-planned next run). The catalog monitor, like the entertainment monitor, ignores repository-rejected provisional associations.
  Request-path readers fail open on EXPIRED state: the Queue-Times alias cache is never served past its TTL, and the lifecycle-visibility reader
  withholds provisional associations / provider-only hides once its refresh has failed (curated-lifecycle lists keep their existing stale-OK window).
  Everything is idempotent and fail-open: a discovery failure never changes the host monitor's result, an unreadable
  discovery store means "no provisional associations / nothing hidden", and a full provider outage touches no database.
- **Audit/snapshot.** `GET /api/catalog/lifecycle-audit` adds `discoveryFindings` and `meta.discovery`
  `{available, limit, returned, total, truncated}`. The snapshot bridge REQUIRES them (unavailable/missing → exit 1; truncated →
  `complete: false`, exit 2), so unavailable or truncated discovery coverage is never reported as zero findings; findings are
  retained additively (`discoveryFindings`, schemaVersion unchanged). The monthly audit treats `discoveryFindings` like
  `catalogFindings`: provisional prompts for verification, adopted only by a reviewed PR with sourced evidence.
- **Deploy.** Run `pnpm --filter web run db:migrate` against Production AND Preview BEFORE deploying (five new tables; the
  request path fails open without them, the monitors report discovery `unavailable`).

## Data Audit maintenance tracker (Phase 14.5E-A)

`apps/web/src/data/dataAuditTracker.json` is the ONE Git-tracked, validated ledger
of recurring Data Audit findings (types, validator, read helpers and DEV checks:
`apps/web/src/lib/dataAuditTracker.ts`). It is maintenance metadata only: no
runtime consumer, UI, table or endpoint, and not a catalog. Catalogs stay the
identity authority; `entertainmentLifecycleRegistry.json` stays authoritative for
entertainment lifecycle assessment/evidence/visibility decisions. A tracker item
points at a registry record with `lifecycleRegistry: true` (same park-qualified
identity) and never copies assessment or evidence fields; every registry record
must have exactly one such item (`registry_untracked`).

- **Exception-based, not a changelog.** The tracker records actual catalog
  discrepancies, investigation findings and significant catalog decisions
  only. Do NOT create records for ordinary features, refactoring, UI fixes or
  routine data refreshes (e.g. a new season's lineup for an already-covered
  show) — Git history and PR descriptions are the development log.
- **Update within the implementation PR.** A PR that addresses an existing
  finding updates that item in the same PR; a PR that implements a newly
  verified finding opens (if needed) and updates its item there. A verified
  finding may be marked `resolved` during final PR preparation (the resolution
  entry cites the PR in `relatedPrs`); the resolution reaches `main` when the
  PR merges. There is no routine requirement for a separate tracker-only
  closeout PR or post-merge verification (only when genuinely necessary).
  Permanent IDs and append-only history always apply.
- **Closeout workflow (Data Audit findings only).** It applies ONLY to Data Audit
  maintenance findings that require tracker resolution — never to ordinary features,
  bug fixes, refactoring or routine implementation. If the PR already exists and
  verification is complete, resolve applicable findings directly. If implementation is
  verified but the PR does not exist yet, leave them `pending_implementation`; the final
  report lists the findings awaiting resolution and asks Scott to confirm once the PR is
  open and review is complete. A simple confirmation ("good", "go ahead", "ready")
  authorizes closeout: discover the PR number if not given, resolve the applicable
  findings with dated evidence and the PR reference, run the tracker DEV and append-only
  checks, then commit and push to the same branch. Findings needing further
  investigation stay `open` or `monitoring`.
- **One item per canonical catalog item** (type + resort/park + name) with an
  opaque, permanent `trackerId` (`DA-0001`; next free id = `nextTrackerId()`).
  Reuse it for every later finding, resolution, rename (`renamed` entry +
  `formerNames`), Active↔Legacy move (`catalog_state_changed` entry) and
  reopening. Current and former names are globally unique. Catalog/lifecycle
  state is derived (`getTrackerCatalogState`), never stored: audit status ≠
  catalog status.
- **Audit status**: `open | monitoring | deferred | pending_implementation |
  resolved`, plus `action`, `lastReviewed`, optional `nextReview` {date,
  condition} (required for monitoring/deferred) and a finding `topic`. Resolved
  items keep full history and drop out of `getOutstandingTrackerItems()`.
- **History is append-only and significant-only** (`opened`, `reviewed` with
  evidence/decision, `status_changed`, `resolved`, `reopened`, `renamed`,
  `catalog_state_changed`), each with dated sourced evidence (public `url` or
  repository `ref` — nothing free-floating), decision and `relatedPrs`
  (`owner/repo#N`). Routine daily observations never create items or entries;
  a no-op review is advanced via `audit.lastReviewed` only.
- **Monthly reconciliation**: (1) list `getOutstandingTrackerItems()` (optional `asOf` date, default
  today); work items whose `nextReview.date` is already due first, then the rest
  by oldest `lastReviewed` (a future date never jumps the queue); (2) re-check each
  against `main` catalogs/registries; update `audit.*` and append a history entry
  only for a real change (new evidence, decision, status change); (3) resolve a
  lifecycle-backed item only after its registry record's `nextReviewAction` is
  `none`; (4) open new items only for newly verified findings (an `opened` entry needs
  sourced evidence) — never from
  memory or unrecoverable earlier trackers (the November 2 tracker is not
  reconstructed).
- **PR verification**: when a PR resolves or advances a finding, cite the PR in
  that entry's `relatedPrs` in the same PR (`pending_implementation` is for work
  whose implementation is not yet verified, not a required waiting state until
  merge). Run `runDevDataAuditTrackerCases()` and compare against `main` with
  `checkTrackerAppendOnly(previous, next)` (previous = `git show origin/main:<file>`):
  no removed items, edited history or changed identity.
- **Reopening**: only from `resolved`, via a `reopened` entry that increments
  `episode`, states `reopenReason` (`new_evidence` | `new_lifecycle_episode`) and
  carries evidence dated AFTER the resolution. Never edit the old resolution.

## Lifecycle audit snapshot bridge (Phase 14.5E-B1)

Read-only GitHub Actions bridge (`.github/workflows/lifecycle-audit-snapshot.yml`,
`apps/web/scripts/lifecycle-audit-snapshot{,.lib}.mjs`) from the protected
`/api/catalog/lifecycle-audit` to a sanitized Git snapshot on the dedicated data branch
`lifecycle-audit-snapshot` (`lifecycle-audit/snapshot.json`; never `main`, repo is PUBLIC).
It is a findings export only: not a tracker, registry or catalog, and it never edits
`audit_status`, catalogs, Smart Entry or visibility. Tracker/registry changes stay reviewed PRs.

- **Secrets**: `DWP_LIFECYCLE_AUDIT_API_KEY` (Actions secret; also a server-only Vercel env var) and
  `DWP_AUDIT_BASE_URL` (Actions variable). `/api/catalog/lifecycle-audit` alone accepts that dedicated key OR the
  legacy `DWP_CATALOG_API_KEY` (same `x-dwp-catalog-api-key` header; `lifecycleAuditAuth.ts`: blank/unset keys are
  never credentials, both unset → 500, timing-safe); other catalog routes and Ask Tom stay on `DWP_CATALOG_API_KEY`
  only. DEV checks: `runDevLifecycleAuditAuthCases()` (`lifecycleAuditAuthDev.ts`);
  triggers are `workflow_dispatch` only (no PR or GitHub `schedule` triggers). Vercel Schedules (Phase 14.9) are the authoritative
  scheduler: `/api/cron/lifecycle-snapshot-dispatch` (`0 9 * * *` UTC, after the park-hours and lifecycle schedules;
  `CRON_SECRET`, dispatch via server-only `GITHUB_PROBE_DISPATCH_TOKEN`) dispatches the workflow on `main`; `contents: write` is the only permission;
  the job has no database or production write access. The script prints no response bodies and aborts
  if the key appears in its output.
- **Sanitization**: shape-based (`sanitizeEvidence`): scalars/bounded arrays only, sensitive-looking keys
  dropped, URL/token-shaped strings redacted. Park-qualified identity = `parkId` + `showName`; `eventId` =
  `park:type:localDate:slug(show)` (the table's natural key, so a new episode on a new date is a new event).
- **Completeness/freshness**: API `meta` carries `generatedAt`, `eventLimit`, `eventsReturned`,
  `unreviewedTotal`, `eventsTruncated` (`?limit=` 1..1000, default 200). Events are retained additively
  (`firstSeenAt`/`lastSeenAt`/`inLatestFetch`); truncation publishes `complete: false` and fails the run;
  any API/auth/network/validation failure writes nothing (exit 1). Only HTTP 502/503/504, network errors and timeouts
  are retried (3 attempts, 30 s then 60 s); auth, configuration, redirect, other-status and validation failures are not. Consumers must check `complete`, `generatedAt`
  age and run status. DEV checks: `node apps/web/scripts/lifecycle-audit-snapshot.dev-cases.mjs`.

## Entertainment catalog reconciliation (Phase 14.6A)

Six-park audit of ThemeParks `/children` SHOW inventories against the active/legacy
catalogs, mappings and provider-only locations. Added (active catalog, explicit
mapping, tracker `DA-0006`–`DA-0010`): Mickey's Magical Friendship Faire (MK),
Feathered Friends in Flight! and Tree of Life Awakenings (AK, the latter
`seasonal` with deliberately NO event association, so it is neutral-ranked and
excluded from the 14.5C lifecycle monitor), Storytelling at Royal Theatre (Disneyland),
and Mulan's Lunar New Year Procession (DCA, `seasonal`, `lunar-new-year-dca`
association, intentionally UNMAPPED — no provider SHOW exists out of season; map
only after verifying the live record, never guess a UUID).
- Mapping a formerly provider-only show to the catalog REQUIRES deleting its row
  in `entertainmentProviderLocations.ts` (a DEV check forbids location rows for
  curated-mapped entities); its land then comes from the catalog entry.
- A catalogued, associated seasonal show makes its event a qualifying All
  Entertainment option for that park (DCA now lists Lunar New Year).

## Published performance schedules (Phase 14.6B)

`apps/web/src/lib/publishedPerformanceSchedule.ts` is the ONE reusable official-schedule model
(keyed by park + canonical entertainment name + season year + resort-local date; optional
`times` and performer/narrator names; sources + verification dates). It is not a catalog: records
point at an existing `ENTERTAINMENT_PLACES` entry by exact `(parkId, name)`, name their
`SEASONAL_EVENTS` event + `seasonYear`, and must equal that registry season window
(validator `validatePublishedPerformanceSchedules`). Covered: Disney on Broadway Concert Series
(Arts 2027), Candlelight Processional (Holidays 2026), Garden Rocks Concert Series (Flower &
Garden 2026) and Eat to the Beat Concert Series (Food & Wine 2026). Garden Rocks and Eat to the
Beat were promoted from provider-only to curated, mapped entries (SHOW UUIDs unchanged; their
provider-only rows were removed so no card is duplicated); Disney on Broadway has no provider SHOW
and stays unmapped. Candlelight was unmapped until Phase 15.3, when the provider published its
festival-named SHOW and it was mapped (see "Phase 15.3").

- **Three-valued resolution** (`getPublishedPerformanceDay`): `performance` (listed day inside the
  record's window), `no_performance` (inside a `complete` record's window, not listed), `unknown`
  (everything else: no record for that season/year, outside every window, `partial` record).
  `complete` requires a quoted `completenessBasis` (the source publishes every performance date).
  Never infer daily performances from festival dates (Garden Rocks 2026 is NOT nightly), never
  carry a previous season forward (a date resolves only from the record whose own window contains
  it; Garden Rocks / Eat to the Beat 2027 and Candlelight 2027 are deliberately absent until
  Disney publishes them), never state a time the source does not state (`times: []` = confirmed
  date-only; Eat to the Beat/Garden Rocks 2026 are date-only). The Broadway finale nights (Feb 27–Mar 1,
  2027) inherit the run's official 5:15/6:30/7:45 PM times since Phase 15.3 (see below).
- **Authority.** For these offerings the official schedule decides Waits & Shows
  (`isEntertainmentHiddenToday`) and default All Entertainment
  (`applyAllEntertainmentSeasonalVisibility`) visibility: confirmed performance → shown (never out
  of season/inactive), confirmed non-performance → hidden regardless of ThemeParks and of the
  out-of-season toggle, unknown → the existing seasonal/provider rules unchanged. ThemeParks.wiki
  is supplemental: it cannot hide a confirmed performance day or reveal a confirmed
  non-performance day. Festival filtering (`getAllEntertainmentEventEntries`) is unchanged — it
  retains the associated show on every day; cards add official lines via
  `getPublishedScheduleLines` ("Official schedule: …", "No performance today (official schedule)",
  "Next: …" for the next confirmed date — trip planning, distinct from today's live showtimes; or
  "Last official run ended …; no newer schedule recorded" once a run is over) and
  replace the "Showtimes not tracked" placeholder only where such lines exist. All Entertainment
  cards for covered shows also offer a "View full schedule" / "Hide schedule" disclosure
  (`getPublishedFullSchedule`, same data/resolver): in-progress and upcoming seasons only (ended
  seasons are history, never a current schedule), dates grouped by identical performers/times and
  compacted ("Jan 15, 17–18, 21–22"), shared times shown once, date-only groups say "Times not
  published", each season links its official source.
- Official = Disney-owned domains only (validator). Seasonal association/windows, lifecycle
  exemption (festival-associated seasonal shows are never monitored), identity/aliases
  (`garden rocks`, `eat to the beat`), My Plans, Tom and `/api/catalog/query` keep using the same
  catalog/registry sources; planner ordering and Tom schedule context are intentionally unchanged.
- To add a season: append a record (sources, `verifiedOn`, window equal to the registry season,
  completeness basis), add/confirm the registry season (a routine season refresh needs no
  tracker record; update an item only if an audit finding exists), and run
  `runDevPublishedPerformanceScheduleCases()`, `runDevSeasonalVisibilityCases()`,
  `runDevAllEntertainmentEventFilterCases()`.

## Date-specific official schedules in My Plans (Phase 14.6C)

`plannerPublishedSchedule.ts` + `PlannerPublishedSchedule.tsx` show the active My Plans day's official
schedule (Phase 14.6B resolver only; no parallel model, no network, read-only: saved items, ordering, sync and
import/export are untouched). Rows: the day's PLANNED covered shows (canonical identity via
`getPlannerItemMetadata`) in every state — performance (times/performers; date-only says "times not
published"), confirmed no-performance, or "not published" (unknown) — plus unplanned covered shows of the
effective park only when a performance is CONFIRMED that date. Past/invalid dates show nothing. DEV checks:
`runDevPlannerPublishedScheduleCases()`.

- **Ask Tom** (`tomScheduleContext.ts`, Tom's merged contract tom-morrow-bot#198): `context.schedule.published_performances`
  = `{scope:"date_specific", source, days:[{dayId, dayLabel, date, park, shows:[{name, state, times?, performer_label?,
  performers?, note?}]}]}`, built synchronously from the SAME resolver through `getPlannerPublishedScheduleFacts` (shared
  with My Plans; no second model). Dated today-or-future planner days only; planned covered shows in any state plus the
  park's other covered shows with a CONFIRMED state (performance/no_performance); `unknown` is sent only for planned shows
  and never means "does not perform"; `times: []` = confirmed date-only; no times/performers on non-performance. Bounded
  to Tom's limits (8 days, 8 shows/day; Tom ignores the rest), one entry per day id, only contract fields. Tom reports
  `context_used: ["published_schedule"]`, which is NOT an attribution trigger (`scheduleUsedByAnswer` honors only
  "schedule"): official data never carries ThemeParks attribution. Today-only provider showtimes, park hours and planner
  ownership are unchanged. Change the shape only together with Tom's `_schedule_parse_published`. DEV checks: the 14.6C
  cases in `runDevTomScheduleContextCases()` (including a mirror of Tom's validation).

## Catalog taxonomy

- DWP's curated catalogs (Attractions, Dining, Entertainment, Experiences)
  are intentional product subsets, not mirrors of provider taxonomy or
  content. Provider entities (ThemeParks.wiki, Queue-Times) must not
  automatically become DWP catalog entries.
- Phase 12 convention (subject to reassessment after Phase 12):
  **Attraction** = a queue/repeating-cycle experience generally available
  throughout operating hours; **Entertainment** = a discrete scheduled
  performance where showtime is the useful planning constraint. An entry
  lives in exactly one active catalog — no duplicate active identities.
- Classification summary: wait-tracked rides and theater attractions that run
  on a repeating cycle with a live wait (Tiki Room, PhilharMagic, Country Bear,
  Turtle Talk, Zootopia: Better Zoogether!) → **Attraction**; scheduled or
  dedicated performances (shows, parades, fireworks, named nighttime
  projections) → **Entertainment**; workshops, non-wait-tracked theater
  experiences and curated self-guided exhibitions (Savi's Workshop, Droid
  Depot, Olaf Draws!, Once Upon a Studio Theater, Walt Disney Presents) →
  **Experience**. Provider (Disney, ThemeParks.wiki, Queue-Times)
  classifications inform DWP's classification but never dictate it: e.g.
  both Disney and ThemeParks class Once Upon a Studio Theater as an attraction,
  yet DWP lists it as an Experience because it has no wait row or showtimes.
  Reclassify one identity at a time on evidence (never by provider type or
  blanket rule); existing exclusions stand (character meets, roaming
  entertainment, umbrella locations, Muppets/Cosmic Rewind/Alien Swirling
  Saucers overlays). A reclassified identity carries
  `reclassifiedFromEntertainment: true` (Attraction: shared mock; Experience:
  `experienceSuggestions.ts`) so historical saved/imported/synced items with a
  stored `type: "entertainment"` still resolve through the shared
  `resolvePlannerItemEffectiveType`; its Entertainment catalog entry, provider
  mapping and lifecycle eligibility are removed (the Entertainment alias moves
  to the new catalog's alias map).
- Character meets and roaming entertainment stay excluded from the curated
  Entertainment catalog unless explicitly approved as exceptions.
- Provider-discovered content may be preserved (e.g. the `providerOnly`
  report) for broader/future catalog experiences without automatically
  entering curated planner/Smart Entry surfaces.
- Do not introduce a subjective "plan-worthy" inclusion rule.

## Wait/closure correctness

`apps/web/src/lib/liveWaitApi.ts`, `apps/web/src/lib/plannedClosures.ts`,
and the wait-times presentation layer are correctness-sensitive.

`plannedClosures.ts` deliberately splits two distinct concerns — do not
collapse them or use one in place of the other:
- `getClosureTiming()` — presentation only (whether a closure shows in the
  active Planned Closures list; permanent closures age out of this list
  after a retention window).
- `isClosureStatusEnforced()` — live status enforcement only (whether live
  wait data is forced to `CLOSED`). A permanent closure remains eligible
  for enforcement independent of whether it has aged out of the Planned
  Closures presentation — presentation lifecycle and enforcement
  eligibility are separate and must not be collapsed.

`liveWaitApi.ts` layers a sanity override on top of enforcement: when live
data clearly shows the ride operating (`is_open === true` and a positive
wait time), that credible live signal overrides closure enforcement rather
than being masked by it. Preserve this override when changing this area.

Fallthrough to Queue-Times live data is expected and correct whenever
`isClosureStatusEnforced()` is false (e.g. an UPCOMING closure that
hasn't started, or a TEMPORARY closure past its end date) — this is not
a bug. When changing this area, avoid regressions only where enforcement
is active: a known closure must not accidentally fall through to
Queue-Times and render as `DOWN`/`OPERATING` (misleading live status)
without going through the deliberate sanity override.

### Planned-closure data-maintenance scope

`plannedClosures.ts`'s manually maintained dataset is not intended to
mirror every routine Disney refurbishment or temporary maintenance
closure — it exists for closures that matter for trip planning:
- Generally prioritize extended/multi-month closures.
- Routine short-term maintenance closures of roughly a month or less
  normally should not be added.
- This is guidance, not a rigid duration cutoff — an unusually
  significant short closure may still warrant an entry when there is a
  clear trip-planning reason.
- A short closure that isn't manually maintained still surfaces
  correctly through the normal live/provider status path
  (`liveWaitApi.ts`) while it's happening; it doesn't need a
  `plannedClosures.ts` entry to be represented.
- Future catalog/data-maintenance audits should apply this guidance
  rather than proposing every short refurbishment as a planned-closure
  data update.

## ThemeParks.wiki provider

- `apps/web/src/lib/themeParksApi.ts` is the only ThemeParks.wiki client
  (server-side; never call the provider from browser code). Queue-Times
  remains the attraction wait provider; the DWP catalog remains canonical
  identity/metadata authority. ThemeParks UUIDs
  (`themeParksProviders.ts`) are integration metadata only.
- Never fabricate schedules/showtimes: valid-empty is `ok` with empty
  arrays, failure is a typed error; stale-if-error data is flagged.
- Any UI showing ThemeParks.wiki data renders `ThemeParksAttribution`.
- `getChildren(id)` (`/entity/{id}/children`, static 6h cache) is the
  identity-discovery source — `/live` omits dormant/seasonal entities.
- DWP Entertainment → ThemeParks UUID mapping lives only in
  `themeParksEntertainmentMapping.ts`: explicit, park-qualified (names repeat
  across parks), every active Entertainment entry mapped or intentionally
  unmapped with a reason, no runtime name-based remapping. Drift surfaces via
  `verifyEntertainmentMapping()` findings; provider-only SHOW entities are
  preserved in its `providerOnly` report, never auto-added to DWP catalogs.
- Park hours (Phase 12.4): ThemeParks `getSchedule()` → `parkHours.ts`
  (pure normalizer/display) → `parkHoursService.ts` → `/api/park-hours`.
  `OPERATING` is the park window; other schedule types are preserved and only
  labelled with the provider's own `description` (never inferred from `type`).
  `Closed` is derived only when provider data safely brackets the date (see
  `parkHours.ts` header); absence of `OPERATING` alone is `unknown`, shown as
  "Unavailable". Monthly follow-up requests happen only for potential closures.
  DEV checks: `runDevParkHoursCases()` / `runDevParkHoursServiceCases()`.
  Verified regular hours are persisted fire-and-forget (never awaited by the
  response) via `parkHoursStore.ts`, registered with the serverless request
  lifetime through `waitUntil` from `@vercel/functions` (keep this existing mechanism;
  do not swap it for Next's `after()` without an explicit phase).
- Exact-date park hours (Phase 12.6, My Plans): same `parkHours.ts` /
  `parkHoursService.ts` boundary, `/api/park-hours?parkId=&date=YYYY-MM-DD`
  (`ParkDateHours`; `getParkHoursForDate()` uses monthly `getSchedule()` for
  the date's resort-local month, adjacent months only when needed). States:
  `hours` / `closed` (same bracketing + freshness rules) / `not_yet_available`
  (future date with no published OPERATING on/after it in the fetched data —
  no horizon assumed, no extrapolation) / `unavailable`. Never treat a future
  date as "now". My Plans binds the active day's valid `dayMeta` date to its
  existing effective day park (`activeDayPark`) via `PlannerParkHours`; it adds
  no park selector. DEV checks: `runDevParkDateHoursCases()` /
  `runDevParkHoursForDateServiceCases()`.
- DEV checks: `runDevThemeParksProviderCases()` /
  `runDevThemeParksApiCases()` /
  `runDevThemeParksEntertainmentMappingCases()` (run manually; return failing
  labels).

## Tom integration

### Architecture

Disney Wait Planner integrates with Project Tomorrow (Tom) through a
server-side proxy.

Flow:

Browser
→ `/api/tom/ask`
→ Tom Railway API
→ Tom current-info engine

Never call the Tom Railway API directly from browser code.

### Environment variables

The following must remain server-only:

- `TOM_API_URL`
- `TOM_API_KEY`
- `DWP_TOM_PROXY_KEY`
- `DWP_CATALOG_API_KEY`
- `DWP_LIFECYCLE_AUDIT_API_KEY`

Never expose these through `NEXT_PUBLIC_*`.

### API contract

Unless a phase explicitly changes it, preserve the existing `/api/tom/ask`
request and response contract.

### Catalog query API

`GET /api/catalog/query` is the read-only, server-to-server catalog query
contract DWP exposes for Tom (see `apps/web/src/lib/catalogQuery.ts` for the
full contract and `apps/web/src/app/api/catalog/query/route.ts` for
auth/transport). DWP is the authoritative source for stable canonical
planner/catalog metadata (canonical identity/name, type, resort, park, land,
active vs. legacy lifecycle); Tom owns natural-language question
understanding and must translate a question into structured filters
(`name`/`type`/`resort`/`park`/`land`) before calling this route — DWP must
never inspect/parse Tom's natural-language question itself.

Preserve:

- Auth via the `x-dwp-catalog-api-key` header, checked against
  `DWP_CATALOG_API_KEY` with a timing-safe comparison — always required
  (unlike `/api/tom/ask`'s optional admin-only key), since this route has no
  legitimate unauthenticated/browser caller.
- Active-only results. Legacy (permanently closed/replaced) identities
  remain recognition/history-only for old saved plans and must never appear
  in normal catalog query results.
- Single-source-of-truth reuse: every result is read from the existing
  per-domain active catalogs and their existing alias/canonical resolvers
  (`mockAttractionWaits`/`legacyAttractions.ts`, `diningSuggestions.ts`,
  `entertainmentSuggestions.ts`, `experienceSuggestions.ts`). Extend those
  sources when metadata is missing — never fork a parallel catalog/alias/
  location table into this module.
- No free-text search, no writes, no natural-language parsing.

### Chat state

Tom chat persistence and stale-response protection are established
behavior — preserve them unless a phase explicitly modifies chat state
management. See `apps/web/src/app/tom/page.tsx` for current implementation
details before changing chat state handling.

### Schedule context (Phase 12.7)

`/api/tom/ask` adds `context.schedule` server-side via
`apps/web/src/lib/tomScheduleContext.ts`, built only from DWP's normalized
services (`getParkHoursForDate()`, `getParkEntertainmentShowtimes()`); Tom and
`plannerContextSnapshot` never consume ThemeParks.wiki directly. Park/date come
from the snapshot's existing `days[].park` + `dayAutoFallbacks` (no second park
authority). Showtimes are TODAY-ONLY and are never applied to a future planner
date. Fetching is bounded (dated today-or-future days only, deduped, capped);
failures degrade to `unavailable` and never block the ask. The whole
enrichment is optional and bounded by a 3 s deadline
(`SCHEDULE_ENRICHMENT_DEADLINE_MS`): past it, or on rejection, Tom is asked
without schedule context or ThemeParks attribution; late results are discarded.
Attribution: attaching schedule context does NOT attribute. `/api/tom/ask`
returns `meta.attribution` (provider attribution, distinct from research
`sources`; the Tom page renders linked `Powered by ThemeParks.wiki`) only when
provider-backed schedule data was sent AND Tom's response reports it used it
(`context_used` includes `"schedule"`); planner-only answers get none. My Plans
renders ThemeParks attribution once in the page footer, not inline. DEV check:
`runDevTomScheduleContextCases()`.

### Targeted showtimes lookup (Phase 12.8.1)

`GET /api/tom/showtimes?park=<ParkId>[&show=<name>]` is the planner-independent,
server-to-server lookup Tom uses for today's Entertainment showtimes (see
`lookupTomParkShowtimes` in `tomScheduleContext.ts`). Auth: required
`x-dwp-catalog-api-key` / `DWP_CATALOG_API_KEY`. DWP validates the structured
canonical ParkId only; Tom owns park/show identification and clarification.
Same today-only/rollover/mapped-only rules as the planner-derived enrichment
(shared `fetchParkShowtimesEntry`). Attribution: response carries
`meta.provider_backed`; Tom reports `context_used: ["dwp_showtimes_lookup"]`
and `/api/tom/ask` then returns `meta.attribution`.

### Park & Entertainment intelligence (Phase 15.1)

Four planner-independent, read-only, server-to-server routes for Tom, composed ONLY from existing maintained
services/resolvers (`apps/web/src/lib/tomParkIntelligence.ts`; thin routes under `app/api/tom/`). Auth is shared
(`tomApiAuth.ts`): required `x-dwp-catalog-api-key` = `DWP_CATALOG_API_KEY`, timing-safe, 500 unset / 401 wrong; each query
parameter may appear once (400). Park is a structured canonical `ParkId` (`mk|epcot|hs|ak|disneyland|dca`); DWP never
parses a question. Responses are `no-store`; provider failure/timeout is a 200 with `error`/per-day `unavailable`
(never fabricated, never "confirmed none"). All dates are resort-local; every payload carries `localDate`.
No new dataset, alias table, visibility rule, DB table or env var; `/api/tom/{ask,showtimes}`, `/api/entertainment/*` and
`/api/park-hours` are unchanged. Only extensions of existing sources: `getEntryEventAssociations`
(`allEntertainmentEventFilter.ts`, now also used by `getAllEntryEventIds`) and the exported `eventStateOnDate`
(`seasonalEntertainment.ts`).

- `GET /api/tom/entertainment?park=&[show=]` — TODAY only. `getParkAllEntertainment` + `getParkEventMeets` +
  `getLifecycleVisibilityState` (read first, like `/api/entertainment/all`; unreadable → `lifecycleKnown:false`, nothing
  automatic hidden, fail-open). `entries` = exactly what All Entertainment would list with the show-more toggle OFF (same
  predicates, same order: lifecycle → provider-only lifecycle → out-of-season → confirmed-inactive/official
  no-performance; legacy comebacks exempt from daily filters; a verified same-day performance overrides as on the pages);
  a DEV parity case guards this. `hidden` lists every non-listed show with `reason` (`lifecycle_hidden`,
  `provider_only_lifecycle_hidden`, `out_of_season`, `official_no_performance`, `confirmed_inactive_today`) and `liveRecord`.
  Entries carry source (`curated|provider_only|legacy_comeback`), land/venue/location, status, `incomplete`,
  performances, operating hours, provider status, maintained event associations + `rankToday`, `section`
  (`regular|party`) and the `official` block for shows with a published schedule. `eventMeets` = party meets/offerings
  (`available:false` on a party date is NOT absence). Optional `show` narrows by the canonical resolver (hidden matches
  reported; unmatched → `matched:false`). Attribution: `attributions` lists ThemeParks.wiki for any successful provider response, valid-empty included
  (`allEntertainmentPresentsProviderData`; `meta.provider_backed` is the stricter "usable facts present" flag), and Queue-Times when a
  meet wait is present. Overall deadline 9 s → `error:"unavailable"`.
- `GET /api/tom/seasonal-events?park=&[event=][&date=][&year=]` (park and/or event required) — registry only (no provider):
  festivals, holiday seasons, select-night parties, `admission` + `admissionRequirement`, every recorded season
  (historical/in-progress/upcoming, nulls stay null, `eventNights` null = unconfirmed), associated curated entertainment,
  `onDate` (past dates answerable and labelled `temporal`; unannounced seasons `unknown`) and `partyNight` for park + date.
- `GET /api/tom/performances?park=&[show=][&date=][&days=1-14][&full=1]` — official published schedules
  (Disney-owned sources; no provider): per day `availability` `performing|not_performing|unknown` (unknown NEVER means not
  performing), times (`[]` + performing = date-only), performers + `performerLabel`, season completeness/sources, `next`
  confirmed date, optional grouped `fullSchedule`. Official data outranks provider showtimes for covered shows.
- `GET /api/tom/park-hours?park=&[date=][&days=1-7]` — `getParkHoursForDate` per resort-local date: `regular` (provider
  OPERATING) and `additional` windows (early entry/extended/ticketed events) verbatim with the provider's own
  `description` as the only label (never inferred from `type`), `status` `hours|closed|not_yet_available|unavailable`
  (+ reason/stale/error) kept distinct, registry `partyEvents` context. Deadline 6 s → `unavailable/request_failed`.
- Tom reports usage via `context_used` signals `dwp_entertainment`, `dwp_seasonal_events`, `dwp_performances`,
  `dwp_park_hours` (constants in the module); `/api/tom/ask` attribution for `dwp_entertainment` / `dwp_park_hours` is wired
  in Phase 15.3 (see "Phase 15.3").
  Change response shapes only together with Tom's parser. DEV checks: `runDevTomParkIntelligenceCases()`
  (`tomParkIntelligenceDev.ts`).

### Park Intelligence repair (Phase 15.3)

- **Provider identity.** A provider SHOW that is the same show as a curated entry belongs in the entry's explicit mapping
  (`themeParksEntertainmentMapping.ts`), never left provider-only: an unclaimed SHOW is surfaced by All Entertainment as a
  provider-only card, so a name variant duplicates the show on every consumer (All Entertainment, showtimes, Tom). Mapping is the
  one fix point — no alias/fuzzy merging. EPCOT "Candlelight Processional" maps to
  `15041177-f4eb-4a2f-ba20-a143134e9694` ("… at EPCOT International Festival of the Holidays"); the Magic Kingdom plain-named twin SHOWs of
  Minnie's Wonderful Christmastime Fireworks (`42054821-…`) and Mickey's Most Merriest Celebration (`b036a7e0-…`) are second refs of their
  entries (like the Christmas parade), and so is the HS plain-named "Disney Holidays in Hollywood" SHOW (`e7ace92d-…`, Phase 15.7B).
  Audit method: unclaimed provider SHOWs whose normalized name equals or contains a catalog name,
  verified by park parent/coordinates; six-park `/children` audit 2026-12-21 found only these. Seasonal association, lifecycle
  exemption and official-schedule precedence are unchanged. DEV: the "15.3 parity" cases in `runDevTomParkIntelligenceCases()` and
  the 15.3 mapping case. Tracker: DA-0013, DA-0014, DA-0023, DA-0024.
- **Broadway finale.** Verified 2026-12-21 against the Disney Parks Blog schedule post: "Each night will feature three
  performances … 5:15 p.m., 6:30 p.m., and 7:45 p.m." for the run Jan 15–Mar 1, 2027, with the Feb 27/28/Mar 1 finale listed in the same
  schedule. The finale days therefore carry NO empty-time override (they inherit the season times); the Newsies note is kept and no
  performer is asserted (unannounced). Re-verify if Disney publishes distinct finale times.
- **Ask Tom attribution.** `lib/tomAskAttribution.ts` (`resolveAskAttributions`) decides `meta.attributions` (deduplicated
  `[{provider,name,url}]`; legacy `meta.attribution` stays the ThemeParks entry). Credit only for provider-backed signals in Tom's
  `context_used`: ThemeParks.wiki for `schedule` (with provider-backed context), `dwp_showtimes_lookup`, `dwp_entertainment`,
  `dwp_park_hours` (Tom reports those two only for responses with `meta.provider_backed === true`); Queue-Times only for
  `dwp_queue_times` together with `dwp_entertainment` (Tom sets it when the entertainment response's `attributions` list Queue-Times).
  `dwp_seasonal_events`, `dwp_performances` and `published_schedule` (registry/official) never attribute. DEV:
  `runDevTomAskAttributionCases()`.
- **Tom page rendering.** `lib/tomProviderAttribution.ts` (client-safe) holds the provider registry. The page shows "Powered by
  <ThemeParks.wiki> and <Queue-Times>" as deduplicated clickable names under the answer (canonical name/URL from the registry; a
  server or stored value cannot inject a link; legacy stored `themeParksAttribution` is migrated on read). Provider citations in the
  text ("Name (url)", "[Name](url)") collapse to the name, a bare provider URL renders as its name link, and provider sites are
  never link-preview candidates;
  Inline credits (review fix): a CREDIT LINE in Tom's text ("Data via ThemeParks.wiki and Queue-Times", "Source: …"; provider names only,
  `segmentTomAnswer`) renders its providers as clickable names in place and counts as credited — this is how Queue-Times is credited with
  current Tom, which does not emit `dwp_queue_times`. The footer (`footerAttributions`) lists only meta/stored providers NOT already credited
  inline, so each provider appears once; prose mentions and mixed lines (provider + non-provider) are plain text and credit nothing; official-only
  answers show no provider credit. Credit SEGMENTS inside a combined source paragraph ("Source for the official times: Disney's published schedule (url) · Data via ThemeParks.wiki (url) and Queue-Times (url).") qualify when an explicit lead-in ("Data via", "Powered by", "Courtesy of", "Source(s):") is followed by provider names that end the segment (end of line or a " · " / "|" / ";" / " — " separator); the official link and wording are untouched. Computed at render time, so stored history and legacy `themeParksAttribution`/`meta.attribution` data work unchanged. article/Disney URLs keep linkified text and previews. Tom's text is `white-space: pre-wrap`:
  headings, bullets, indentation and blank lines pass through untouched (verified with a long response at 1280 px and 390 px).
  DEV: `runDevTomProviderAttributionCases()`.
- **Tom requirements (not in this repo).** Report `dwp_entertainment` / `dwp_park_hours` in `context_used` only when the DWP
  response had `meta.provider_backed === true`; add `dwp_queue_times` when the entertainment response's `attributions` include
  Queue-Times; keep `dwp_seasonal_events` / `dwp_performances` for registry/official-only answers.

### Entertainment QA (Phase 15.7B)

A provider SHOW listed CLOSED with no times (not confirmed inactive) stays visible on All Entertainment and
`/api/tom/entertainment` (`providerStatus: "CLOSED"`); don't hide it for missing times. Ask Tom capabilities are described in
both `tomHelpContent.ts` and the Help modal in `app/tom/page.tsx`; keep them consistent, check new example
phrasings against Tom's `/api/ask` routing (several natural wordings fall through to web search), and don't claim Discord supports
DWP park-intelligence or planner answers. Tracker: DA-0026.

### QA repair (Phase 15.5A)

- **Full published schedules.** `getPublishedFullSchedule(…, { includePast: true })` (Tom `/api/tom/performances?full=1`
  only) lists every date of an in-progress/upcoming season, past ones included, with each group split into
  `pastDates`/`upcomingDates` (+ counts) and `omittedPastDates: 0`. The default (All Entertainment cards) is unchanged:
  remaining dates only, earlier ones counted in `omittedPastDates`. Ended seasons are excluded either way.
- **Canada Mill Stage identity.** ONE regular catalog identity, "Entertainment at Canada Mill Stage" (Disney's own venue
  heading), mapped to BOTH verified provider SHOWs (`6e70f3fb-…` year-round stage record, `ec3e507a-…` "Canada Pavilion –
  Canadian Holiday Voyageurs", identical showtimes, verified 2026-12-21; the stage's provider-location row was removed).
  Aliases (`canadian holiday voyageurs`, `canada pavilion canadian holiday voyageurs`, `canada mill stage`, …) fold into it.
  `seasonalEntertainmentDisplayNames.ts` is the entertainment counterpart of `seasonalAttractionOverlays.ts`: a record shows
  "Canadian Holiday Voyageurs" only inside its confirmed resort-local window (2026-11-27–12-30, Disney Parks Blog "Each day of the
  festival"); otherwise the canonical name. Presentation only — `entry.name`/ids/lookups stay canonical, pages use
  `getEntertainmentDisplayNameAt`, Tom entries carry `displayName` beside canonical `name`. The run-only Voyageurs record's
  absence outside the run is not incompleteness; inside the run a missing ref still is. ONE shared resolver decides ref
  eligibility per resort-local date (`filterEligibleProviderRefs` / `isSeasonalProviderRefOutOfRun`): `entryFromMapping` drops
  an out-of-run ref entirely, so showtimes, operating hours, inactivity evidence (`confirmedNoActivityToday`, forward horizon,
  history support) and lifecycle classification (`entry.provider`) never see it, and `historyBackfillObservations` takes a
  per-date `refEligibleOn` (a day uses only its eligible refs, so an expired ref neither adds activity nor blocks a valid day).
  New consumers of a mapping's `provider` refs must go through it. An EXPLICIT lookup by a seasonal act name
  (`resolveSeasonalNameLookup`: display name or provider spelling, never the canonical stage name) outside its confirmed run
  returns NO entries (never the stage's other act) and `requested_show.seasonal` `{status: in_run | before_run |
  outside_confirmed_run, runStart, runEnd, message}` on both `/api/tom/entertainment` and `/api/tom/showtimes` (the latter makes no
  provider fetch); the canonical stage name/alias keeps returning the stage. Planner/identity alias matching is unchanged. The stage has NO festival association (year-round, so lifecycle tracking stays active). Other acts
  on the stage (e.g. The Gabie Country Band, announced Jan 13–Feb 21, 2027) are different performances: no alias, no
  record, never inferred; a new run needs a new record with an official source. Tracker: DA-0025.
  DEV: `runDevSeasonalEntertainmentDisplayNameCases()` (`seasonalEntertainmentDisplayNamesDev.ts`).
- **Tom chat retry.** When a failed/rate-limited request restores the question to the input, `submitQuestion` removes that
  question's user bubble by message id (`dropFailedQuestionMessage`, `tomChatRetry.ts`), only in the existing same-session,
  same-identity restore branch; successful turns and other sessions' histories are untouched. DEV: `runDevTomChatRetryCases()`.

### Link Preview service

`/api/link-preview` performs server-side metadata fetching. Preserve:

- SSRF protections (blocked private/loopback/link-local IP ranges, DNS
  validation, public-host validation)
- Redirect validation (each hop revalidated, hop count capped)
- HTTP/HTTPS-only previews
- Graceful fallback (URL validation, upstream fetch, and metadata parsing
  failures resolve 200 with null fields rather than an error status)
- Rate limiting — an intentional exception to the graceful fallback;
  returns HTTP 429 rather than the 200/null shape. Preserve both
  behaviors distinctly.

### Planner context

Planner-aware context passed to Tom (`planner_context` /
`plannerContextSnapshot.ts`) is **read-only**. Tom may read planner data
supplied by Disney Wait Planner but must not modify planner data unless a
future phase explicitly introduces planner write capabilities. Preserve
planner privacy and minimize transmitted data.

Recognized plan items in `planner_context.plans` carry optional
`park`/`land` fields (see `PlannerContextSnapshotItem` in
`plannerContextSnapshot.ts`), resolved through the same canonical
`getPlannerItemMetadata` infrastructure My Plans itself uses — never a
separate inference table. Both are additive/optional: an item with no
resolvable catalog identity or resort context simply omits them rather than
guessing, and existing Tom versions that don't read these fields are
unaffected.

## Review guidance

When performing automated code reviews for this repository, prioritize
correctness and state-management issues over stylistic feedback.

Focus especially on:
- race conditions and stale async responses
- hydration order / client-server boundary mistakes (Next.js App Router)
- localStorage vs. cloud sync conflicts
- profile contamination (state, writes, or in-flight results leaking
  across profile or auth boundaries)
- debounce lifecycle bugs (timers not cancelled on profile/auth
  transitions, duplicate or reordered pushes)
- stale state overwriting newer state

Files frequently involved in state transitions:

- `apps/web/src/app/plans/page.tsx`
- `apps/web/src/app/wait-times/page.tsx`
- `apps/web/src/app/tom/page.tsx`
- `apps/web/src/app/api/tom/ask/route.ts`
- `apps/web/src/app/api/link-preview/route.ts`
- `apps/web/src/lib/syncHelper.ts`
- `apps/web/src/lib/profileStorage.ts`
- `apps/web/src/lib/liveWaitApi.ts`
- `apps/web/src/lib/plannedClosures.ts`
- `apps/web/src/app/api/sync/planner/route.ts`
- `apps/web/src/app/api/sync/plans/route.ts` (standalone legacy
  plans-only endpoint)

Ignore style-only feedback unless it affects correctness. Prefer
identifying production-impacting logic risks.
