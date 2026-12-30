"use client";

/**
 * Tom Chat Page — Phase 10.3, planner-aware context added in Phase 10.4
 *
 * Minimal mobile-first chat UI for the Tom assistant.
 * Talks only to POST /api/tom/ask (this app's own proxy route) — never
 * calls the Tom Railway service directly. Request body is
 * { question, session_id, source, planner_context? } — planner_context is a
 * compact, read-only snapshot (see lib/plannerContextSnapshot.ts) built
 * fresh from the active profile's local planner data at send time, and is
 * omitted entirely when there is nothing to send (no plans, no Lightning).
 * Tom never writes back to planner storage — it only answers questions.
 *
 * localStorage keys:
 *   dwp:{profileId}:tomChat — local-only conversation cache for the given
 *   local planner profile: { messages, sessionId, updatedAt }. Scoped per
 *   profile (Phase 10.4) so switching planner profiles never pairs one
 *   profile's session_id/history with another profile's planner_context.
 *   Restored on mount if updatedAt is within CHAT_TTL_MS, otherwise treated
 *   as expired and discarded. The same sessionId is reused for every message
 *   (including across reloads) so Tom can maintain conversation context
 *   server-side. Never synced to a backend.
 *   dwp.tomChat.v1 — pre-10.4 global (not profile-scoped) conversation
 *   cache. Only ever read, as a one-time fallback for the "default" profile
 *   when it has no dwp:default:tomChat entry yet, so upgrading users keep
 *   their existing conversation instead of silently starting a new one.
 *   Nothing writes to this key anymore.
 *   dwp.tom.sessionId — pre-10.3 session id. Only ever read, as a one-time
 *   fallback for the "default" profile when both of the above are
 *   missing/malformed, so upgrading users keep their existing Tom
 *   server-side follow-up context instead of silently starting a new
 *   session. Nothing writes to this key anymore.
 */

import { dropFailedQuestionMessage } from "../../lib/tomChatRetry";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { buildPlannerContextSnapshot } from "@/lib/plannerContextSnapshot";
import { bootstrapProfiles, getActiveProfileId, buildNamespacedKey } from "@/lib/profileStorage";
import {
  shouldOmitPlannerContextForProfile,
  isIdentityStaleForRequest,
  shouldReleaseTomLoadingOnCompletion,
} from "@/lib/syncHelper";
import { getUserId } from "@/lib/syncIdentity";
import { collapseProviderCitations, footerAttributions, isProviderUrl, normalizeAttributions, normalizeStoredAttributions, providerLabelForUrl, segmentTomAnswer, type TomProviderAttribution } from "@/lib/tomProviderAttribution";

/** Pre-10.4 global (non-profile-scoped) chat cache — read-only migration fallback for the "default" profile. */
const LEGACY_CHAT_STORAGE_KEY = "dwp.tomChat.v1";
const LEGACY_SESSION_STORAGE_KEY = "dwp.tom.sessionId";
const CHAT_TTL_MS = 24 * 60 * 60 * 1000;
const TOM_SOURCE = "disney-wait-planner";
const TOM_AVATAR_SRC = "/images/tom-avatar.png";
const DISCORD_INVITE_URL = "https://discord.gg/tMhXGHEgt";

const HELPER_TEXT =
  "Ask about your Disney trip, including your planner, or explore Disney attractions, dining, wait times, park updates, and news.";
const INFO_TEXT =
  "Tom Morrow is Disney Wait Planner's AI assistant, inspired by Disney's classic futuristic character of the same name. Ask Tom about Disney parks, attractions, dining, entertainment, wait times, and the latest Disney news. Tom can also answer questions about your local planner, including your plans, Lightning selections, conflicts, and more. Select Help above for examples and the full list of supported features.";

/** How close (px) to the bottom of the scroll container still counts as "at the bottom" for auto-scroll. */
const NEAR_BOTTOM_THRESHOLD = 80;

/** Example prompts shown before the first message, spanning a few of Tom's capabilities. */
const STARTER_PROMPTS = [
  "What's new at Walt Disney World?",
  "What's new at Disneyland?",
  "What's the latest Star Wars news?",
  "What do I have planned today?",
  "What comes after Space Mountain?",
];

/** Example prompts shown in the Help modal — Disney-information capabilities. */
const HELP_DISNEY_EXAMPLES = [
  "What's new at Magic Kingdom?",
  "EPCOT updates",
  "What's new at Galaxy's Edge?",
  "Tell me about TRON.",
  "Where is TRON?",
  "Wait for Rise of the Resistance",
  "Disney Parks Blog news",
  "Tell me about Savi's Workshop.",
];

/** Example prompts shown in the Help modal — read-only local planner questions. */
const HELP_PLANNER_EXAMPLES = [
  "What do I have planned today?",
  "What are my plans for Day 2?",
  "What park am I visiting on Day 3?",
  "What day is Magic Kingdom?",
  "What dining do I have?",
  "What entertainment do I have?",
  "What Experiences do I have planned?",
  "What do I have planned in Tomorrowland?",
  "What Lightning selections do I have?",
  "What comes after Space Mountain?",
  "Do I have any conflicts?",
  "What am I repeating?",
];

/** Example prompts shown in the Help modal — Ask Tom's entertainment, event, schedule and park-hours lookups. */
const HELP_PARK_INTELLIGENCE_EXAMPLES = [
  "What entertainment is at EPCOT today?",
  "Give me the full entertainment list for Magic Kingdom.",
  "When is the EPCOT Festival of the Arts in 2027?",
  "Is Jollywood Nights a separate ticket event?",
  "Who is performing in Disney on Broadway on February 14, 2027?",
  "What are Magic Kingdom's park hours tomorrow?",
];

/** Example prompts shown in the Help modal — follow-up questions within a conversation. */
const HELP_FOLLOWUP_EXAMPLES = [
  "What about tomorrow?",
  "What about Disneyland?",
  "Tell me more about number 2.",
  "What about dining there?",
  "Any other news?",
  "Show me the next one.",
];

type ChatRole = "user" | "tom";

/** A source returned by Tom — shape is upstream-defined, so we render defensively. */
type TomSource = string | { title?: string; url?: string; name?: string };

interface ChatMessage {
  id: string;
  role: ChatRole;
  text: string;
  sources?: TomSource[];
  /** Provider credits for provider-backed facts the answer used (server `meta.attributions`, Phase 15.3); rendered as deduplicated provider-name links, not sources. */
  attributions?: TomProviderAttribution[];
}

interface StoredChatState {
  messages: ChatMessage[];
  sessionId: string;
  updatedAt: number;
}

function generateId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const withAttributions = (a: TomProviderAttribution[]) => (a.length > 0 ? { attributions: a } : {});

/** Validates one persisted message, dropping anything malformed rather than failing the whole restore. */
function normalizeStoredMessage(raw: unknown): ChatMessage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Record<string, unknown>;
  const role = candidate.role;
  const text = candidate.text;
  if ((role !== "user" && role !== "tom") || typeof text !== "string") return undefined;
  const id = typeof candidate.id === "string" && candidate.id ? candidate.id : generateId();
  const sources = normalizeSources(candidate.sources);
  return {
    id, role, text,
    sources: sources.length > 0 ? sources : undefined,
    ...(role === "tom" ? withAttributions(normalizeStoredAttributions(candidate)) : {}),
  };
}

function normalizeStoredMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const result: ChatMessage[] = [];
  for (const item of raw) {
    const normalized = normalizeStoredMessage(item);
    if (normalized) result.push(normalized);
  }
  return result;
}

/** Reads the pre-10.3 session id, if any — used only as a migration fallback below. */
function loadLegacySessionId(): string | null {
  try {
    const legacy = localStorage.getItem(LEGACY_SESSION_STORAGE_KEY);
    return legacy && legacy.trim() ? legacy : null;
  } catch {
    return null;
  }
}

/** Namespaced per-profile Tom chat storage key: "dwp:{profileId}:tomChat". */
function chatStorageKeyForProfile(profileId: string): string {
  return buildNamespacedKey(profileId, "tomChat");
}

/**
 * messages: [] paired with a migrated legacy session id, or null if there's
 * nothing to migrate. The pre-10.3/10.4 legacy keys predate planner profiles
 * entirely and only ever applied to the implicit single user, which maps to
 * the "default" profile — non-default profiles never had legacy data to
 * migrate, so they always start fresh (no mixing with another profile's
 * old session).
 */
function migrateFromLegacySession(profileId: string): { messages: ChatMessage[]; sessionId: string } | null {
  if (profileId !== "default") return null;
  const legacySessionId = loadLegacySessionId();
  return legacySessionId ? { messages: [], sessionId: legacySessionId } : null;
}

/**
 * Restores the given profile's locally persisted chat if present and younger
 * than CHAT_TTL_MS. If dwp:{profileId}:tomChat is missing or malformed (as
 * opposed to present-but-expired):
 *   - for the "default" profile, falls back to the pre-10.4 global
 *     dwp.tomChat.v1 key, then the pre-10.3 dwp.tom.sessionId, so upgrading
 *     users keep their existing Tom server-side follow-up context instead of
 *     silently starting a new session;
 *   - for any other profile, there is nothing to fall back to — a
 *     newly-created profile always starts a fresh session, never another
 *     profile's.
 * A present-but-expired entry still expires normally — no migration kicks in
 * for that case.
 */
function loadStoredChat(profileId: string): { messages: ChatMessage[]; sessionId: string } | null {
  try {
    let raw = localStorage.getItem(chatStorageKeyForProfile(profileId));
    if (!raw && profileId === "default") {
      raw = localStorage.getItem(LEGACY_CHAT_STORAGE_KEY);
    }
    if (!raw) return migrateFromLegacySession(profileId);

    const parsed = JSON.parse(raw) as Partial<StoredChatState> | null;
    if (!parsed || typeof parsed !== "object" || typeof parsed.sessionId !== "string" || !parsed.sessionId) {
      return migrateFromLegacySession(profileId);
    }

    if (typeof parsed.updatedAt !== "number" || Date.now() - parsed.updatedAt > CHAT_TTL_MS) {
      return null;
    }

    return { messages: normalizeStoredMessages(parsed.messages), sessionId: parsed.sessionId };
  } catch {
    return migrateFromLegacySession(profileId);
  }
}

function saveStoredChat(state: StoredChatState, profileId: string): void {
  try {
    localStorage.setItem(chatStorageKeyForProfile(profileId), JSON.stringify(state));
  } catch {
    // localStorage unavailable (private browsing, quota, etc.) — chat still
    // works for the current tab, it just won't persist across reloads.
  }
}

function sourceLabel(source: TomSource): string {
  if (typeof source === "string") return source;
  return source.title || source.name || source.url || "Source";
}

/** Only http:/https: URLs are safe to render as clickable links (blocks javascript:, data:, etc). */
function isSafeHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const URL_PATTERN = /https?:\/\/[^\s]+/g;

/** Trailing punctuation that's almost never part of the URL itself (e.g. end of a sentence). */
function splitTrailingPunctuation(url: string): { url: string; trailing: string } {
  const match = url.match(/[.,!?;:)\]}'"]+$/);
  if (!match) return { url, trailing: "" };
  return { url: url.slice(0, url.length - match[0].length), trailing: match[0] };
}

/**
 * Splits Tom's response text into plain-text and clickable-link segments.
 * Only well-formed http:/https: URLs become links; everything else (including
 * javascript:, data:, and other unsafe schemes) is left as plain text.
 */
function linkifyPlain(text: string, keyBase: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  let match: RegExpExecArray | null;
  URL_PATTERN.lastIndex = 0;
  while ((match = URL_PATTERN.exec(text)) !== null) {
    const { url, trailing } = splitTrailingPunctuation(match[0]);
    if (match.index > lastIndex) parts.push(text.slice(lastIndex, match.index));

    if (isSafeHttpUrl(url)) {
      parts.push(
        <a key={`${keyBase}-${key++}`} className="tom-link" href={url} target="_blank" rel="noopener noreferrer">
          {providerLabelForUrl(url) ?? url}
        </a>
      );
    } else {
      parts.push(url);
    }
    if (trailing) parts.push(trailing);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));
  return parts;
}

/**
 * Renders Tom's text: provider citations collapse to the provider name; a credit line ("Data via ThemeParks.wiki and
 * Queue-Times") renders its providers as clickable names in place and reports them as `credited`, so the footer never
 * repeats them. Whitespace is untouched.
 */
function renderTomText(rawText: string): { nodes: React.ReactNode[]; credited: TomProviderAttribution[] } {
  const { segments, credited } = segmentTomAnswer(collapseProviderCitations(rawText));
  const nodes: React.ReactNode[] = [];
  segments.forEach((seg, i) => {
    if (seg.kind === "provider") {
      nodes.push(
        <a key={`p${i}`} className="tom-link" href={seg.attribution.url} target="_blank" rel="noopener noreferrer">
          {seg.text}
        </a>
      );
    } else {
      nodes.push(...linkifyPlain(seg.text, `t${i}`));
    }
  });
  return { nodes, credited };
}

/** Unique, in-order safe http(s) URLs found in Tom's response text — the candidates for preview cards (provider sites are credits, never cards). */
function extractSafeUrls(text: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  let match: RegExpExecArray | null;
  URL_PATTERN.lastIndex = 0;
  while ((match = URL_PATTERN.exec(text)) !== null) {
    const { url } = splitTrailingPunctuation(match[0]);
    if (isSafeHttpUrl(url) && !isProviderUrl(url) && !seen.has(url)) {
      seen.add(url);
      result.push(url);
    }
  }
  return result;
}

/** Metadata for one link preview card — mirrors the /api/link-preview response shape. */
interface LinkPreviewData {
  url: string;
  title?: string;
  description?: string;
  image?: string;
  siteName?: string;
}

type LinkPreviewResult = LinkPreviewData | null;

/**
 * Module-level cache (not component state) so previews survive across
 * messages and "New Chat" resets for the lifetime of the tab, avoiding
 * repeated duplicate fetches of the same URL in a chat session. `null`
 * means "fetched, no usable preview" (renders as a plain link, not retried).
 */
const linkPreviewCache = new Map<string, LinkPreviewResult>();
const linkPreviewInFlight = new Map<string, Promise<LinkPreviewResult>>();

function toPreviewData(url: string, raw: unknown): LinkPreviewResult {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const title = typeof candidate.title === "string" && candidate.title ? candidate.title : undefined;
  const description =
    typeof candidate.description === "string" && candidate.description ? candidate.description : undefined;
  const image = isSafeHttpUrl(candidate.image) ? candidate.image : undefined;
  const siteName = typeof candidate.siteName === "string" && candidate.siteName ? candidate.siteName : undefined;
  if (!title && !description && !image) return null;
  return { url, title, description, image, siteName };
}

/** Fetches (and caches) preview metadata for one URL; failures resolve to null rather than throwing. */
function fetchLinkPreview(url: string): Promise<LinkPreviewResult> {
  const cached = linkPreviewCache.get(url);
  if (cached !== undefined) return Promise.resolve(cached);

  const inFlight = linkPreviewInFlight.get(url);
  if (inFlight) return inFlight;

  const promise = fetch(`/api/link-preview?url=${encodeURIComponent(url)}`)
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => toPreviewData(url, data))
    .catch(() => null)
    .then((result) => {
      linkPreviewCache.set(url, result);
      linkPreviewInFlight.delete(url);
      return result;
    });

  linkPreviewInFlight.set(url, promise);
  return promise;
}

/**
 * Fetches previews for each URL in a Tom message and renders a card for any
 * that resolve to metadata. Cards arrive asynchronously, one at a time,
 * after the message itself has already rendered — onCardsChange lets the
 * parent re-pin scroll to bottom (only if the user was already there) once
 * the DOM has actually grown to include a new card.
 */
function LinkPreviewCards({ urls, onCardsChange }: { urls: string[]; onCardsChange: () => void }) {
  const [previews, setPreviews] = useState<Record<string, LinkPreviewResult>>({});

  useEffect(() => {
    let cancelled = false;
    urls.forEach((url) => {
      const cached = linkPreviewCache.get(url);
      if (cached !== undefined) {
        setPreviews((prev) => (url in prev ? prev : { ...prev, [url]: cached }));
        return;
      }
      fetchLinkPreview(url).then((result) => {
        if (!cancelled) setPreviews((prev) => ({ ...prev, [url]: result }));
      });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urls.join("\n")]);

  const cards = urls
    .map((url) => previews[url])
    .filter((card): card is LinkPreviewData => Boolean(card));

  // Fires after React has committed the DOM update for a newly-appeared
  // card (useEffect runs post-paint), so the parent's scrollHeight read is
  // accurate. Re-fires each time the visible card count changes.
  const cardCount = cards.length;
  useEffect(() => {
    if (cardCount > 0) onCardsChange();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardCount]);

  if (cards.length === 0) return null;

  return (
    <div className="tom-previews">
      {cards.map((card) => (
        <a
          key={card.url}
          className="tom-preview-card"
          href={card.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          {card.image && <img className="tom-preview-image" src={card.image} alt="" />}
          <div className="tom-preview-body">
            {card.siteName && <div className="tom-preview-site">{card.siteName}</div>}
            {card.title && <div className="tom-preview-title">{card.title}</div>}
            {card.description && <div className="tom-preview-desc">{card.description}</div>}
          </div>
        </a>
      ))}
    </div>
  );
}

function sourceHref(source: TomSource): string | undefined {
  if (typeof source === "string") return undefined;
  return isSafeHttpUrl(source.url) ? source.url : undefined;
}

/** Normalizes one raw upstream source into a TomSource, or undefined if it isn't usable. */
function normalizeSource(raw: unknown): TomSource | undefined {
  if (typeof raw === "string") return raw;

  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const candidate = raw as Record<string, unknown>;
    const title = typeof candidate.title === "string" ? candidate.title : undefined;
    const url = typeof candidate.url === "string" ? candidate.url : undefined;
    const name = typeof candidate.name === "string" ? candidate.name : undefined;
    if (title !== undefined || url !== undefined || name !== undefined) {
      return { title, url, name };
    }
  }

  return undefined;
}

/** Filters raw upstream sources down to only well-formed entries; invalid elements are dropped. */
function normalizeSources(raw: unknown): TomSource[] {
  if (!Array.isArray(raw)) return [];
  const result: TomSource[] = [];
  for (const item of raw) {
    const normalized = normalizeSource(item);
    if (normalized !== undefined) result.push(normalized);
  }
  return result;
}

const CHAT_CSS = `
  .tom-page {
    position: relative;
    max-width: 700px;
    /* Cancel the shared .main wrapper 2rem top/bottom padding (see
       globals.css) — otherwise it stacks with the viewport-based height
       below and pushes the input row below the fold on mobile. */
    margin: -2rem auto;
    padding: 16px;
    display: flex;
    flex-direction: column;
    height: calc(100vh - 50px);
    height: calc(100dvh - 50px);
    min-height: 480px;
  }

  .tom-jump-btn {
    position: absolute;
    right: 20px;
    bottom: 78px;
    z-index: 5;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 6px 14px;
    border-radius: 999px;
    border: none;
    background-color: var(--control-selected-bg);
    color: var(--control-selected-fg);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.2);
  }
  .tom-jump-btn:hover {
    background-color: var(--control-selected-hover);
  }

  .tom-header {
    margin-bottom: 12px;
  }
  .tom-title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    row-gap: 6px;
  }
  .tom-title-left {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .tom-avatar-icon {
    width: 24px;
    height: 24px;
    border-radius: 50%;
    object-fit: cover;
    flex-shrink: 0;
  }
  .tom-title {
    font-size: 20px;
    font-weight: 700;
    color: var(--text-strong);
    margin: 0;
  }
  .tom-header-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  .tom-new-chat-btn {
    flex-shrink: 0;
    padding: 6px 14px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background-color: var(--surface);
    color: var(--accent-link);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .tom-new-chat-btn:hover {
    background-color: var(--surface-muted);
  }
  .tom-helper {
    margin: 4px 0 0;
    font-size: 13px;
    line-height: 1.4;
    color: var(--text-muted);
  }

  .tom-info-wrap {
    position: relative;
    display: inline-flex;
  }
  .tom-info-btn {
    width: 20px;
    height: 20px;
    flex-shrink: 0;
    border-radius: 50%;
    border: 1px solid var(--text-faint);
    background-color: var(--surface);
    color: var(--text-muted);
    font-size: 12px;
    font-style: italic;
    font-weight: 700;
    line-height: 1;
    padding: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .tom-info-btn:focus-visible {
    outline: 2px solid var(--focus-ring-strong);
    outline-offset: 2px;
  }
  .tom-info-tooltip {
    display: none;
    position: absolute;
    top: 26px;
    left: 0;
    z-index: 10;
    width: 260px;
    max-width: 75vw;
    padding: 10px 12px;
    border-radius: 8px;
    background-color: var(--tooltip-bg);
    color: #f9fafb;
    font-size: 12px;
    line-height: 1.45;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.18);
  }
  .tom-info-wrap:hover .tom-info-tooltip,
  .tom-info-wrap:focus-within .tom-info-tooltip,
  .tom-info-wrap.show .tom-info-tooltip {
    display: block;
  }

  .tom-discord-hint {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid rgba(249, 250, 251, 0.2);
    color: #d1d5db;
  }
  .tom-discord-link {
    color: #93c5fd;
    text-decoration: underline;
  }

  .tom-messages {
    flex: 1 1 auto;
    /* Without this, a flex item will not shrink below its content height, so
       the message list cannot become the scrollable region — the whole page
       scrolls instead, burying the input row below the fold on mobile. */
    min-height: 0;
    overflow-y: auto;
    overflow-anchor: none;
    scroll-behavior: smooth;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 4px 2px 12px;
  }

  .tom-bubble-row {
    display: flex;
    align-items: flex-end;
  }
  .tom-bubble-row.user {
    justify-content: flex-end;
  }
  .tom-bubble-row.tom {
    justify-content: flex-start;
  }

  .tom-avatar-msg {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    object-fit: cover;
    flex-shrink: 0;
    margin-right: 8px;
  }

  .tom-bubble {
    max-width: 85%;
    padding: 10px 14px;
    border-radius: 14px;
    font-size: 15px;
    line-height: 1.4;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .tom-bubble.user {
    background-color: var(--control-selected-bg);
    color: var(--control-selected-fg);
    border-bottom-right-radius: 4px;
  }
  .tom-bubble.tom {
    background-color: var(--surface-muted);
    color: var(--text-strong);
    border-bottom-left-radius: 4px;
  }

  .tom-link {
    color: var(--accent-link);
    text-decoration: underline;
    word-break: break-all;
  }
  .tom-bubble.user .tom-link {
    color: #cfe0f5;
  }

  .tom-previews {
    max-width: 85%;
    margin-top: 6px;
    margin-left: 38px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .tom-preview-card {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: 8px;
    border: 1px solid var(--border-soft);
    background-color: var(--surface);
    text-decoration: none;
    color: inherit;
  }
  .tom-preview-card:hover {
    border-color: var(--border-hover);
  }
  .tom-preview-image {
    width: 100%;
    max-width: 100%;
    /* Fixed (not max-) height reserves the box the instant the <img> is
       inserted, before the image itself has loaded — otherwise the box
       grows once the image decodes and its intrinsic size is known,
       shifting content below it out from under a user pinned to the
       bottom a second time, after the card-insertion scroll fix already
       ran. */
    height: 160px;
    object-fit: cover;
    display: block;
    background-color: var(--surface-muted);
  }
  .tom-preview-body {
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .tom-preview-site {
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .tom-preview-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-strong);
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .tom-preview-desc {
    font-size: 12px;
    line-height: 1.35;
    color: var(--text-muted);
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .tom-sources {
    max-width: 85%;
    margin-top: 6px;
    padding: 8px 10px;
    border-radius: 8px;
    background-color: var(--surface-subtle);
    border: 1px solid var(--border-soft);
    font-size: 12px;
    color: var(--text-muted);
  }
  .tom-sources-label {
    font-weight: 600;
    font-size: 10px;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .tom-sources ul {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .tom-sources li {
    line-height: 1.4;
  }

  .tom-typing {
    display: inline-flex;
    gap: 4px;
    padding: 10px 14px;
  }
  .tom-typing span {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background-color: var(--text-disabled);
    animation: tom-typing-bounce 1.2s infinite ease-in-out;
  }
  .tom-typing span:nth-child(2) { animation-delay: 0.15s; }
  .tom-typing span:nth-child(3) { animation-delay: 0.3s; }
  @keyframes tom-typing-bounce {
    0%, 80%, 100% { transform: translateY(0); opacity: 0.5; }
    40% { transform: translateY(-4px); opacity: 1; }
  }

  .tom-error {
    margin: 8px 2px;
    padding: 10px 14px;
    border-radius: 8px;
    background-color: var(--danger-bg);
    border: 1px solid var(--danger-border);
    color: var(--danger-fg-strong);
    font-size: 14px;
  }

  .tom-form {
    display: flex;
    gap: 8px;
    padding-top: 10px;
    border-top: 1px solid var(--border-soft);
  }

  .tom-input {
    flex: 1 1 auto;
    padding: 10px 14px;
    border-radius: 20px;
    border: 1px solid var(--border);
    background-color: var(--input-bg);
    color: var(--text-strong);
    font-size: 15px;
    outline: none;
  }
  .tom-input:focus {
    border-color: var(--focus-ring-strong);
  }

  .tom-send {
    flex: 0 0 auto;
    padding: 10px 20px;
    border-radius: 20px;
    border: none;
    background-color: var(--control-selected-bg);
    color: var(--control-selected-fg);
    font-weight: 600;
    font-size: 14px;
    cursor: pointer;
  }
  .tom-send:disabled {
    background-color: var(--text-disabled);
    cursor: not-allowed;
  }

  .tom-empty {
    text-align: center;
    color: var(--text-muted);
    font-size: 14px;
    padding: 40px 20px;
    line-height: 1.5;
    margin: auto 0;
  }
  .tom-empty-title {
    color: var(--text);
    font-weight: 600;
    margin-bottom: 4px;
  }
  .tom-avatar-empty {
    width: 56px;
    height: 56px;
    border-radius: 50%;
    object-fit: cover;
    display: block;
    margin: 0 auto 12px;
  }

  .tom-examples {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
    margin-top: 18px;
  }
  .tom-example-chip {
    padding: 8px 14px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background-color: var(--surface);
    color: var(--accent-link);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
  }
  .tom-example-chip:hover {
    background-color: var(--surface-muted);
  }
  .tom-example-chip:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .tom-help-backdrop {
    position: fixed;
    inset: 0;
    z-index: 50;
    background-color: rgba(17, 24, 39, 0.5);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  .tom-help-modal {
    width: 100%;
    max-width: 560px;
    max-height: 85vh;
    max-height: 85dvh;
    overflow-y: auto;
    background-color: var(--surface);
    border-radius: 12px;
    box-shadow: 0 10px 40px rgba(0, 0, 0, 0.25);
    display: flex;
    flex-direction: column;
  }
  .tom-help-modal:focus-visible {
    outline: none;
  }
  .tom-help-header {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 16px 18px;
    border-bottom: 1px solid var(--border-soft);
    background-color: var(--surface);
    border-radius: 12px 12px 0 0;
  }
  .tom-help-header-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .tom-help-title {
    margin: 0;
    font-size: 17px;
    font-weight: 700;
    color: var(--text-strong);
  }
  .tom-help-hint {
    margin: 0;
    font-size: 12px;
    line-height: 1.4;
    color: var(--text-muted);
  }
  .tom-help-guide-link {
    align-self: flex-start;
    font-size: 12px;
    font-weight: 600;
    color: var(--accent-link);
    text-decoration: underline;
  }
  .tom-help-close {
    flex-shrink: 0;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    border: 1px solid var(--border);
    background-color: var(--surface);
    color: var(--text);
    font-size: 18px;
    line-height: 1;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .tom-help-close:hover {
    background-color: var(--surface-muted);
  }
  .tom-help-close:focus-visible {
    outline: 2px solid var(--focus-ring-strong);
    outline-offset: 2px;
  }
  .tom-help-body {
    padding: 16px 18px 22px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .tom-help-section h3 {
    margin: 0 0 6px;
    font-size: 14px;
    font-weight: 700;
    color: var(--text-strong);
  }
  .tom-help-section p {
    margin: 0 0 6px;
    font-size: 13px;
    line-height: 1.5;
    color: var(--text);
  }
  .tom-help-section ul {
    margin: 0;
    padding-left: 18px;
    font-size: 13px;
    line-height: 1.6;
    color: var(--text);
  }
  .tom-help-examples {
    justify-content: flex-start;
    margin-top: 0;
  }

  @media (max-width: 480px) {
    .tom-page {
      padding: 12px;
    }
    .tom-bubble {
      max-width: 90%;
      font-size: 14px;
      padding: 9px 12px;
    }
    .tom-sources {
      max-width: 90%;
    }
    .tom-previews {
      max-width: 90%;
      margin-left: 30px;
    }
    .tom-preview-image {
      height: 120px;
    }
    .tom-messages {
      gap: 10px;
    }
    .tom-info-tooltip {
      /* Centering under the (narrow) info button, rather than growing from
         its left edge, keeps the tooltip clear of both screen edges
         regardless of how far right the button sits in the header. */
      left: 50%;
      transform: translateX(-50%);
      width: min(280px, 90vw);
      max-width: min(280px, 90vw);
    }
    .tom-empty {
      margin: 0;
      padding: 16px 20px 24px;
    }
    .tom-avatar-empty {
      width: 44px;
      height: 44px;
    }
    .tom-avatar-msg {
      width: 24px;
      height: 24px;
      margin-right: 6px;
    }
    .tom-new-chat-btn {
      padding: 5px 10px;
      font-size: 11px;
    }
    .tom-examples {
      flex-direction: column;
      align-items: stretch;
    }
    .tom-example-chip {
      text-align: center;
    }
    .tom-help-backdrop {
      padding: 0;
      align-items: flex-end;
    }
    .tom-help-modal {
      max-width: 100%;
      max-height: 90vh;
      max-height: 90dvh;
      border-radius: 12px 12px 0 0;
    }
    .tom-jump-btn {
      left: 50%;
      right: auto;
      bottom: 72px;
      transform: translateX(-50%);
      max-width: calc(100% - 28px);
      white-space: nowrap;
    }
  }
`;

/** A group of clickable example-prompt chips inside the Help modal — reuses the same chip styling as the empty-state starter prompts. */
function HelpExampleChips({
  label,
  items,
  onSelect,
  disabled,
}: {
  label: string;
  items: string[];
  onSelect: (text: string) => void;
  disabled: boolean;
}) {
  return (
    <div className="tom-examples tom-help-examples" role="group" aria-label={label}>
      {items.map((item) => (
        <button
          key={item}
          type="button"
          className="tom-example-chip"
          onClick={() => onSelect(item)}
          disabled={disabled}
        >
          {item}
        </button>
      ))}
    </div>
  );
}

export default function TomChatPage() {
  // SH.4.1a — needed ONLY to decide whether the active profile's planner
  // content is safe to include in planner_context (see sendQuestion's own
  // doc below); Tom otherwise has no auth-transition/pull machinery of its
  // own and this must not introduce any (chat persistence itself stays
  // exactly as it was — see AGENTS.md's "Tom chat persistence... preserve
  // unless a phase explicitly modifies chat state management").
  const { data: session, status: sessionStatus } = useSession();
  const authenticatedUserId = sessionStatus === "authenticated" ? getUserId(session) : null;
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [sessionId, setSessionId] = useState<string>(() => generateId());
  const [hydrated, setHydrated] = useState(false);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  const messagesRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const wasLoadingRef = useRef(false);
  // Set whenever a real touch event hits the conversation area while a
  // response is pending (see handleConversationTouch); reset each time a
  // new question is submitted. A touchstart only ever fires from actual
  // touch input, so this is authoritative on its own — no device/pointer-
  // type classification is needed to decide whether it counts. Mouse
  // interaction never sets it, so desktop auto-focus is unaffected.
  const conversationInteractedRef = useRef(false);
  // Set by handleNewChat when it cancels an in-flight request (see there) —
  // lets the focus-restore effect below tell a genuine completed response
  // apart from loading simply being force-cleared by New Chat, so the
  // latter never triggers auto-focus.
  const cancelledByNewChatRef = useRef(false);
  const helpTriggerRef = useRef<HTMLButtonElement>(null);
  const helpModalRef = useRef<HTMLDivElement>(null);
  const helpCloseRef = useRef<HTMLButtonElement>(null);
  // Mirrors `sessionId` for synchronous reads inside async callbacks, so an
  // in-flight request started before "New Chat" can detect it's now stale.
  const sessionIdRef = useRef(sessionId);
  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  // SH.4.4 Codex P1 fix — mirrors `authenticatedUserId` for synchronous
  // reads inside async callbacks, exactly like sessionIdRef above, so an
  // in-flight request started under one authenticated identity can detect
  // that the identity has since changed (an A -> B account switch, a
  // sign-out, or a sign-in) and treat its own response as stale — even when
  // the chat's session_id and active profile id happen to remain unchanged
  // across that transition (e.g. a legacy/shared local profile that hasn't
  // been retargeted). See isIdentityStaleForRequest()'s own doc in
  // syncHelper.ts and sendQuestion's own isStale() below for where this is
  // used.
  const authenticatedUserIdRef = useRef(authenticatedUserId);
  useEffect(() => {
    authenticatedUserIdRef.current = authenticatedUserId;
  }, [authenticatedUserId]);

  // The active local planner profile this chat's messages/sessionId belong
  // to. Kept in a ref (not state) so syncActiveProfile() below can compare
  // against it and update it synchronously, before any state-setter-driven
  // re-render — the same pattern handleNewChat uses for sessionIdRef.
  const activeProfileIdRef = useRef("default");

  // Restore a persisted conversation (if any, and not older than 24h) once on
  // mount — this runs client-only so it never causes an SSR hydration mismatch.
  useEffect(() => {
    bootstrapProfiles();
    const currentProfileId = getActiveProfileId();
    activeProfileIdRef.current = currentProfileId;
    const stored = loadStoredChat(currentProfileId);
    if (stored) {
      setMessages(stored.messages);
      setSessionId(stored.sessionId);
    }
    setHydrated(true);
  }, []);

  // Persist after every change, once the initial restore above has run —
  // guarding on `hydrated` stops this from clobbering storage with the
  // pre-restore empty state.
  useEffect(() => {
    if (!hydrated) return;
    saveStoredChat({ messages, sessionId, updatedAt: Date.now() }, activeProfileIdRef.current);
  }, [messages, sessionId, hydrated]);

  /**
   * Detects whether the active local planner profile changed since this
   * chat was last synced — e.g. the user switched profiles on the Settings
   * page in another tab, or (should Next.js ever keep this page mounted
   * across such a change) without a full remount. If so, swaps in that
   * profile's own cached Tom chat (or starts a fresh session) before
   * anything is sent, so planner_context always pairs with a
   * session_id/history that belongs to the same profile — never a stale
   * profile's session. Called at the start of submitQuestion, before the
   * new user message is appended or planner_context is built.
   */
  function syncActiveProfile(): void {
    const currentProfileId = getActiveProfileId();
    if (currentProfileId === activeProfileIdRef.current) return;

    activeProfileIdRef.current = currentProfileId;
    const stored = loadStoredChat(currentProfileId);
    const newSessionId = stored?.sessionId ?? generateId();
    // Updated synchronously, before the setSessionId below triggers a
    // re-render — sendQuestion/submitQuestion read sessionIdRef.current
    // (not the `sessionId` state closure) precisely so this takes effect
    // immediately within the same event handler.
    sessionIdRef.current = newSessionId;
    setMessages(stored?.messages ?? []);
    setSessionId(newSessionId);
    setInput("");
    setError(null);
    isNearBottomRef.current = true;
    setShowJumpToLatest(false);
  }

  /**
   * Marks that the user physically touched the conversation area — checked
   * by the post-response focus-restore effect above to avoid reopening the
   * software keyboard when the user was mid-interaction (e.g. scrolling) as
   * Tom's response landed. The touchstart event itself is the signal: it
   * only ever fires from real touch input (never from a mouse, and never
   * programmatically), so it's recorded unconditionally.
   */
  function handleConversationTouch() {
    conversationInteractedRef.current = true;
  }

  function handleMessagesScroll() {
    const el = messagesRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < NEAR_BOTTOM_THRESHOLD;
    isNearBottomRef.current = nearBottom;
    setShowJumpToLatest(!nearBottom);
  }

  function scrollToLatest() {
    const el = messagesRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    isNearBottomRef.current = true;
    setShowJumpToLatest(false);
  }

  /**
   * Called after a preview card's DOM has actually been inserted (see
   * LinkPreviewCards' onCardsChange). A preview card renders asynchronously,
   * well after the message it belongs to, so it isn't covered by the
   * messages/loading auto-scroll effect below — without this, a card
   * appearing while the user is pinned to the bottom would silently grow
   * the scrollable content out from under them and make the jump-to-latest
   * button appear as if they'd scrolled away, even though they hadn't.
   */
  function handlePreviewCardsChange() {
    const el = messagesRef.current;
    if (!el) return;
    if (isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    handleMessagesScroll();
  }

  // Recompute near-bottom state on layout/size changes (not just scroll) so the
  // jump button stays correct through mobile toolbar show/hide and keyboard
  // open/close, which resize the container without firing a scroll event.
  useEffect(() => {
    const el = messagesRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => handleMessagesScroll());
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Auto-scroll to the newest message, but only if the user was already
  // near the bottom — someone scrolled up to re-read history shouldn't get
  // yanked back down by an incoming reply.
  useEffect(() => {
    const el = messagesRef.current;
    if (el && isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, loading]);

  // Restore focus to the message input once Tom's response finishes and the
  // input is re-enabled, so the next question can be typed immediately with
  // no click. The input is disabled (and thus unfocusable) for the duration
  // of the request, so the browser moves focus to <body> the moment that
  // happens — if focus is still sitting on <body> when the response lands,
  // nothing else claimed it, and it's safe to return it to the input. If the
  // user deliberately moved focus elsewhere in the meantime (Help, New Chat,
  // a link, the Help modal trapping focus, etc.), document.activeElement
  // will be that element instead, and we leave it alone.
  //
  // Focusing a text input also reopens the software keyboard on touch
  // devices — so we additionally withhold refocus if a real touch hit the
  // conversation (e.g. scrolling to reread history) while the response was
  // pending, per conversationInteractedRef. That ref is only ever set by an
  // actual touchstart event (see handleConversationTouch), never by mouse
  // interaction, so desktop's always-refocus behavior is unaffected.
  //
  // A loading:true->false transition can also happen because New Chat force-
  // cleared it to cancel an in-flight request, rather than because Tom
  // actually responded — cancelledByNewChatRef distinguishes that case and
  // is consumed (reset) here so it only suppresses the one transition it
  // was set for; the next real completion behaves normally again.
  useEffect(() => {
    if (wasLoadingRef.current && !loading) {
      if (cancelledByNewChatRef.current) {
        cancelledByNewChatRef.current = false;
      } else {
        const active = document.activeElement;
        const nothingElseFocused = !active || active === document.body;
        if (nothingElseFocused && !conversationInteractedRef.current) {
          inputRef.current?.focus();
        }
      }
    }
    wasLoadingRef.current = loading;
  }, [loading]);

  /** Returns true on success so the caller can decide whether to restore the input. */
  async function sendQuestion(question: string): Promise<boolean> {
    // Read from the ref (not the `sessionId` state closure): submitQuestion
    // may have just called syncActiveProfile(), which updates sessionIdRef
    // synchronously but whose setSessionId() state update hasn't rendered
    // yet — the ref is the only value guaranteed current at this point.
    // Also captured at request start so that if "New Chat" swaps in a new
    // session before this resolves, sessionIdRef.current will no longer
    // match and the response below is discarded instead of landing in the
    // new conversation.
    const requestSessionId = sessionIdRef.current;
    // SH.4.4 Codex P1 fix — captured alongside requestSessionId so isStale()
    // below also discards this request's response if the authenticated
    // identity changes mid-flight, independent of whether session_id itself
    // happens to change too. See isIdentityStaleForRequest()'s own doc.
    const requestAuthenticatedUserId = authenticatedUserIdRef.current;
    // Split out from isStale() below (PR #161 Codex finding #1) — the
    // `finally` block needs to distinguish WHY a request went stale: a
    // session_id change (New Chat) already has its own synchronous
    // setLoading(false) at the point it cancels the old request (see
    // handleNewChat) — the `finally` block deliberately withholds a SECOND
    // setLoading(false) in that case so it can never stomp a newer
    // request's own loading state that may have started after New Chat
    // reset it. An identity-only change has no such separate reset
    // anywhere else in this codepath.
    const isSessionStale = () => sessionIdRef.current !== requestSessionId;
    const isStale = () =>
      isSessionStale() || isIdentityStaleForRequest(requestAuthenticatedUserId, authenticatedUserIdRef.current);

    setLoading(true);
    setError(null);

    try {
      // SH.4.1a — same-class fix as Plans/Lightning's own render-gating:
      // buildPlannerContextSnapshot() reads the ACTIVE profile's plans/
      // Lightning bytes with no ownership check of its own. Without this
      // guard, a profile whose physical planner bytes are known
      // (isLocalContentForeign(), syncHelper.ts) to belong to a DIFFERENT,
      // already-known authenticated account would still have that foreign
      // content read and sent to the Tom API as this session's own
      // planner_context. planner_context is already documented as
      // additive/optional (AGENTS.md, plannerContextSnapshot.ts's own doc)
      // — omitting it entirely here is the same "simply omit rather than
      // guess" contract every other optional field already follows, not a
      // new behavior class. Uses activeProfileIdRef.current (kept fresh by
      // syncActiveProfile(), already called by submitQuestion before
      // sendQuestion runs) so this reflects whichever profile this exact
      // chat/session actually belongs to, including after an ordinary
      // same-account profile switch.
      //
      // Codex P1 follow-up (SH.4.1a exact-HEAD finding #1) — SESSION-LOADING
      // SAFETY. `authenticatedUserId` (declared above) is null for BOTH
      // `sessionStatus === "loading"` (unresolved — we simply don't know
      // the identity yet) AND `sessionStatus === "unauthenticated"`
      // (resolved — genuinely signed out). Treating both alike previously
      // let isLocalContentForeign()'s "a null currentUserId is never
      // foreign" rule — correct for the resolved signed-out case
      // (local-first, no competing identity) — also apply while still
      // "loading", where it is WRONG: a question submitted before the
      // session resolves could have this device's active profile actually
      // belong to a different, about-to-be-revealed authenticated account,
      // sending that account's stale local planner content under a
      // planner_context this pre-resolution moment can't yet vouch for.
      // shouldOmitPlannerContextForProfile() (syncHelper.ts) checks
      // `sessionStatus === "loading"` FIRST and omits outright, never
      // falling through to the ownership comparison for that state — the
      // same "simply omit rather than guess" contract, applied to an
      // unresolved identity instead of a confirmed-foreign one.
      //
      // SH.4 Tom migration — once sessionStatus resolves, `authenticatedUserId`
      // is now also the identity buildPlannerContextSnapshot() itself uses
      // (below) to resolve every SH.4-migrated domain's account-qualified
      // key, exactly like Plans/Lightning's own auth-transition retarget.
      // shouldOmitPlannerContextForProfile() no longer applies the legacy
      // per-profileId foreign-content gate to the authenticated branch at
      // all (see shouldApplyLegacyForeignContentGate()'s own doc in
      // syncHelper.ts, and Plans'/Lightning's own retarget functions, which
      // hardcode that same gate to `false` for the identical reason): once a
      // domain is read via its account-qualified key, two accounts
      // physically cannot share the same bytes for the same profileId, so a
      // stale/unrelated legacy ownership marker can no longer withhold an
      // authenticated account's own legitimate planner_context. The gate
      // still applies (structurally, though never actually triggers, since
      // `currentUserId` is null there) for the resolved signed-out branch,
      // which keeps reading the legacy key exactly as before.
      const omitPlannerContext = shouldOmitPlannerContextForProfile(
        sessionStatus === "loading",
        activeProfileIdRef.current,
        authenticatedUserId
      );
      // Built fresh per request (not cached) so it reflects the latest local
      // planner edits; undefined when there's nothing useful to send.
      // `authenticatedUserId` is passed through so the snapshot itself reads
      // the same account-qualified (or legacy, signed out) keys Plans/
      // Lightning use — see plannerContextSnapshot.ts's own doc.
      const plannerContext = omitPlannerContext ? undefined : buildPlannerContextSnapshot(authenticatedUserId);

      const res = await fetch("/api/tom/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question,
          session_id: requestSessionId,
          source: TOM_SOURCE,
          ...(plannerContext ? { planner_context: plannerContext } : {}),
        }),
      });

      if (isStale()) return true;

      if (res.status === 429) {
        setError("Tom is getting a lot of questions right now. Please wait a moment and try again.");
        return false;
      }

      if (!res.ok) {
        setError("Something went wrong. Please try again.");
        return false;
      }

      const data = await res.json();
      if (isStale()) return true;

      const answer = typeof data?.answer === "string" ? data.answer : "";
      if (!answer) {
        setError("Something went wrong. Please try again.");
        return false;
      }

      const sources = normalizeSources(data?.sources);
      setMessages((prev) => [
        ...prev,
        {
          id: generateId(),
          role: "tom",
          text: answer,
          sources: sources.length > 0 ? sources : undefined,
          ...withAttributions(normalizeAttributions(data?.meta?.attributions, data?.meta?.attribution)),
        },
      ]);
      return true;
    } catch {
      if (!isStale()) setError("Something went wrong. Please try again.");
      return false;
    } finally {
      // PR #161 Codex finding #1 — gated on session staleness ONLY, not the
      // full isStale() (which also trips on an identity-only change). A
      // request that survives an authenticated identity change must still
      // release `loading` here: nothing else in this codepath clears it for
      // that transition, and handleSubmit/handleStarterPrompt both refuse
      // to submit while `loading` is true — without this, Tom's input
      // would stay permanently disabled after an account switch mid-flight.
      // A session_id change (New Chat) is still withheld, since that path
      // already owns clearing `loading` itself, synchronously, before this
      // async completion can run. See shouldReleaseTomLoadingOnCompletion()'s
      // own doc in syncHelper.ts.
      if (shouldReleaseTomLoadingOnCompletion(isSessionStale())) setLoading(false);
    }
  }

  function submitQuestion(question: string) {
    // Must run before anything below reads/uses the active profile or
    // session — ensures this message (and the planner_context sendQuestion
    // builds for it) is never appended to, or sent under, a different
    // profile's chat history/session.
    syncActiveProfile();
    const requestSessionId = sessionIdRef.current;
    // SH.4.4 Codex P1 fix — captured so the retry-restore below also honors
    // the identity boundary: a request whose failure surfaces after the
    // authenticated identity has since changed must not repopulate the
    // input box under the new identity's session, even if session_id itself
    // is unchanged. See isIdentityStaleForRequest()'s own doc in
    // syncHelper.ts.
    const requestAuthenticatedUserId = authenticatedUserIdRef.current;
    conversationInteractedRef.current = false;
    setInput("");
    const questionMessageId = generateId();
    setMessages((prev) => [...prev, { id: questionMessageId, role: "user", text: question }]);
    void sendQuestion(question).then((ok) => {
      // Keep the failed question in the input box so it can be retried or
      // edited — but only if the conversation wasn't reset, and the
      // authenticated identity hasn't changed, in the meantime.
      if (
        !ok &&
        sessionIdRef.current === requestSessionId &&
        !isIdentityStaleForRequest(requestAuthenticatedUserId, authenticatedUserIdRef.current)
      ) {
        // Phase 15.5A: the question returns to the input box, so its bubble leaves the history — resending would otherwise
        // stack a duplicate user bubble. Removed by id (never by text), and only in this same-session/same-identity branch;
        // successful turns and other sessions' histories are never touched.
        setMessages((prev) => dropFailedQuestionMessage(prev, questionMessageId));
        setInput(question);
      }
    });
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const question = input.trim();
    if (!question || loading) return;
    submitQuestion(question);
  }

  function handleStarterPrompt(question: string) {
    if (loading) return;
    submitQuestion(question);
  }

  /** Clears the conversation, starts a fresh session id, and replaces the persisted chat. */
  function handleNewChat() {
    // Must run first: if the active profile changed since this chat was
    // last synced (e.g. switched on Settings in another tab while /tom
    // stayed mounted), this brings activeProfileIdRef up to date so the
    // reset below clears/saves the *current* profile's chat — otherwise the
    // persistence effect would save this new empty chat under the previous
    // profile, and the next send would reload the current profile's old
    // (un-cleared) session/history, silently undoing "New Chat".
    syncActiveProfile();

    // A request is currently in flight — this setLoading(false) below is
    // about to cancel it (its response, if it lands, is discarded as stale
    // via sessionIdRef), not report a completion, so the focus-restore
    // effect must not treat it as one.
    if (loading) cancelledByNewChatRef.current = true;

    const newSessionId = generateId();
    // Update the ref synchronously, before any state-setter-triggered
    // re-render/effect runs — a fetch already in flight can resolve on the
    // microtask queue before React flushes effects, so the ref update can't
    // wait on the `sessionIdRef.current = sessionId` sync effect below.
    sessionIdRef.current = newSessionId;
    setMessages([]);
    setSessionId(newSessionId);
    setInput("");
    setError(null);
    setLoading(false);
    isNearBottomRef.current = true;
    setShowJumpToLatest(false);
  }

  /** Closes Help and returns focus to the trigger button that opened it. */
  function closeHelp() {
    setHelpOpen(false);
    helpTriggerRef.current?.focus();
  }

  /**
   * Inserts an example's exact text into the chat input — reusing the same
   * setInput() path the input's onChange and the starter prompts write
   * through — without sending it, then closes Help and hands focus back to
   * the input so the user can edit or send.
   */
  function handleInsertExample(text: string) {
    setInput(text);
    setHelpOpen(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  // While Help is open: focus the close button (a real tabbable control, so
  // an immediate Shift+Tab is caught by the trap below instead of escaping
  // to whatever sits behind the overlay), trap Tab within the dialog, close
  // on Escape, and lock background scroll (mainly for the mobile sheet layout).
  useEffect(() => {
    if (!helpOpen) return;

    helpCloseRef.current?.focus();
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeHelp();
        return;
      }
      if (e.key !== "Tab") return;
      const modal = helpModalRef.current;
      if (!modal) return;
      // Excludes disabled controls (e.g. example chips while a Tom request
      // is loading) — an element matching the selector but disabled or
      // aria-disabled is present in the DOM but never an actual tab stop,
      // so it must not be treated as the trap's first/last boundary.
      const focusable = Array.from(
        modal.querySelectorAll<HTMLElement>('button, a[href], input, [tabindex]:not([tabindex="-1"])')
      ).filter((el) => !("disabled" in el && (el as HTMLButtonElement).disabled) && el.getAttribute("aria-disabled") !== "true");
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = originalOverflow;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [helpOpen]);

  return (
    <>
      <style>{CHAT_CSS}</style>
      <div className="tom-page">
        <div className="tom-header">
          <div className="tom-title-row">
            <div className="tom-title-left">
              <img className="tom-avatar-icon" src={TOM_AVATAR_SRC} alt="" aria-hidden="true" />
              <h1 className="tom-title">Ask Tom</h1>
              <div className={`tom-info-wrap${infoOpen ? " show" : ""}`}>
                <button
                  type="button"
                  className="tom-info-btn"
                  aria-label="About Tom"
                  aria-expanded={infoOpen}
                  onClick={() => setInfoOpen((v) => !v)}
                  onBlur={() => setInfoOpen(false)}
                >
                  i
                </button>
                <div className="tom-info-tooltip" role="tooltip">
                  {INFO_TEXT}
                  <div className="tom-discord-hint">
                    Want a longer chat history or prefer Discord?{" "}
                    <a
                      href={DISCORD_INVITE_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="tom-discord-link"
                    >
                      Chat with Tom on Discord.
                    </a>
                  </div>
                </div>
              </div>
            </div>
            <div className="tom-header-actions">
              <button
                type="button"
                className="tom-new-chat-btn"
                ref={helpTriggerRef}
                onClick={() => setHelpOpen(true)}
              >
                Help
              </button>
              <button type="button" className="tom-new-chat-btn" onClick={handleNewChat}>
                New Chat
              </button>
            </div>
          </div>
          <p className="tom-helper">{HELPER_TEXT}</p>
        </div>

        <div
          className="tom-messages"
          ref={messagesRef}
          onScroll={handleMessagesScroll}
          onTouchStart={handleConversationTouch}
        >
          {messages.length === 0 && !loading && (
            <div className="tom-empty">
              <img className="tom-avatar-empty" src={TOM_AVATAR_SRC} alt="Tom Morrow" />
              <div className="tom-empty-title">Ask Tom about your Disney trip</div>
              <div>
                Ask about your planner, or explore Disney parks, attractions, dining, wait times,
                and the latest Disney, Marvel, and Star Wars news.
              </div>
              <div className="tom-examples" role="group" aria-label="Example questions">
                {STARTER_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="tom-example-chip"
                    onClick={() => handleStarterPrompt(prompt)}
                    disabled={loading}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((message) => {
            const rendered = message.role === "tom" ? renderTomText(message.text) : null;
            const footer = rendered ? footerAttributions(message.attributions, rendered.credited) : [];
            return (
            <div key={message.id}>
              <div className={`tom-bubble-row ${message.role}`}>
                {message.role === "tom" && (
                  <img className="tom-avatar-msg" src={TOM_AVATAR_SRC} alt="" aria-hidden="true" />
                )}
                <div className={`tom-bubble ${message.role}`}>
                  {rendered ? rendered.nodes : message.text}
                </div>
              </div>
              {message.role === "tom" && (
                <LinkPreviewCards urls={extractSafeUrls(message.text)} onCardsChange={handlePreviewCardsChange} />
              )}
              {footer.length > 0 && (
                <div className="tom-attribution" style={{ marginLeft: "38px", fontSize: "12px", color: "var(--text-muted)" }}>
                  Powered by{" "}
                  {footer.map((a, i, all) => (
                    <span key={a.provider}>
                      {i > 0 && (i === all.length - 1 ? " and " : ", ")}
                      <a href={a.url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--text-muted)", textDecoration: "underline" }}>
                        {a.name}
                      </a>
                    </span>
                  ))}
                </div>
              )}
              {message.sources && message.sources.length > 0 && (
                <div className="tom-sources" style={{ marginLeft: message.role === "tom" ? "38px" : "auto", textAlign: message.role === "tom" ? "left" : "right" }}>
                  <span className="tom-sources-label">Sources</span>
                  <ul>
                    {message.sources.map((source, i) => {
                      const href = sourceHref(source);
                      return (
                        <li key={i}>
                          {href ? (
                            <a href={href} target="_blank" rel="noopener noreferrer" style={{ color: "var(--text-muted)" }}>
                              {sourceLabel(source)}
                            </a>
                          ) : (
                            sourceLabel(source)
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
            );
          })}

          {loading && (
            <div className="tom-bubble-row tom">
              <div className="tom-bubble tom tom-typing">
                <span />
                <span />
                <span />
              </div>
            </div>
          )}
        </div>

        {messages.length > 0 && showJumpToLatest && (
          <button
            type="button"
            className="tom-jump-btn"
            onClick={scrollToLatest}
            aria-label="Jump to latest message"
          >
            ↓ New messages
          </button>
        )}

        {error && <div className="tom-error">{error}</div>}

        <form className="tom-form" onSubmit={handleSubmit}>
          <input
            ref={inputRef}
            className="tom-input"
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask Tom a question..."
            disabled={loading}
            aria-label="Message to Tom"
          />
          <button className="tom-send" type="submit" disabled={loading || !input.trim()}>
            Send
          </button>
        </form>
      </div>

      {helpOpen && (
        <div className="tom-help-backdrop" onClick={closeHelp}>
          <div
            className="tom-help-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="tom-help-title"
            ref={helpModalRef}
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="tom-help-header">
              <div className="tom-help-header-row">
                <h2 id="tom-help-title" className="tom-help-title">
                  Help &amp; Examples
                </h2>
                <button
                  type="button"
                  className="tom-help-close"
                  aria-label="Close help"
                  ref={helpCloseRef}
                  onClick={closeHelp}
                >
                  ×
                </button>
              </div>
              <p className="tom-help-hint">
                Click any example below to insert it into the chat — you can edit it before sending.
              </p>
              <p className="tom-help-hint">
                Want to explore everything I can do?{" "}
                <Link href="/tom/help" className="tom-help-guide-link">
                  Visit the Tom Help Guide
                </Link>
                .
              </p>
            </div>

            <div className="tom-help-body">
              <section className="tom-help-section">
                <h3>About Tom</h3>
                <p>
                  Tom is Disney Wait Planner&rsquo;s Disney information assistant. Start a New Chat
                  anytime to begin a fresh conversation.
                </p>
                <p>
                  Tom can answer questions about your local planner, but can&rsquo;t make changes to
                  it. Tom also understands common Disney abbreviations and park aliases, like MK,
                  EPCOT, DHS, DAK, DLR, and DCA.
                </p>
              </section>

              <section className="tom-help-section">
                <h3>Disney Information</h3>
                <HelpExampleChips
                  label="Disney information examples"
                  items={HELP_DISNEY_EXAMPLES}
                  onSelect={handleInsertExample}
                  disabled={loading}
                />
              </section>

              <section className="tom-help-section">
                <h3>Entertainment, Events &amp; Hours</h3>
                <HelpExampleChips
                  label="Entertainment, events and park hours examples"
                  items={HELP_PARK_INTELLIGENCE_EXAMPLES}
                  onSelect={handleInsertExample}
                  disabled={loading}
                />
                <p>Showtimes are for today; published official schedules also cover other dates.</p>
              </section>

              <section className="tom-help-section">
                <h3>My Planner</h3>
                <HelpExampleChips
                  label="My planner examples"
                  items={HELP_PLANNER_EXAMPLES}
                  onSelect={handleInsertExample}
                  disabled={loading}
                />
              </section>

              <section className="tom-help-section">
                <h3>Follow-Up Questions</h3>
                <HelpExampleChips
                  label="Follow-up conversation examples"
                  items={HELP_FOLLOWUP_EXAMPLES}
                  onSelect={handleInsertExample}
                  disabled={loading}
                />
              </section>

              <section className="tom-help-section">
                <h3>Privacy</h3>
                <ul>
                  <li>Your planner stays local-first, on this device.</li>
                  <li>Only a compact, read-only planner summary is sent to Tom.</li>
                  <li>Tom cannot modify your planner data.</li>
                </ul>
              </section>

              <section className="tom-help-section">
                <h3>Sources &amp; Availability</h3>
                <p>
                  Answers using live provider data credit ThemeParks.wiki or Queue-Times. Information
                  can be unavailable or incomplete, so treat &ldquo;can&rsquo;t confirm&rdquo; as unknown.
                </p>
                <p>
                  These entertainment, event, schedule, park-hours, and planner answers are Ask Tom
                  features. Tom on Discord handles live waits but not all of the above.
                </p>
              </section>

              <section className="tom-help-section">
                <h3>Current Limitations</h3>
                <p>Tom cannot currently:</p>
                <ul>
                  <li>Add, edit, or move planner items</li>
                  <li>Optimize itineraries</li>
                  <li>Synchronize with Disney accounts</li>
                </ul>
              </section>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
