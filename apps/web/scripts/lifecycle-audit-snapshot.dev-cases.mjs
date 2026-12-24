// Phase 14.5E-B1 DEV checks (run manually; no test framework):
//   node apps/web/scripts/lifecycle-audit-snapshot.dev-cases.mjs   -> prints failing labels, exits 1 on any failure
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SnapshotError, assertNoSecret, buildSnapshot, discoveryFindingId, eventId, parseAuditResponse, parsePreviousSnapshot, sanitizeEvidence } from "./lifecycle-audit-snapshot.lib.mjs";

const NOW = Date.parse("2026-11-19T12:00:00Z");
const ev = (o = {}) => ({ parkId: "disneyland", showName: "Paint the Night", eventType: "auto_hide", localDate: "2026-11-10", occurredAt: "2026-11-11T06:10:00.000Z", evidence: { inactiveDays: 21, bases: ["x"] }, coverageLimitations: ["provider evidence only"], ...o });
const cf = (o = {}) => ({ parkId: "mk", itemKey: "attraction:big-thunder-mountain", itemName: "Big Thunder Mountain Railroad", category: "attraction", type: "refurbishment_extension", group: "refurbishment_reopening", status: "open", firstDetectedDate: "2026-11-15", lastConfirmedDate: "2026-11-18", resolvedDate: null, evidence: { maintainedEnd: "2026-11-13", reopeningDate: null, url: "https://x.test" }, limitations: ["single-provider evidence"], resolutionEvidence: null, auditStatus: "unreviewed", provisional: true, independentConfirmation: false, ...o });
const df = (o = {}) => ({ parkId: "epcot", dedupeKey: "auto_mapping_applied|entertainment|themeparks|epcot:joyful|60cd5f33-55a5-42f2-9f54-541db58149b8", type: "auto_mapping_applied", group: "mapping", category: "entertainment", provider: "themeparks", canonicalId: "epcot:joyful a celebration of the season", canonicalName: "JOYFUL! A Celebration of the Season", entityId: "60cd5f33-55a5-42f2-9f54-541db58149b8", providerName: "JOYFUL! A Celebration of the Season", entityType: "SHOW", status: "open", firstDetectedDate: "2026-12-08", lastConfirmedDate: "2026-12-09", resolvedDate: null, evidence: { basis: "unique deterministic name match", candidates: [{ entityId: "x", rejected: null }], apiKey: "nope" }, limitations: ["provider evidence only"], resolution: null, auditStatus: "unreviewed", reviewStatus: "unreviewed", provisional: true, independentConfirmation: false, ...o });
const body = (events = [ev()], meta = {}, findings = [], catalog = {}, discovery = [], disc = {}) => ({
  hidden: [], legacyComebacks: [], flagged: [], unreviewedEvents: events, catalogFindings: findings, discoveryFindings: discovery,
  meta: { ok: true, generatedAt: "2026-11-19T11:59:00.000Z", eventLimit: 1000, eventsReturned: events.length, unreviewedTotal: events.length, eventsTruncated: false,
    catalog: { available: true, limit: 1000, returned: findings.length, total: findings.length, truncated: false, ...catalog },
    discovery: { available: true, limit: 1000, returned: discovery.length, total: discovery.length, truncated: false, ...disc }, ...meta },
});
const throws = (fn) => { try { fn(); return false; } catch (e) { return e instanceof SnapshotError; } };

// ---- Fetch retries: the real CLI in a child process, with fetch scripted and backoff waits recorded, not slept. ----
const CLI = fileURLToPath(new URL("./lifecycle-audit-snapshot.mjs", import.meta.url));
const FAKE_KEY = "dev-retry-key-123";
const FAKE_HOST = "audit.invalid";
const PRELOAD = `
const steps = JSON.parse(process.env.FAKE_STEPS);
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...a) => ms >= 1000 ? (process.stderr.write("DELAY " + ms + "\\n"), realSetTimeout(fn, 0, ...a)) : realSetTimeout(fn, ms, ...a);
globalThis.fetch = async () => {
  process.stderr.write("CALL\\n");
  const step = steps.shift();
  const secretish = process.env.DWP_AUDIT_BASE_URL + " " + process.env.DWP_LIFECYCLE_AUDIT_API_KEY;
  if (step === "network") throw new TypeError("fetch failed " + secretish);
  if (step === "timeout") throw new DOMException("aborted " + secretish, "TimeoutError");
  const headers = { "content-type": step === "html" ? "text/html" : "application/json" };
  if (step === "body-drop") return new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), { headers });
  if (typeof step === "number") return new Response(secretish, { status: step, headers });
  const ok = JSON.parse(process.env.FAKE_BODY);
  ok.meta.generatedAt = new Date().toISOString();
  if (step === "meta-not-ok") ok.meta.ok = false;
  if (step === "catalog-unavailable") ok.meta.catalog.available = false;
  return new Response(step === "bad-json" ? "{" : JSON.stringify(ok), { headers });
};
`;
const PREVIOUS = `${JSON.stringify({ schemaVersion: 1, events: [] })}\n`;

function runCli(steps, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dwp-snapshot-"));
  try {
    const out = join(dir, "snapshot.json");
    writeFileSync(out, PREVIOUS);
    const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(PRELOAD)}`, CLI, "--out", out], {
      encoding: "utf8", timeout: 20_000,
      env: { ...process.env, DWP_AUDIT_BASE_URL: `https://${FAKE_HOST}`, DWP_LIFECYCLE_AUDIT_API_KEY: FAKE_KEY, FAKE_STEPS: JSON.stringify(steps), FAKE_BODY: JSON.stringify(body()), ...env },
    });
    const output = `${r.stdout}${r.stderr}`;
    return {
      code: r.status,
      output,
      calls: (output.match(/^CALL$/gm) ?? []).length,
      delays: [...output.matchAll(/^DELAY (\d+)$/gm)].map((m) => Number(m[1])).join(","),
      preserved: readFileSync(out, "utf8") === PREVIOUS && !existsSync(`${out}.tmp`),
      leaked: output.includes(FAKE_KEY) || output.includes(FAKE_HOST),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function retryCases(check) {
  for (const step of [502, 503, 504, "network", "timeout", "body-drop"]) {
    const r = runCli([step, "ok"]);
    check(`transient ${step} is retried once after 30s and recovers`, r.code === 0 && r.calls === 2 && r.delays === "30000" && !r.preserved && !r.leaked && r.output.includes("attempt 1/3 failed"));
  }
  const late = runCli([503, "network", "ok"]);
  check("third attempt can recover, with 30s then 60s backoff", late.code === 0 && late.calls === 3 && late.delays === "30000,60000" && !late.preserved && !late.leaked);
  const out = runCli([503, 504, "timeout", "ok"]);
  check("exhaustion stops at 3 attempts, exits 1 and preserves the previous snapshot", out.code === 1 && out.calls === 3 && out.delays === "30000,60000" && out.preserved && !out.leaked && out.output.includes("after 3 attempts (last: timeout)"));
  for (const step of [301, 400, 401, 403, 404, 500, "html", "bad-json", "meta-not-ok", "catalog-unavailable"]) {
    const r = runCli([step, "ok"]);
    check(`${step} fails immediately and preserves the previous snapshot`, r.code === 1 && r.calls === 1 && r.delays === "" && r.preserved && !r.leaked);
  }
  for (const [label, env] of [["missing key", { DWP_LIFECYCLE_AUDIT_API_KEY: "" }], ["non-https base URL", { DWP_AUDIT_BASE_URL: `http://${FAKE_HOST}` }], ["unusable key header", { DWP_LIFECYCLE_AUDIT_API_KEY: `${FAKE_KEY}\nx` }]]) {
    const r = runCli(["ok"], env);
    check(`configuration error (${label}) fails without any request`, r.code === 1 && r.calls === 0 && r.delays === "" && r.preserved && !r.leaked);
  }
}

export function runDevLifecycleAuditSnapshotCases() {
  const failures = [];
  const check = (label, ok) => { if (!ok) failures.push(label); };

  const p = parseAuditResponse(body(), NOW);
  check("valid response parses with stable park-qualified event id", p.events[0].eventId === "disneyland:auto_hide:2026-11-10:paint-the-night" && p.events[0].eventId === eventId(p.events[0]));
  check("meta.ok false rejected", throws(() => parseAuditResponse({ ...body(), meta: { ok: false } }, NOW)));
  check("error body rejected", throws(() => parseAuditResponse({ error: "Unauthorized", meta: { ok: false } }, NOW)));
  check("missing arrays rejected (never an empty publish)", throws(() => parseAuditResponse({ meta: body().meta }, NOW)));
  check("old API without completeness metadata rejected", throws(() => { const b = body(); delete b.meta.generatedAt; parseAuditResponse(b, NOW); }));
  check("stale/cached response rejected", throws(() => parseAuditResponse(body([ev()], { generatedAt: "2026-11-17T00:00:00.000Z" }), NOW)));
  check("eventsReturned mismatch rejected", throws(() => parseAuditResponse(body([ev()], { eventsReturned: 5 }), NOW)));
  check("inconsistent truncation flag rejected", throws(() => parseAuditResponse(body([ev()], { unreviewedTotal: 9, eventsTruncated: false }), NOW)));
  check("duplicate event identities rejected", throws(() => parseAuditResponse(body([ev(), ev()]), NOW)));
  check("bad parkId / eventType / date rejected", throws(() => parseAuditResponse(body([ev({ parkId: "../x" })]), NOW)) && throws(() => parseAuditResponse(body([ev({ eventType: "Bad Type!" })]), NOW)) && throws(() => parseAuditResponse(body([ev({ localDate: "11/10" })]), NOW)));

  const tr = parseAuditResponse(body([ev()], { unreviewedTotal: 1500, eventsTruncated: true }), NOW);
  check("truncation is surfaced as complete=false", buildSnapshot(null, tr, "2026-11-19T12:00:00Z").completeness.complete === false);

  const s = sanitizeEvidence({ ok: 1, apiKey: "abc", nested: { token: "t", fine: "v", deep: { a: { b: { c: 1 } } } }, link: "https://x.test/p?token=abc", url: "https://x.test", long: "A".repeat(300), blob: "QWxhZGRpbjpvcGVuIHNlc2FtZVF1aWNrQnJvd25Gb3hKdW1wc092ZXI", arr: Array(200).fill(1), n: NaN });
  check("sanitizer drops sensitive keys, redacts URLs/tokens, bounds size/depth", !("apiKey" in s) && !("url" in s) && !("token" in s.nested) && s.nested.fine === "v" && s.link === "[redacted]" && s.blob === "[redacted]" && s.long.length <= 241 && s.arr.length === 60 && s.n === null && !("deep" in s.nested && JSON.stringify(s.nested.deep).includes('"c"')));
  check("sanitizer keeps ordinary dates/counts/provider identifiers", JSON.stringify(sanitizeEvidence({ activeDates: ["2026-11-01"], entityId: "a1b2c3d4-0000-4000-8000-000000000001", n: 3 })).includes("a1b2c3d4"));

  // merge: additive, dedupe, new episode, retention
  const t1 = "2026-11-19T12:00:00Z", t2 = "2026-11-20T12:00:00Z";
  const s1 = buildSnapshot(null, parseAuditResponse(body([ev(), ev({ eventType: "silence_flag", localDate: "2026-11-05" })]), NOW), t1);
  const again = buildSnapshot(s1, parseAuditResponse(body([ev(), ev({ eventType: "silence_flag", localDate: "2026-11-05" })]), NOW), t2);
  check("repeat observation is deduplicated, firstSeenAt kept, lastSeenAt refreshed", again.events.length === 2 && again.events.every((e) => e.firstSeenAt === t1 && e.lastSeenAt === t2));
  const newEpisode = buildSnapshot(again, parseAuditResponse(body([ev({ localDate: "2027-02-01", occurredAt: "2027-02-02T06:00:00.000Z" })]), NOW), t2);
  check("same show/type on a new date is a distinct new episode (never merged away)", newEpisode.events.filter((e) => e.eventType === "auto_hide").length === 2);
  check("events absent from a later fetch are retained and marked inLatestFetch=false", newEpisode.events.length === 3 && newEpisode.events.find((e) => e.eventType === "silence_flag").inLatestFetch === false);
  const empty = buildSnapshot(again, parseAuditResponse(body([]), NOW), t2);
  check("an empty (valid) fetch never erases retained history", empty.events.length === 2 && empty.completeness.eventsInLatestFetch === 0);
  check("complete flag true for untruncated fetch", again.completeness.complete === true && again.completeness.retainedEvents === 2);

  check("corrupt/unknown previous snapshot refuses overwrite", throws(() => parsePreviousSnapshot({ schemaVersion: 99, events: [] })) && throws(() => parsePreviousSnapshot({ schemaVersion: 1, events: [{}] })) && parsePreviousSnapshot(null) === null);
  check("secret guard aborts when key appears in output", throws(() => assertNoSecret({ x: "supersecretvalue" }, "supersecretvalue")) && !throws(() => assertNoSecret({}, "supersecretvalue")));
  check("secret guard catches keys with JSON-escaped characters and short keys", throws(() => assertNoSecret({ showName: 'private"catalog\\key' }, 'private"catalog\\key')) && throws(() => assertNoSecret({ a: "xx abc yy" }, "abc")) && throws(() => assertNoSecret({ "k-secret": 1 }, "k-secret")) && throws(() => assertNoSecret({}, "")));
  const inSentence = sanitizeEvidence({ reason: `wrong_type: provider entityType is ghp_${"A".repeat(40)}, expected SHOW`, r2: `see ${"Zz9".repeat(20)} here`, r3: "Bearer abcdefgh12345678 sent" });
  check("token-shaped substrings are redacted inside sentences, surrounding text kept", !inSentence.reason.includes("ghp_") && inSentence.reason.includes("expected SHOW") && !inSentence.r2.includes("Zz9Zz9") && inSentence.r2.startsWith("see ") && !inSentence.r3.includes("abcdefgh"));
  check("ordinary evidence text (dates, UUIDs, reasons) is not over-redacted", sanitizeEvidence({ a: "wrong_type: provider entityType is ATTRACTION, expected SHOW", id: "a1b2c3d4-0000-4000-8000-000000000001", d: "2026-11-10" }).a.includes("ATTRACTION") && sanitizeEvidence({ id: "a1b2c3d4-0000-4000-8000-000000000001" }).id.startsWith("a1b2"));

  // ---- Phase 14.8B: catalog findings ----
  const pc = parseAuditResponse(body([ev()], {}, [cf()]), NOW);
  check("catalog finding parses with stable park-qualified id, group, provisional flag", pc.catalogFindings.length === 1 && pc.catalogFindings[0].findingId === "mk:refurbishment_extension:2026-11-15:attraction-big-thunder-mountain" && pc.catalogFindings[0].group === "refurbishment_reopening" && pc.catalogFindings[0].provisional === true && pc.catalogFindings[0].independentConfirmation === false);
  check("catalog evidence is sanitized (url dropped, null reopeningDate kept)", !("url" in pc.catalogFindings[0].evidenceSummary) && pc.catalogFindings[0].evidenceSummary.reopeningDate === null);
  check("pre-14.8B API (no meta.catalog / catalogFindings) is rejected, never published as complete", throws(() => { const b = body(); delete b.meta.catalog; parseAuditResponse(b, NOW); }) && throws(() => { const b = body(); delete b.catalogFindings; parseAuditResponse(b, NOW); }));
  check("unavailable catalog read is rejected (not reported as 'no findings')", throws(() => parseAuditResponse(body([ev()], {}, [], { available: false }), NOW)));
  check("catalog returned/total/truncation inconsistencies rejected", throws(() => parseAuditResponse(body([ev()], {}, [cf()], { returned: 4 }), NOW)) && throws(() => parseAuditResponse(body([ev()], {}, [cf()], { total: 9, truncated: false }), NOW)));
  check("non-provisional / unknown group / resolved-without-date / duplicate catalog findings rejected", throws(() => parseAuditResponse(body([ev()], {}, [cf({ provisional: false })]), NOW)) && throws(() => parseAuditResponse(body([ev()], {}, [cf({ group: "x" })]), NOW)) && throws(() => parseAuditResponse(body([ev()], {}, [cf({ status: "resolved" })]), NOW)) && throws(() => parseAuditResponse(body([ev()], {}, [cf(), cf()]), NOW)));
  const ctr = parseAuditResponse(body([ev()], {}, [cf()], { total: 2000, truncated: true }), NOW);
  check("catalog truncation is surfaced as complete=false even when events are complete", buildSnapshot(null, ctr, "2026-11-19T12:00:00Z").completeness.complete === false);
  const k1 = buildSnapshot(null, pc, t1);
  const k2 = buildSnapshot(k1, parseAuditResponse(body([ev()], {}, [cf({ lastConfirmedDate: "2026-11-19" })]), NOW), t2);
  check("catalog finding repeat is deduplicated, firstSeenAt kept, current state refreshed", k2.catalogFindings.length === 1 && k2.catalogFindings[0].firstSeenAt === t1 && k2.catalogFindings[0].lastSeenAt === t2 && k2.catalogFindings[0].lastConfirmedDate === "2026-11-19");
  const k3 = buildSnapshot(k2, parseAuditResponse(body([ev()], {}, []), NOW), t2);
  check("catalog findings absent from a later fetch are retained (inLatestFetch=false), never deleted", k3.catalogFindings.length === 1 && k3.catalogFindings[0].inLatestFetch === false);
  const k4 = buildSnapshot(k3, parseAuditResponse(body([ev()], {}, [cf({ firstDetectedDate: "2027-01-10", lastConfirmedDate: "2027-01-12" })]), NOW), t2);
  check("a new episode on a new date is a distinct catalog finding", k4.catalogFindings.length === 2);
  check("existing entertainment fields and event ids are unchanged by the catalog additions", k4.events.length === 1 && k4.hidden.length === 0 && k4.completeness.complete === true && k4.completeness.eventsReturned === 1 && k4.schemaVersion === 1);
  const legacySnap = { schemaVersion: 1, events: [{ eventId: "a", firstSeenAt: t1 }] };
  const upgraded = buildSnapshot(parsePreviousSnapshot(legacySnap), pc, t2);
  check("a pre-14.8B snapshot (no catalogFindings) is accepted and upgraded additively", upgraded.events.length === 2 && upgraded.catalogFindings.length === 1);
  check("malformed previous catalogFindings refuse overwrite", throws(() => parsePreviousSnapshot({ schemaVersion: 1, events: [], catalogFindings: [{}] })) && throws(() => parsePreviousSnapshot({ schemaVersion: 1, events: [], catalogFindings: "x" })));
  check("secret guard covers catalog findings", throws(() => assertNoSecret(buildSnapshot(null, parseAuditResponse(body([ev()], {}, [cf({ itemName: "leakysecretkey1" })]), NOW), t1), "leakysecretkey1")));

  // ---- Phase 14.8D: discovery findings ----
  const pd = parseAuditResponse(body([ev()], {}, [], {}, [df()]), NOW);
  check("discovery finding parses with a stable park-qualified id, group, provisional flag and review status", pd.discoveryFindings.length === 1 && pd.discoveryFindings[0].findingId === discoveryFindingId(pd.discoveryFindings[0]) && pd.discoveryFindings[0].findingId.startsWith("epcot:auto_mapping_applied:2026-12-08:") && pd.discoveryFindings[0].group === "mapping" && pd.discoveryFindings[0].provisional === true && pd.discoveryFindings[0].reviewStatus === "unreviewed" && pd.discoveryFindings[0].independentConfirmation === false);
  check("discovery evidence is sanitized, provider identity fields kept", !("apiKey" in pd.discoveryFindings[0].evidenceSummary) && pd.discoveryFindings[0].entityId.startsWith("60cd5f33") && pd.discoveryFindings[0].canonicalName.startsWith("JOYFUL"));
  check("pre-14.8D API (no meta.discovery / discoveryFindings) is rejected, never published as complete", throws(() => { const b = body(); delete b.meta.discovery; parseAuditResponse(b, NOW); }) && throws(() => { const b = body(); delete b.discoveryFindings; parseAuditResponse(b, NOW); }));
  check("unavailable discovery read is rejected (never reported as zero findings)", throws(() => parseAuditResponse(body([ev()], {}, [], {}, [], { available: false }), NOW)));
  check("discovery returned/total/truncation inconsistencies rejected", throws(() => parseAuditResponse(body([ev()], {}, [], {}, [df()], { returned: 4 }), NOW)) && throws(() => parseAuditResponse(body([ev()], {}, [], {}, [df()], { total: 9, truncated: false }), NOW)));
  check("non-provisional / unknown type / group / provider / resolved-without-date / duplicate discovery findings rejected", throws(() => parseAuditResponse(body([ev()], {}, [], {}, [df({ provisional: false })]), NOW)) && throws(() => parseAuditResponse(body([ev()], {}, [], {}, [df({ type: "sustained_closure" })]), NOW)) && throws(() => parseAuditResponse(body([ev()], {}, [], {}, [df({ group: "x" })]), NOW)) && throws(() => parseAuditResponse(body([ev()], {}, [], {}, [df({ provider: "disney" })]), NOW)) && throws(() => parseAuditResponse(body([ev()], {}, [], {}, [df({ status: "resolved" })]), NOW)) && throws(() => parseAuditResponse(body([ev()], {}, [], {}, [df(), df()]), NOW)));
  const dtr = parseAuditResponse(body([ev()], {}, [], {}, [df()], { total: 2000, truncated: true }), NOW);
  check("discovery truncation is surfaced as complete=false even when events and catalog are complete", buildSnapshot(null, dtr, "2026-11-19T12:00:00Z").completeness.complete === false);
  const d1 = buildSnapshot(null, pd, t1);
  check("a zero-finding discovery fetch is a valid complete snapshot ONLY when the read was available", buildSnapshot(null, parseAuditResponse(body(), NOW), t1).completeness.complete === true && buildSnapshot(null, parseAuditResponse(body(), NOW), t1).completeness.discoveryFindingsTotal === 0);
  const d2 = buildSnapshot(d1, parseAuditResponse(body([ev()], {}, [], {}, [df({ lastConfirmedDate: "2026-12-10" })]), NOW), t2);
  check("discovery finding repeat is deduplicated, firstSeenAt kept, current state refreshed", d2.discoveryFindings.length === 1 && d2.discoveryFindings[0].firstSeenAt === t1 && d2.discoveryFindings[0].lastSeenAt === t2 && d2.discoveryFindings[0].lastConfirmedDate === "2026-12-10");
  const d3 = buildSnapshot(d2, parseAuditResponse(body([ev()]), NOW), t2);
  check("discovery findings absent from a later fetch are retained (inLatestFetch=false), never deleted", d3.discoveryFindings.length === 1 && d3.discoveryFindings[0].inLatestFetch === false);
  const d4 = buildSnapshot(d3, parseAuditResponse(body([ev()], {}, [], {}, [df({ firstDetectedDate: "2027-03-01", lastConfirmedDate: "2027-03-02" })]), NOW), t2);
  check("a new episode on a new date is a distinct discovery finding", d4.discoveryFindings.length === 2);
  check("catalog and entertainment content are unchanged by the discovery additions", d4.events.length === 1 && d4.catalogFindings.length === 0 && d4.schemaVersion === 1);
  check("a pre-14.8D snapshot (no discoveryFindings) is accepted and upgraded additively; malformed discoveryFindings refuse overwrite", buildSnapshot(parsePreviousSnapshot({ schemaVersion: 1, events: [{ eventId: "a", firstSeenAt: t1 }] }), pd, t2).discoveryFindings.length === 1 && throws(() => parsePreviousSnapshot({ schemaVersion: 1, events: [], discoveryFindings: [{}] })) && throws(() => parsePreviousSnapshot({ schemaVersion: 1, events: [], discoveryFindings: "x" })));
  check("secret guard covers discovery findings", throws(() => assertNoSecret(buildSnapshot(null, parseAuditResponse(body([ev()], {}, [], {}, [df({ providerName: "leakysecretkey2" })]), NOW), t1), "leakysecretkey2")));

  retryCases(check);
  return failures;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const f = runDevLifecycleAuditSnapshotCases();
  console.log(f.length ? `FAILED:\n- ${f.join("\n- ")}` : "all lifecycle audit snapshot DEV cases passed");
  process.exit(f.length ? 1 : 0);
}
