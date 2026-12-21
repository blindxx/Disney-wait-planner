/**
 * tomProviderAttribution.ts — Phase 15.3. Client-safe, pure helpers for provider credits in Ask Tom answers.
 *
 * ONE registry of the data providers whose credit Tom may show (names/URLs come from `themeParksProviders.ts`).
 * Provider credits are rendered as a deduplicated list of clickable provider NAMES under the answer; raw provider
 * URLs never appear in the answer text and never become link-preview cards. Everything else (articles, Disney pages,
 * any non-provider URL) keeps the normal linkified text + preview behavior. Whitespace is never touched: Tom's
 * headings, bullets, indentation and paragraph spacing pass through unchanged (only the matched URL/name text moves).
 */

import {
  QUEUE_TIMES_ATTRIBUTION_NAME,
  QUEUE_TIMES_ATTRIBUTION_URL,
  THEMEPARKS_ATTRIBUTION_NAME,
  THEMEPARKS_ATTRIBUTION_URL,
} from "./themeParksProviders";

export interface TomProviderAttribution {
  /** Registry id (stable, used for dedupe). */
  provider: "themeparks" | "queue-times";
  name: string;
  url: string;
}

interface ProviderEntry extends TomProviderAttribution {
  /** Exact hosts (and their subdomains) that identify the provider's own site. */
  hosts: string[];
  /** Spoken names Tom may write next to the URL (matched case-insensitively, whole word). */
  aliases: string[];
}

const REGISTRY: ProviderEntry[] = [
  { provider: "themeparks", name: THEMEPARKS_ATTRIBUTION_NAME, url: THEMEPARKS_ATTRIBUTION_URL, hosts: ["themeparks.wiki"], aliases: ["ThemeParks.wiki", "ThemeParks wiki", "ThemeParks"] },
  { provider: "queue-times", name: QUEUE_TIMES_ATTRIBUTION_NAME, url: QUEUE_TIMES_ATTRIBUTION_URL, hosts: ["queue-times.com"], aliases: ["Queue-Times.com", "Queue-Times", "Queue Times"] },
];

const strip = (e: ProviderEntry): TomProviderAttribution => ({ provider: e.provider, name: e.name, url: e.url });

/** The canonical credit for a provider id (never trusts a server-supplied name/URL). */
export function getProviderAttribution(provider: string): TomProviderAttribution | undefined {
  const e = REGISTRY.find((r) => r.provider === provider);
  return e ? strip(e) : undefined;
}

function hostOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** The provider whose own site this URL is (exact host or a subdomain), else undefined. API hosts (api.themeparks.wiki) count. */
export function providerForUrl(url: string): TomProviderAttribution | undefined {
  const host = hostOf(url);
  if (!host) return undefined;
  const e = REGISTRY.find((r) => r.hosts.some((h) => host === h || host.endsWith(`.${h}`)));
  return e ? strip(e) : undefined;
}

/** True for a provider's own site: such URLs are credit links, never preview-card candidates. */
export const isProviderUrl = (url: string): boolean => providerForUrl(url) !== undefined;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ALIAS_ALT = REGISTRY.flatMap((r) => r.aliases).sort((a, b) => b.length - a.length).map(escapeRe).join("|");
// "[Label](url)", "Name (url)" / "Name [url]" / "Name: url" for provider URLs only (the URL tail excludes the closing bracket).
const MD_LINK = /\[([^\]\n]{1,80})\]\((https?:\/\/[^)\s]+)\)/g;
const NAME_URL = new RegExp(`\\b(${ALIAS_ALT})(\\s*[(\\[]\\s*)(https?:\\/\\/[^)\\]\\s]+)(\\s*[)\\]])`, "gi");

/**
 * Collapses provider citations in Tom's text to the provider NAME only: "[ThemeParks.wiki](https://themeparks.wiki)" and
 * "ThemeParks.wiki (https://themeparks.wiki)" → "ThemeParks.wiki". A bare provider URL elsewhere is left in place (the
 * renderer shows it as the provider name link). Non-provider URLs and all whitespace are untouched.
 */
export function collapseProviderCitations(text: string): string {
  return text
    .replace(MD_LINK, (m, label: string, url: string) => (providerForUrl(url) ? label : m))
    .replace(NAME_URL, (m, name: string, _o: string, url: string) => (providerForUrl(url) ? name : m));
}

/** Display label for a URL that is a provider's own site (its credit name), else null. */
export function providerLabelForUrl(url: string): string | null {
  return providerForUrl(url)?.name ?? null;
}

/**
 * Validates attributions from `/api/tom/ask` (or persisted chat): known providers only, canonical name/URL from the
 * registry (a server/storage value cannot inject an arbitrary link), deduplicated, registry order, bounded.
 * Accepts the legacy single `meta.attribution` object via `legacy`.
 */
export function normalizeAttributions(raw: unknown, legacy?: unknown): TomProviderAttribution[] {
  const wanted = new Set<string>();
  const take = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (typeof o.provider === "string") wanted.add(o.provider);
  };
  if (Array.isArray(raw)) raw.slice(0, 8).forEach(take);
  take(legacy);
  return REGISTRY.filter((r) => wanted.has(r.provider)).map(strip);
}

// ── Inline credits (Phase 15.3 review fix) ─────────────────────────────────
// Current Tom answers carry their own credit line ("Data via ThemeParks.wiki and Queue-Times") and do not emit the
// `dwp_queue_times` signal. A credit LINE is therefore the in-text evidence of a provider credit: its provider names render
// as clickable links in place, count as credited, and the footer lists only providers not already credited there — each
// provider appears once. Non-credit prose mentions are plain text and never create a credit.

export type TomAnswerSegment = { kind: "text"; text: string } | { kind: "provider"; text: string; attribution: TomProviderAttribution };

const TOKEN_SRC = `(?:${ALIAS_ALT}|https?:\\/\\/[^\\s,)\\]]+)`;
const SEP_SRC = "(?:\\s*,\\s*and\\s+|\\s*,\\s*|\\s*&\\s*|\\s*\\+\\s*|\\s*\\/\\s*|\\s+and\\s+)";
const CREDIT_LINE = new RegExp(
  `^([\\s>*_\\-•#]*(?:[A-Za-z’']+\\s+){0,3}?(?:powered by|courtesy of|via|from|by|sources?|credits?|attribution)\\b\\s*:?\\s*)` +
  `(${TOKEN_SRC}(?:${SEP_SRC}${TOKEN_SRC})*)([\\s.!*_)\\]]*)$`, "i");
const TOKEN_RE = new RegExp(TOKEN_SRC, "gi");
// Credit segment inside a longer (combined source) paragraph: an explicit credit lead-in + provider names that END the segment
// (end of line, or a separator such as " · ", "|", ";", " — "). Prose like "…via ThemeParks.wiki, which…" or a mixed list does not qualify.
const INLINE_CREDIT = new RegExp(
  `\\b(?:data via|powered by|courtesy of|via|sources?:|credits?:|attribution:)\\s*(${TOKEN_SRC}(?:${SEP_SRC}${TOKEN_SRC})*)` +
  `(?=[\\s.!*_)\\]]*(?:$|[·|•;]|\\s[—–-]\\s))`, "gi");

function providerForToken(token: string): TomProviderAttribution | undefined {
  if (/^https?:\/\//i.test(token)) return providerForUrl(token);
  const t = token.toLowerCase();
  const e = REGISTRY.find((r) => r.aliases.some((a) => a.toLowerCase() === t));
  return e ? strip(e) : undefined;
}

/** Ranges (in `line`) of provider-name runs that form a credit: a whole credit line, or credit segments of a combined source paragraph. */
function creditRuns(line: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  const whole = CREDIT_LINE.exec(line);
  if (whole) out.push({ start: whole[1].length, end: whole[1].length + whole[2].length });
  else {
    for (const m of line.matchAll(INLINE_CREDIT)) {
      const start = (m.index ?? 0) + m[0].lastIndexOf(m[1]);
      out.push({ start, end: start + m[1].length });
    }
  }
  return out;
}

/** Splits an answer into plain text and inline provider credits (credit lines / credit segments only); text is preserved byte-for-byte. */
export function segmentTomAnswer(text: string): { segments: TomAnswerSegment[]; credited: TomProviderAttribution[] } {
  const segments: TomAnswerSegment[] = [];
  const creditedIds = new Set<string>();
  const push = (t: string) => { if (t) { const last = segments[segments.length - 1]; if (last && last.kind === "text") last.text += t; else segments.push({ kind: "text", text: t }); } };
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const nl = i < lines.length - 1 ? "\n" : "";
    let cursor = 0;
    for (const run of creditRuns(line)) {
      const runText = line.slice(run.start, run.end);
      const tokens = [...runText.matchAll(TOKEN_RE)];
      const resolved = tokens.map((t) => providerForToken(t[0]));
      if (tokens.length === 0 || resolved.some((r) => !r) || run.start < cursor) continue;
      push(line.slice(cursor, run.start));
      let c = 0;
      tokens.forEach((t, k) => {
        push(runText.slice(c, t.index));
        const a = resolved[k]!;
        creditedIds.add(a.provider);
        segments.push({ kind: "provider", text: a.name, attribution: a });
        c = (t.index ?? 0) + t[0].length;
      });
      push(runText.slice(c));
      cursor = run.end;
    }
    push(line.slice(cursor) + nl);
  });
  return { segments, credited: REGISTRY.filter((r) => creditedIds.has(r.provider)).map(strip) };
}

/** Footer credits: server/stored attributions minus providers already credited inline — each provider once. */
export function footerAttributions(attributions: TomProviderAttribution[] | undefined, credited: TomProviderAttribution[]): TomProviderAttribution[] {
  const have = new Set(credited.map((c) => c.provider));
  return normalizeAttributions(attributions).filter((a) => !have.has(a.provider));
}

/** Persisted chat message → attributions (new array, or the legacy boolean flag). */
export function normalizeStoredAttributions(candidate: { attributions?: unknown; themeParksAttribution?: unknown }): TomProviderAttribution[] {
  return normalizeAttributions(candidate.attributions, candidate.themeParksAttribution === true ? { provider: "themeparks" } : undefined);
}

/** DEV checks (run manually; returns failing labels). */
export function runDevTomProviderAttributionCases(): string[] {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };

  check("providerForUrl: themeparks.wiki, www and api subdomain → ThemeParks.wiki", ["https://themeparks.wiki", "https://www.themeparks.wiki/x", "https://api.themeparks.wiki/v1/entity"].every((u) => providerForUrl(u)?.provider === "themeparks"));
  check("providerForUrl: queue-times.com and path → Queue-Times", providerForUrl("https://queue-times.com/parks/5")?.provider === "queue-times");
  check("providerForUrl: look-alike hosts and articles are NOT providers", ["https://notthemeparks.wiki", "https://themeparks.wiki.evil.com", "https://disneyparksblog.com/wdw/x", "https://example.com/queue-times.com", "javascript:alert(1)", "not a url"].every((u) => !isProviderUrl(u)));
  check("collapse: 'Name (url)' and markdown link → name only", collapseProviderCitations("Hours via ThemeParks.wiki (https://themeparks.wiki) today") === "Hours via ThemeParks.wiki today" &&
    collapseProviderCitations("Hours via [ThemeParks.wiki](https://themeparks.wiki).") === "Hours via ThemeParks.wiki.");
  check("collapse: Queue-Times variants", collapseProviderCitations("Waits: Queue-Times.com (https://queue-times.com)") === "Waits: Queue-Times.com" && collapseProviderCitations("[Queue-Times](https://queue-times.com/parks)") === "Queue-Times");
  const body = "## Heading\n\n- bullet one\n    - indented sub bullet\n\n\nLast paragraph.";
  check("collapse: headings, bullets, indentation and blank lines are untouched", collapseProviderCitations(body) === body && collapseProviderCitations(`${body}\nSee ThemeParks.wiki (https://themeparks.wiki)\n`) === `${body}\nSee ThemeParks.wiki\n`);
  check("collapse: non-provider links keep their URL (article/Disney previews unchanged)", (() => { const t = "Read https://disneyparksblog.com/a (via [Disney Parks Blog](https://disneyparksblog.com/a))"; return collapseProviderCitations(t) === t; })());
  check("collapse: a name next to a NON-provider URL is not stripped", (() => { const t = "ThemeParks (https://example.com/page)"; return collapseProviderCitations(t) === t; })());
  const a = normalizeAttributions([{ provider: "queue-times", name: "Evil", url: "https://evil.example" }, { provider: "themeparks" }, { provider: "themeparks" }, { provider: "other", url: "https://x" }, null, "x"]);
  check("normalize: known providers only, canonical name/URL, deduplicated, registry order", a.length === 2 && a[0].name === "ThemeParks.wiki" && a[0].url === "https://themeparks.wiki" && a[1].name === "Queue-Times" && a[1].url === "https://queue-times.com");
  check("normalize: legacy single attribution accepted; malformed ignored", normalizeAttributions(undefined, { provider: "themeparks", name: "ThemeParks.wiki", url: "https://themeparks.wiki" }).length === 1 && normalizeAttributions("x", 5).length === 0 && normalizeAttributions(undefined, undefined).length === 0);

  // ── inline credits / footer merge (review fix) ──
  const names = (t: string) => segmentTomAnswer(t).credited.map((c) => c.name).join();
  const foot = (a: unknown, t: string, legacy?: unknown) => footerAttributions(normalizeAttributions(a, legacy), segmentTomAnswer(t).credited).map((x) => x.name).join();
  const TP = { provider: "themeparks" }, QT = { provider: "queue-times" };
  check("inline: 'Data via ThemeParks.wiki and Queue-Times' credits both, clickable segments, text unchanged",
    names("Hours are 9–9.\n\nData via ThemeParks.wiki and Queue-Times.") === "ThemeParks.wiki,Queue-Times" &&
    segmentTomAnswer("Data via ThemeParks.wiki and Queue-Times.").segments.filter((s) => s.kind === "provider").length === 2 &&
    segmentTomAnswer("Hours are 9–9.\n\nData via ThemeParks.wiki and Queue-Times.\n").segments.map((s) => s.text).join("") === "Hours are 9–9.\n\nData via ThemeParks.wiki and Queue-Times.\n");
  check("inline: Queue-Times credit works without any Tom signal/meta (current Tom main)", names("*Waits via Queue-Times.com*") === "Queue-Times" && foot(undefined, "Wait times from Queue-Times") === "");
  check("inline: markdown / URL credit forms collapse then credit", names(collapseProviderCitations("Data via [ThemeParks.wiki](https://themeparks.wiki), Queue-Times (https://queue-times.com)")) === "ThemeParks.wiki,Queue-Times" && names("Source: https://themeparks.wiki") === "ThemeParks.wiki");
  check("footer: meta + inline never duplicate (both inline → empty footer; one inline → only the other)",
    foot([TP, QT], "Data via ThemeParks.wiki and Queue-Times.") === "" && foot([TP, QT], "Data via ThemeParks.wiki.") === "Queue-Times" && foot([TP, QT], "No credit line here.") === "ThemeParks.wiki,Queue-Times");
  check("footer: legacy single meta.attribution and legacy stored flag still render once", foot(undefined, "Plain.", TP) === "ThemeParks.wiki" && foot(undefined, "Data via ThemeParks.wiki", TP) === "" &&
    normalizeStoredAttributions({ themeParksAttribution: true }).map((a) => a.name).join() === "ThemeParks.wiki" && normalizeStoredAttributions({ attributions: [QT, TP, TP] }).map((a) => a.name).join() === "ThemeParks.wiki,Queue-Times" && normalizeStoredAttributions({}).length === 0);
  check("official-only answer: no meta, no credit line → no provider credit at all", names("Disney's official schedule: 5:15 PM, 6:30 PM.\nSource: Disney Parks Blog (https://disneyparksblog.com/a)") === "" && foot(undefined, "Official schedule only.") === "");
  check("prose mentions are not credits; mixed lines and non-provider sources stay plain", names("According to ThemeParks.wiki the show runs at 5.") === "" && names("Data via ThemeParks.wiki and Disney.com") === "" && names("Source: Disney Parks Blog") === "");
  check("official source links and headings/bullets/blank lines pass through the segmenter untouched", (() => { const t = "## Hours\n\n- 9 AM\n    - indented\n\nSource: https://disneyparksblog.com/x\n\n\nData via ThemeParks.wiki"; return segmentTomAnswer(t).segments.map((s) => s.text).join("") === t && names(t) === "ThemeParks.wiki"; })());
  check("inline provider credit URL is never a preview candidate; official link is", isProviderUrl("https://queue-times.com") && !isProviderUrl("https://disneyparksblog.com/a"));

  // ── combined source paragraph (PR #240 follow-up) ──
  const COMBINED = "Source for the official times: Disney's published schedule (https://disneyparksblog.com/example) · Data via ThemeParks.wiki (https://themeparks.wiki) and Queue-Times (https://queue-times.com).";
  const comb = segmentTomAnswer(collapseProviderCitations(COMBINED));
  check("combined: Tom's source paragraph credits ThemeParks.wiki and Queue-Times once each, as clickable segments", comb.credited.map((c) => c.name).join() === "ThemeParks.wiki,Queue-Times" && comb.segments.filter((s) => s.kind === "provider").length === 2);
  check("combined: official link, wording and separators preserved byte-for-byte (provider URLs collapse to names only)", comb.segments.map((s) => s.text).join("") === "Source for the official times: Disney's published schedule (https://disneyparksblog.com/example) · Data via ThemeParks.wiki and Queue-Times." && !isProviderUrl("https://disneyparksblog.com/example"));
  check("combined: no footer duplicate with metadata (new, legacy) or without it; footer keeps a provider the paragraph omits",
    footerAttributions(normalizeAttributions([TP, QT]), comb.credited).length === 0 && footerAttributions(normalizeAttributions(undefined, TP), comb.credited).length === 0 && footerAttributions(undefined, comb.credited).length === 0 &&
    footerAttributions(normalizeAttributions([TP, QT]), segmentTomAnswer("Hours · Data via ThemeParks.wiki.").credited).map((a) => a.name).join() === "Queue-Times");
  check("combined: 'via Queue-Times' segment after a pipe / semicolon", names("Times: Disney schedule | Data via Queue-Times") === "Queue-Times" && names("Disney schedule; Powered by ThemeParks.wiki.") === "ThemeParks.wiki");
  check("combined: prose and mixed lists are not credits", names("Hours come via ThemeParks.wiki, which updates often.") === "" && names("Disney schedule · Data via ThemeParks.wiki and Disney.com") === "" && names("Disney's published schedule (https://disneyparksblog.com/example) only.") === "");
  check("combined: official-only paragraph credits no provider", names(collapseProviderCitations("Source for the official times: Disney's published schedule (https://disneyparksblog.com/example).")) === "");
  check("combined: standalone credit line behavior unchanged", names("Data via ThemeParks.wiki and Queue-Times.") === "ThemeParks.wiki,Queue-Times" && names("Source: ThemeParks.wiki") === "ThemeParks.wiki");
  return failures;
}
