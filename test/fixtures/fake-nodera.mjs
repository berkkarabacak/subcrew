// A stand-in for Nodera used by the tests: it answers POST /api/v1/crew/sync the way Nodera does (an order comes again
// until Subcrew names it, a stop until the work has ended, and an end is settled), and records what Subcrew said.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export const NODERA_KEY = 'ncrew_test_key_that_is_long_enough';
const ENDS = ['done', 'failed', 'stopped'];

export async function fakeNodera() {
  const turns = new Map();
  const nodera = {
    key: NODERA_KEY, calls: [], agents: [], places: [], /** Answers that get lost on the way, by count. */ lose: 0, turns,
    project: { id: randomUUID(), key: 'LAMP', name: 'Lamp shop' },

    /** An item for an agent, or one more message about the same one (`job` of an earlier turn). */
    give(agent, title, more = {}) {
      const number = turns.size + 1;
      const turn = {
        id: randomUUID(), job: randomUUID(), kind: more.comment ? 'comment' : 'task', agent, item: { key: `LAMP-${number}`, title, address: 'https://nodera.example.test/p/1/items/LAMP-1' },
        project: this.project, place: null, repository: null, base: null, from: 'Mira', about: title, comment: null,
        docs: [{ slug: 'start-here', title: 'Start here', body: 'The shop sells lamps.' }], docsLeftOut: [], ...more,
      };
      turns.set(turn.id, { order: turn, said: [], named: false, ended: false, stop: false });
      return turn;
    },
    tell(turn, comment) {
      return this.give(turn.agent, turn.item.title, { job: turn.job, item: turn.item, comment });
    },
    said: (turn) => turns.get(turn.id).said.at(-1),
    states: (turn) => [...new Set(turns.get(turn.id).said.map(({ state }) => state))],
    stop(turn) {
      turns.get(turn.id).stop = true;
    },
    async until(turn, state, ms = 20_000) {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (this.said(turn)?.state === state) return this.said(turn);
      throw new Error(`${turn.item.key} is not ${state}: ${JSON.stringify(turns.get(turn.id).said.slice(-3))}`);
    },
    async calledAgain(count = 2) {
      const from = this.calls.length;
      for (let i = 0; i < 300 && this.calls.length < from + count; i++) await sleep(50);
    },
  };
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    const answer = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${nodera.key}`) return answer(401, { error: 'unknown key' });
    if (req.url !== '/api/v1/crew/sync' || req.headers.origin) return answer(404, {});
    const report = JSON.parse(text);
    nodera.calls.push(report);
    nodera.agents = report.agents;
    nodera.places = report.places ?? nodera.places;
    const settled = [];
    const stop = [];
    for (const work of report.work) {
      const turn = turns.get(work.id);
      if (!turn) {
        (ENDS.includes(work.state) ? settled : stop).push(work.id);
        continue;
      }
      turn.named = true;
      turn.said.push(work);
      if (ENDS.includes(work.state)) {
        turn.ended = true;
        settled.push(work.id);
      } else if (turn.stop) stop.push(work.id);
    }
    const named = new Set(report.work.map(({ id }) => id));
    const orders = [...turns.values()].filter((turn) => !turn.named && !turn.ended && !named.has(turn.order.id)).map(({ order }) => order);
    if (nodera.lose > 0) {
      nodera.lose -= 1;
      return req.socket.destroy();
    }
    answer(200, { orders, stop, settled, seconds: 0.2 });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  nodera.address = `http://127.0.0.1:${server.address().port}`;
  nodera.close = () => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
  return nodera;
}
