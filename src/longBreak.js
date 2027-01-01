// "Fresh start after a long break" (Subcrew 1.12.0): when Kimi or ChatGPT would continue a saved session after the
// provider's prompt cache has expired and the context is large, start a fresh agent session in the SAME chat with a
// richer hand-over instead of paying again for the whole old context. Pure functions and constants only (no DB, no fs).

export const LONG_BREAK_LIMITS = Object.freeze({
  contextTokens: 120_000,
  breakMs: Object.freeze({ kimi: 30 * 60_000, codex: 2 * 60 * 60_000 }),
});

export const LONG_BREAK_HANDOFF_LIMITS = Object.freeze({
  replyChars: 6_000,
  messagesChars: 14_000,
  messageChars: 2_000,
});

// Messages written by Subcrew itself for automatic check fixes or review repairs, not by the owner.
const AUTO_MESSAGE_PREFIXES = ['Automatic checks failed.', 'Automatic risky-change review found', 'SUBCREW RISK REVIEW', 'Risk review:'];

/**
 * Whether a new run that would resume the project's saved agent session should start a fresh session instead because
 * of a long break with a large context. Returns { breakMs } or null. Strict borders: break longer than the limit and
 * context strictly above contextTokens. Unknown end time or context, another agent, a disabled setting, a restart, a
 * check follow-up, a review or a review repair all return null (continue as today).
 */
export function freshStartAfterBreak({
  agent, endedAt, contextTokens, now = Date.now(), enabled = true,
  restart = false, checkFollowUp = false, review = false, reviewRepair = false,
} = {}) {
  if (!enabled || restart || checkFollowUp || review || reviewRepair) return null;
  if (!Object.hasOwn(LONG_BREAK_LIMITS.breakMs, agent)) return null;
  const limitMs = LONG_BREAK_LIMITS.breakMs[agent];
  const endedMs = endedAt instanceof Date ? endedAt.getTime()
    : typeof endedAt === 'number' ? endedAt
      : typeof endedAt === 'string' && endedAt.trim() ? Date.parse(endedAt) : NaN;
  if (!Number.isFinite(endedMs)) return null;
  if (typeof contextTokens !== 'number' || !Number.isFinite(contextTokens) || contextTokens <= LONG_BREAK_LIMITS.contextTokens) return null;
  const nowMs = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : NaN;
  if (!Number.isFinite(nowMs)) return null;
  const breakMs = nowMs - endedMs;
  if (!(breakMs > limitMs)) return null;
  return { breakMs };
}

/** "45 minutes", "3 hours" or "2 days". */
export function breakLengthText(breakMs) {
  const minutes = Math.max(1, Math.round(Number(breakMs) / 60_000) || 1);
  const [n, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 48 * 60 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1440), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** The one quiet line in the chat for a long-break fresh start. */
export function freshBreakLogLine(breakMs) {
  return `Fresh start after a break of ${breakLengthText(breakMs)}, to save tokens. The agent has the latest messages and the project's memory.`;
}

/**
 * Hand-over text for a long-break fresh start. `reply` is the agent's last final reply (given complete up to 6,000
 * characters); `messages` are the other recent messages ({ type, content }, not repeating the reply rows) ordered
 * NEWEST first: the latest are kept up to 14,000 characters in total, each cut at 2,000 characters, automatic
 * check/review messages skipped, and put oldest first before the last reply.
 */
export function longBreakHandoffText({ reply = null, messages = [] } = {}) {
  const limits = LONG_BREAK_HANDOFF_LIMITS;
  const picked = [];
  let used = 0;
  for (const entry of Array.isArray(messages) ? messages : []) {
    const content = typeof entry?.content === 'string' ? entry.content : '';
    if (!content.trim() || AUTO_MESSAGE_PREFIXES.some((prefix) => content.startsWith(prefix))) continue;
    const label = entry.type === 'user' ? 'Owner: ' : 'Agent: ';
    const cut = content.slice(0, limits.messageChars);
    const sep = picked.length ? 2 : 0;
    const room = limits.messagesChars - used - sep - label.length;
    if (room <= 0) break;
    const piece = cut.slice(0, room);
    picked.push(`${label}${piece}`);
    used += sep + label.length + piece.length;
    if (piece.length < cut.length) break;
  }
  picked.reverse();

  const finalReply = typeof reply === 'string' ? reply.trim().slice(0, limits.replyChars) : '';
  let text =
    '\n\n# Fresh start after a long break\n\n' +
    'Note for this session: this chat was continued after a long break; the files are as the last session left them; ' +
    'look at the memory and `git diff`/`git log` before reading many files; read only what the new message needs. ' +
    'The project memory and the most recent request are above. This session starts fresh to save tokens.';
  if (picked.length) text += `\n\nEarlier messages (oldest first, latest kept):\n\n${picked.join('\n\n')}`;
  if (finalReply) text += `\n\nAgent's last final reply:\n\n${finalReply}`;
  return `${text}\n`;
}
