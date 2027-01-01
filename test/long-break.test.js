// Pure tests for "fresh start after a long break": decision borders and exclusions, quiet log line and hand-over text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LONG_BREAK_LIMITS, LONG_BREAK_HANDOFF_LIMITS, freshStartAfterBreak, breakLengthText, freshBreakLogLine, longBreakHandoffText,
} from '../src/longBreak.js';
import { SHOWN_SYSTEM } from '../public/js/chat.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse('2027-01-01T12:00:00.000Z');
const base = {
  agent: 'kimi', endedAt: new Date(NOW - 31 * MIN).toISOString(), contextTokens: 120_001, now: NOW,
};

test('limits are the specified constants', () => {
  assert.equal(LONG_BREAK_LIMITS.contextTokens, 120_000);
  assert.equal(LONG_BREAK_LIMITS.breakMs.kimi, 30 * MIN);
  assert.equal(LONG_BREAK_LIMITS.breakMs.codex, 2 * HOUR);
  assert.deepEqual(LONG_BREAK_HANDOFF_LIMITS, { replyChars: 6_000, messagesChars: 14_000, messageChars: 2_000 });
});

test('Kimi break border: strictly longer than 30 minutes', () => {
  assert.equal(freshStartAfterBreak({ ...base, endedAt: new Date(NOW - 30 * MIN).toISOString() }), null);
  assert.equal(freshStartAfterBreak({ ...base, endedAt: new Date(NOW - 30 * MIN - 1).toISOString() })?.breakMs, 30 * MIN + 1);
  assert.equal(freshStartAfterBreak({ ...base, endedAt: NOW - 30 * MIN }) !== null, false, 'numeric endedAt accepted too');
  assert.deepEqual(freshStartAfterBreak({ ...base, endedAt: new Date(NOW - 30 * MIN - 5) }), { breakMs: 30 * MIN + 5 });
});

test('ChatGPT (codex) break border: strictly longer than 2 hours', () => {
  assert.equal(freshStartAfterBreak({ ...base, agent: 'codex', endedAt: new Date(NOW - 2 * HOUR).toISOString() }), null);
  assert.equal(freshStartAfterBreak({ ...base, agent: 'codex', endedAt: new Date(NOW - 2 * HOUR - 1).toISOString() })?.breakMs, 2 * HOUR + 1);
  assert.equal(freshStartAfterBreak({ ...base, agent: 'codex', endedAt: new Date(NOW - 45 * MIN).toISOString() }), null, 'a 45 min break is short for ChatGPT');
  assert.notEqual(freshStartAfterBreak({ ...base, agent: 'kimi', endedAt: new Date(NOW - 45 * MIN).toISOString() }), null, '45 min is long for Kimi');
});

test('context border: strictly above 120,000 tokens, for both agents', () => {
  for (const agent of ['kimi', 'codex']) {
    const endedAt = new Date(NOW - 5 * HOUR).toISOString();
    assert.equal(freshStartAfterBreak({ ...base, agent, endedAt, contextTokens: 119_999 }), null);
    assert.equal(freshStartAfterBreak({ ...base, agent, endedAt, contextTokens: 120_000 }), null);
    assert.deepEqual(freshStartAfterBreak({ ...base, agent, endedAt, contextTokens: 120_001 }), { breakMs: 5 * HOUR });
  }
});

test('unknown or invalid context or end time always continues as today', () => {
  for (const endedAt of [null, undefined, '', '   ', 'not a date', NaN, Infinity]) {
    assert.equal(freshStartAfterBreak({ ...base, endedAt }), null, `endedAt ${String(endedAt)}`);
  }
  for (const contextTokens of [null, undefined, NaN, Infinity, -Infinity, -5, '150000', true, {}]) {
    assert.equal(freshStartAfterBreak({ ...base, contextTokens }), null, `contextTokens ${String(contextTokens)}`);
  }
  assert.equal(freshStartAfterBreak({ ...base, endedAt: new Date(NOW + HOUR).toISOString() }), null, 'end time after now (clock skew) is not a break');
  assert.equal(freshStartAfterBreak(), null);
  assert.equal(freshStartAfterBreak({}), null);
});

test('default now is the current time', () => {
  const realNow = Date.now();
  const decision = freshStartAfterBreak({ agent: 'kimi', endedAt: new Date(realNow - 31 * MIN).toISOString(), contextTokens: 150_000 });
  assert.ok(decision && decision.breakMs >= 31 * MIN && decision.breakMs < 32 * MIN);
});

test('other agents never get a long-break fresh start', () => {
  for (const agent of ['antigravity', 'openai', 'claude', 'openrouter', 'gemini', '__proto__', 'constructor', 'toString', '', undefined, null]) {
    assert.equal(freshStartAfterBreak({ ...base, agent }), null, `agent ${String(agent)}`);
  }
});

test('setting off and excluded run kinds never get a long-break fresh start', () => {
  assert.equal(freshStartAfterBreak({ ...base, enabled: false }), null);
  for (const flag of ['restart', 'checkFollowUp', 'review', 'reviewRepair']) {
    assert.equal(freshStartAfterBreak({ ...base, [flag]: true }), null, flag);
  }
});

test('quiet log line wording and chat visibility (SHOWN_SYSTEM)', () => {
  assert.equal(breakLengthText(3 * HOUR), '3 hours');
  assert.equal(breakLengthText(45 * MIN), '45 minutes');
  assert.ok(SHOWN_SYSTEM.test(freshBreakLogLine(3 * HOUR)), 'chat SHOWN_SYSTEM renders the quiet line');
  assert.ok(!/^Starting a fresh .*\((no previous session|a fresh session was requested)\)/.test(freshBreakLogLine(3 * HOUR)), 'not hidden by new-chat fresh filter');
  assert.ok(!SHOWN_SYSTEM.test('Saving a restore point of the project folder…'), 'bookkeeping lines still hidden');
  assert.equal(
    freshBreakLogLine(3 * HOUR),
    "Fresh start after a break of 3 hours, to save tokens. The agent has the latest messages and the project's memory."
  );
  assert.equal(
    freshBreakLogLine(40 * MIN),
    "Fresh start after a break of 40 minutes, to save tokens. The agent has the latest messages and the project's memory."
  );
});

test('hand-over text says what the fresh agent needs to hear', () => {
  const text = longBreakHandoffText({ reply: 'All done with the map.', messages: [{ type: 'user', content: 'Build a map please' }] });
  assert.match(text, /this chat was continued after a long break/);
  assert.match(text, /the files are as the last session left them/);
  assert.match(text, /look at the memory/);
  assert.ok(text.includes('`git diff`/`git log`'));
  assert.match(text, /before reading many files/);
  assert.match(text, /read only what the new message needs/);
  assert.match(text, /memory/);
  assert.ok(text.includes("Agent's last final reply:\n\nAll done with the map."));
  const msgPos = text.indexOf('Owner: Build a map please');
  const replyPos = text.indexOf('All done with the map.');
  assert.ok(msgPos !== -1 && replyPos > msgPos, 'earlier messages come before the agent last reply');
});

test('last final reply is complete up to 6,000 characters and cut at 6,000', () => {
  const shortReply = `start-${'x'.repeat(5_480)}-end`;
  assert.equal(shortReply.length, 5_490);
  assert.ok(longBreakHandoffText({ reply: shortReply, messages: [] }).includes(shortReply), 'short reply kept whole');
  const longReply = `BEGIN-${'y'.repeat(7_000)}-NEVER`;
  const text = longBreakHandoffText({ reply: longReply, messages: [] });
  const after = text.split("Agent's last final reply:\n\n")[1].trim();
  assert.equal(after, longReply.slice(0, 6_000));
  assert.equal(after.length, 6_000);
  assert.ok(!text.includes('NEVER'));
});

test('earlier messages are each cut at 2,000 and kept newest up to 14,000 in total', () => {
  const messages = [];
  // Newest first: m29 is newest, m0 oldest.
  for (let i = 29; i >= 0; i--) {
    messages.push({ type: i % 2 ? 'assistant' : 'user', content: `tag-m${i}:` + 'a'.repeat(1_490) });
  }
  const text = longBreakHandoffText({ reply: 'FINAL', messages });
  const section = text.split('Earlier messages (oldest first, latest kept):\n\n')[1].split("\n\nAgent's last final reply:")[0];
  assert.ok(section.length <= 14_000, `messages section ${section.length} chars exceeds 14,000`);
  const lines = section.split('\n\n');
  for (const line of lines) assert.ok(line.length <= 2_000 + 'Agent: '.length, 'each message line is at most 2,000 chars plus label');
  assert.ok(lines.some((l) => l.includes('tag-m29:')), 'newest message kept');
  assert.ok(lines.some((l) => l.includes('tag-m28:')), 'second newest message kept');
  assert.ok(!lines.some((l) => l.includes('tag-m0:')), 'oldest message dropped');
  const positions = lines.map((l) => Number(l.match(/tag-m(\d+):/)[1]));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b), 'selected messages are in chronological order');

  const cutTest = longBreakHandoffText({ reply: null, messages: [{ type: 'user', content: 'B'.repeat(5_000) }] });
  const body = cutTest.split('Earlier messages (oldest first, latest kept):\n\n')[1].replace(/^\s*Owner: /, '').trim();
  assert.equal(body.length, 2_000);
});

test('automatic check and review messages are left out and do not eat the budget', () => {
  const messages = [
    { type: 'assistant', content: 'Real agent answer kept.' },
    { type: 'user', content: 'Automatic checks failed. Fix the failures below.\nSECRET CHECK OUTPUT' },
    { type: 'user', content: 'Automatic risky-change review found 2 possible problems.\nSECRET REVIEW FINDINGS' },
    { type: 'user', content: 'Owner real question kept.' },
  ];
  const text = longBreakHandoffText({ reply: null, messages });
  assert.ok(text.includes('Owner: Owner real question kept.'));
  assert.ok(text.includes('Agent: Real agent answer kept.'));
  assert.ok(!text.includes('SECRET CHECK OUTPUT'));
  assert.ok(!text.includes('Automatic checks failed.'));
  assert.ok(!text.includes('Automatic risky-change review found'));
  assert.ok(!text.includes('SECRET REVIEW FINDINGS'));
});

test('no reply or no messages still gives a valid hand-over', () => {
  assert.ok(longBreakHandoffText({}).includes('# Fresh start after a long break'));
  assert.ok(longBreakHandoffText({ reply: null, messages: [] }).includes('this chat was continued after a long break'));
});
