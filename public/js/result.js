// Pick the last reply, never a progress update from before the last command or user message.
// Keep its log number so that search links still reach it after it moves into the result.
export function resultReply(run) {
  if (!run.changed_count || run.status === 'running') return null;
  const logs = run.logs ?? [];
  const last = logs.findLast((l) => ['assistant', 'tool', 'user'].includes(l.type));
  if (last?.type === 'assistant') return { seq: last.seq, text: last.content };
  return { text: logs.some((l) => l.type === 'assistant') ? '' : run.summary ?? '' };
}

// Show the agent's own words once. Fold extra detail, leaving the opening paragraph
// and a final question or explicit request for a decision in view.
export function splitReply(text) {
  let body = text.trim();
  let decision = '';
  const line = body.slice(body.lastIndexOf('\n') + 1).trim();
  const plain = line.replace(/^[#*\s>-]+/, '');
  const request = /^(?:open (?:point|question)|(?:your )?decision(?: needed| required|(?=:))|(?:i |we )?needs? your (?:input|approval)|action needed|please (?:choose|confirm|decide|approve|let me know))\b/i;
  if (request.test(plain)) decision = line;
  else if (/[?？][*_"'’”)]*$/.test(line) && !/^(`|https?:)/.test(plain)) {
    decision = line.split(/(?<=[.!])\s+/).at(-1);
  }
  if (decision) body = body.slice(0, -decision.length).trimEnd();

  let lead = body.split(/\r?\n\s*\r?\n/, 1)[0];
  if (/^(?:```|~~~|\|)/.test(lead)) lead = '';
  if (lead.length > 300) lead = lead.slice(0, 300).match(/^.*?[.!](?=\s)/)?.[0] ?? '';
  return { lead, more: body.slice(lead.length).trim(), decision };
}

export function resultActions(run, { writable, guest, project, conversationId, busy }) {
  const allowed = writable && !guest && !busy && run.status !== 'running' && run.review_of == null &&
    project.conversation_id === conversationId && run.conversation_id === conversationId;
  return {
    undo: allowed && Boolean(run.restore_available) && (run.changed_count > 0 || run.status !== 'success'),
    resume: allowed && !project.queued?.length && !project.run_blocked_reason && Boolean(run.changed_count || run.test_outcome),
  };
}
