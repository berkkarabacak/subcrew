// Initial state for the browser's agents pill. Only called for active projects in the sidebar list.
import { db } from './db.js';
import { planCounts } from './idle.js';
import { conversationTitle } from './conversations.js';
import { redact } from './redact.js';

const assistant = db.prepare("SELECT seq, ts, content FROM run_logs WHERE run_id = ? AND type = 'assistant' AND trim(content) != '' ORDER BY seq DESC LIMIT 1");
const recent = db.prepare('SELECT id, started_at FROM run_steps WHERE run_id = ? ORDER BY id DESC LIMIT 240');
const tools = db.prepare('SELECT id, kind, is_test FROM run_steps WHERE run_id = ? AND ended_at IS NULL ORDER BY id');

export function liveSession(project) {
  const id = project.active_run_id;
  const run = db.prepare(`SELECT agent, started_at, cost_usd, started_by_kind, started_by, started_by_id, review_of
    FROM runs WHERE id = ? AND project_id = ? AND status = 'running'`).get(id, project.id);
  if (!run) return null;
  const plan = planCounts(project.id);
  // A plan with every step done says nothing about the work going on now: the pill then shows "Working".
  const { done, total } = plan.done < plan.total ? plan : { done: 0, total: 0 };
  const message = run.review_of == null ? assistant.get(id) : null;
  if (message) message.content = redact(message.content).trim().slice(0, 180);
  return {
    id, agent: run.agent ?? project.agent, started: Date.parse(run.started_at), cost: run.cost_usd,
    sender: run.started_by_kind === 'mcp' ? { id: run.started_by_id, name: run.started_by } : null,
    title: project.active_conversation_id ? redact(conversationTitle(project.active_conversation_id)) : project.name,
    done, total, message, tools: tools.all(id),
    starts: recent.all(id).reverse().map((step) => [step.id, Date.parse(step.started_at)]),
  };
}
