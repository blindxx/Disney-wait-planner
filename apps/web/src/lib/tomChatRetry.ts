/**
 * tomChatRetry.ts — Phase 15.5A: failed/rate-limited Tom questions return to the input box, so their user bubble must
 * leave the history (otherwise the retry stacks a duplicate bubble). Pure; the page applies it only in the same-session /
 * same-identity restore branch of `submitQuestion`, so other sessions/profiles and successful turns are never touched.
 *
 * DEV checks: `runDevTomChatRetryCases()` (run manually; returns failing labels).
 */

/** History without the single user message `id` (by id, never by text); the same array when it is absent or not a user message. */
export function dropFailedQuestionMessage<T extends { id: string; role: string }>(messages: readonly T[], id: string): T[] {
  const index = messages.findIndex((m) => m.id === id && m.role === "user");
  return index === -1 ? (messages as T[]) : [...messages.slice(0, index), ...messages.slice(index + 1)];
}

export function runDevTomChatRetryCases(): string[] {
  const fails: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) fails.push(label); };
  const u1 = { id: "u1", role: "user", text: "Q1" }, t1 = { id: "t1", role: "tom", text: "A1" };
  const u2 = { id: "u2", role: "user", text: "Q2" }, uDup = { id: "u3", role: "user", text: "Q2" };
  const out = dropFailedQuestionMessage([u1, t1, u2], "u2");
  check("failed question's bubble is removed, successful history untouched", out.length === 2 && out[0] === u1 && out[1] === t1);
  const retried = [...out, { id: "u4", role: "user", text: "Q2" }];
  check("retry after restore yields exactly one bubble for the question", retried.filter((m) => m.text === "Q2").length === 1);
  const same = [u1, t1, u2, uDup];
  const r = dropFailedQuestionMessage(same, "u2");
  check("removal is by id, not text (an identical earlier/later question stays)", r.length === 3 && r.some((m) => m.id === "u3") && !r.some((m) => m.id === "u2"));
  check("unknown id leaves the same history (e.g. session reset replaced it)", dropFailedQuestionMessage([t1], "u2").length === 1 && dropFailedQuestionMessage([u1, t1], "zzz")[0] === u1);
  check("never removes a non-user message even with a matching id", dropFailedQuestionMessage([t1], "t1").length === 1);
  const frozen = Object.freeze([u1, u2]);
  check("input history is not mutated", dropFailedQuestionMessage(frozen, "u2").length === 1 && frozen.length === 2);
  return fails;
}
