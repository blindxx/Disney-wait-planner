# Disney Wait Planner Roadmap

Product direction, phase history and sequencing. This is not the engineering contract
([`AGENTS.md`](./AGENTS.md)), the project overview ([`README.md`](./README.md)) or the guide to what
Tom can do (in-app `/tom/help`). Where this file and the code disagree, the code is the implementation truth.

**Status terms:** *Proposed* (idea, not committed) · *In progress* (approved, not closed) ·
*Verified* (implemented and checked, not yet merged) · *Merged* (on `main`) · *Complete* (phase closed) ·
*Deferred* (deliberately not scheduled).

Last reconciled: December 30, 2026, against `main` at `c76b61d` (PR #244).

---

## Active development

### Phase 15 — Project Tomorrow: Expanded Intelligence — *In progress*

**Approved direction**

- Full Entertainment intelligence
- Seasonal events and announced dates
- Attraction overlays, variants and refurbishment information
- Official performance schedules
- Park hours, waits and live park intelligence
- Expanded date-aware planner awareness
- Discord and Ask Tom parity
- Reuse of DWP's authenticated APIs and provider infrastructure

ThemeParks.wiki MCP tools may help with investigation. MCP access from ChatGPT does not give Tom
production access to them.

**Merged slices** (DWP = this repository; Tom = the separate, private Tom repository)

| Slice | Repository / PR | Scope |
| --- | --- | --- |
| 15.1 | DWP #239 | Authenticated read-only Tom APIs: entertainment, seasonal events (including `onDate` and `year`), official performances, park hours |
| 15.2 / 15.2B | Tom #199, #200 | Tom integration of those APIs; live-QA repair of routing, identity, follow-up context and formatting |
| 15.3 | DWP #240 | Entertainment identity merging (including EPCOT Candlelight Processional), Broadway finale times, attribution |
| 15.4 | Tom #202 | Live-QA repair: park hours, full entertainment listings, schedule notes, provider credit |
| 15.5 / 15.5A | Tom #203, DWP #241 | Full published schedules, Canada Mill Stage identity, seasonal act names, Ask Tom retry, live-wait ownership |
| 15.6 | Tom #204 | Live-QA repair: follow-up context, live-wait follow-ups, named-day handling |
| 15.7A | Tom #205 | Wait scope, Queue-Times credit, mixed-park day wording |

The table lists only slices with a merged PR.

**Production QA:** on December 30, 2026, Phase 15.7A passed all four targeted groups: wait context, park
clarification, mixed-park wording and Discord attribution.

**15.7B — Entertainment QA, Tom Help and roadmap (DWP #245)** — *Reviewed, not merged*

- The two entries reported without showtimes (Cheers to the New Year, Marimba de las Américas) behave
  correctly: the provider lists them as closed, which does not confirm inactivity.
- The duplicate Disney Holidays in Hollywood card is fixed by mapping both provider records to one entry.
- `/tom/help` and the Ask Tom Help window describe the Phase 15 capabilities and what differs on Discord.

**Open before Phase 15 can be closed**

- No closeout has been declared; 15.7B still needs final QA.
- The README's Ask Tom section predates the Phase 15 capabilities.
- Discord parity is incomplete: live-wait follow-ups work on both surfaces, but Tom's DWP showtimes and park
  intelligence lookups are wired only into the Ask Tom request path.
- No DWP-to-Tom contract exposes attraction overlays, variants or refurbishment information.
- Data Audit item DA-0026 (the duplicate above) is resolved against reviewed PR #245; the resolution
  reaches `main` when that PR merges. DA-0013, DA-0014, DA-0023 and DA-0024 are resolved against merged
  PR #240.

---

## Upcoming (proposed)

### Planner Advisor / Suggestions — candidate Phase 16 — *Proposed, not committed*

- Help guests make informed planning decisions from verified catalog, planner, seasonal and schedule data.
- Needs its own investigation first.
- No invented travel times, durations, future waits or reservation availability.
- Automatic planner changes and broad optimization are **not** approved.

---

## Deferred / backlog

- **Day Templates:** local storage, save a day, create a day from a template, rename/delete management.
- **Arbitrary future-date Entertainment browsing** (official published schedules already cover some dates).
- **Broader Experience lifecycle automation**, pending reliable evidence.
- **Lightning Lane live data** investigation.
- **Historical crowd/reliability analytics** investigation.
- **Tom conversation UX**, to be re-tested against current Tom before any work; later Tom changes touch each
  area, but none is confirmed closed:
  - custom day label vs. park alias precedence
  - numbered choices
  - corrections
  - Discord multi-user isolation

Closed, not backlog: advanced entertainment category filtering was closed during Phase 14 without further
work, and general character-meet expansion is out of scope. The full Entertainment integration deferred
from 12.11.1 moved into Phase 15 (delivered for Ask Tom in 15.1/15.2).

---

## Completed phases

### Phases 1–8 — Original application and planner foundations

Today, Wait Times, My Plans, Lightning, Settings, profiles, local persistence, cloud sync, multi-day
planning, day metadata, backup/import/export and cross-day checks.

### Phase 9 — Planner content expansion

- 9.0 Content type foundation
- 9.1 Dining planner foundation
- 9.2 Entertainment planner foundation
- 9.2.1–9.2.3 Queue-Times duplicate handling, top-level ride processing, DCA Soarin' naming
- 9.3 Cross-day intelligence
- 9.4 Cross-day UX polish
- 9.5 Time conflict consistency
- 9.6 Custom entry type selector

**Experience planner foundation (9.x)**

- Experience became the fourth planner content type.
- Initial catalog: Savi's Workshop, Droid Depot, Bibbidi Bobbidi Boutique and Olaf Draws!
- Experience stays a small curated catalog; the current classification rule is in `AGENTS.md`
  ("Catalog taxonomy"). Ordinary character meets, tours, recreation and similar broad expansions remain
  excluded unless explicitly approved.

### Phase 10 — Project Tomorrow / Ask Tom

- 10.0 Protected Tom API
- 10.1 / 10.1.1 DWP proxy and hardening
- 10.2 / 10.2.1 Chat UI and polish
- 10.3 Local persistence, branding, New Chat and Discord handoff
- 10.3.1 Safe link preview cards
- 10.4–10.4.2 Read-only planner context and routing hardening
- 10.4.3 Help modal
- 10.4.4 Full Help Guide
- 10.4.5 Tom Help routing
- 10.5 Planner Insights / Tom Planner 5.x: structured routing, clarification, analytics, follow-ups, final cleanup

*Product decision:* Tom derives planner answers from saved information only. It does not invent missing
dates, times, meal intent, travel times or schedule feasibility.

**DWP ↔ Tom catalog integration:** DWP is authoritative for catalog identity and metadata, exposed through an
authenticated read-only API that Tom consumes instead of keeping a parallel catalog.

### Sync hardening — SH.0–SH.7B — *Closed*

Architecture baseline, account/profile isolation, safe legacy adoption, revision protection, durable
operation handling, cross-tab safety, profile registry and rename propagation, production cross-device QA,
documentation and sync UX. Final PRs #161–#164. Profile deletion remains device-local. Reopen only for
reproducible user-facing defects.

### Phase 11 — Day management and date foundation

- 11.0 Day lifecycle hardening
- 11.1 Duplicate Day
- 11.2 Ordered days and reorder
- 11.3 Planner date boundary verification

*Decisions:* stable day identity is independent of position, label and date; optional dates survive sync and
backup/restore; Day Templates were deferred.

### Phase 12 — Live schedule intelligence — *Complete October 22, 2026*

- 12.0 Resort-local time and DST
- 12.1 ThemeParks.wiki integration
- 12.2 Curated Entertainment mapping
- 12.3 Entertainment showtimes
- 12.4 Park hours
- 12.5 "Waits & Shows" rename (`/wait-times` route retained)
- 12.6 My Plans park hours
- 12.7–12.8.1 Tom schedule integration and audit
- 12.9 Documentation and Help Guide
- 12.10 Today dashboard enhancements and park-hours persistence
- 12.11 All Entertainment (#183)
- 12.12 Entertainment operating hours (#184, final merged slice, commit `412ec4d`)

*Decisions:* Queue-Times remains the attraction wait source, ThemeParks.wiki supplies supplemental
schedules, and DWP remains the canonical catalog authority.

### Phase 13 — Dark mode and appearance — *Complete October 22, 2026*

- 13.0 Theme foundation and Light/Dark/System preference
- 13.1 Today, Waits & Shows and All Entertainment
- 13.2 My Plans, Lightning, forms and dialogs
- 13.3 Ask Tom and Help
- 13.4 Final consistency and visual audit

### Phase 14 — Seasonal intelligence, lifecycle automation and Data Audit — *Complete December 2026*

- 14.1 Verified seasonal event registry
- 14.2 Date-aware Entertainment suggestions
- 14.3 / 14.3.1 Seasonal overlays and independent attraction variants
- 14.4 Seasonal visibility, event-exclusive character meets, event filters, provider reconciliation
- 14.4.1 Performance-day filtering
- 14.4.2 History-assisted filtering
- 14.5A–E Lifecycle registry, evidence-based hiding/restoration, legacy comeback detection, audit tracker,
  secure snapshots, scheduler infrastructure
- 14.6A–C Catalog reconciliation, official performance schedules, performer information, My Plans and Tom
  integration
- 14.7 Absorbed into other slices
- 14.8A–C Attraction/dining lifecycle detection, refurbishment intelligence, provider mappings
- 14.8D Automated catalog discovery and provisional provider mapping (#238, merged December 8)
- 14.9 Migration to Vercel Schedules (#233)
- 14.10 Limited-run attraction variants (#234, commit `2e7517d`, merged December 2)

The phase was closed on December 3, 2026; 14.8D merged afterwards under its 14.8 number. There is no
Phase 14.11.

*Decisions:* preserve canonical identity, historical plans and independent variant waits; never infer
unannounced seasonal recurrence; official published schedules take precedence over conflicting provider
observations.

### Supporting maintenance (completed)

- Planned closure lifecycle
- Carousel of Progress wait/closure integration
- Attraction alias and catalog maintenance
- Entertainment catalog reconciliation
- `AGENTS.md` and README refreshes
- Default profile rename
- Ask Tom input auto-focus

---

## Known technical debt (non-blocking)

Both were still present on December 29, 2026. Neither justifies reopening a completed phase.

- **Registry "Last synced" timestamp race:** a reconciliation round superseded by a newer one can drop the
  display timestamp for a change it already applied. Display only; no planner or profile data loss.
- **Light-mode park-status contrast (Today):** by color-token calculation, the "(may be outdated)" suffix is
  well below 4.5:1 and the gray status tone is marginally below it on the page background. Not visually audited.

---

## Ongoing maintenance

Maintenance is continuous and is not an unfinished development phase. Rules are in `AGENTS.md`; current
schedules are in [`apps/web/vercel.json`](./apps/web/vercel.json).

- Recurring Data Audit
- Seasonal dates and overlays
- Official performance schedules
- Catalog additions, retirements and comebacks
- Lifecycle monitoring and evidence
- Refurbishment and reopening verification
- Provider mapping and identity drift
- Automated audit snapshots and scheduling

Changes to maintained canonical catalogs require a reviewed PR.
