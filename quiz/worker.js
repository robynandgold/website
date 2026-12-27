// The Stephen's Day family quiz: a site of its own, nothing to do with the shop.
// It closed on 27 Dec 2026: the page says so and nothing new is saved, but the
// saved answers and results page remain. The playable version is in git history.
//
//   GET    /api/entries                        everyone's answers (needs the key)
//   DELETE /api/entries?id=…                   remove one entry (needs the key)
//   GET    /api/health                         is the store reachable?
//
// A pick is an option's position, or -1 when the time ran out. Scores aren't
// stored: the results page marks picks against public/questions.js.
import { DurableObject } from 'cloudflare:workers';

// SHA-256 of the random key at the end of the results link. The key itself is
// not in this (public) repo and can't be worked out from this.
const KEY_HASH = 'd75bf494afe1c90d02059bb2ad182994446f1dbc320bcf5080452fa1c33fdc6e';

const json = (data, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

async function keyOk(request) {
  const given = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(given));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('') === KEY_HASH;
}

export class QuizEntries extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, name TEXT NOT NULL, picks TEXT NOT NULL, at INTEGER NOT NULL)');
  }
  list() {
    return this.sql.exec('SELECT id, name, picks, at FROM entries ORDER BY at').toArray()
      .map(r => ({ ...r, picks: JSON.parse(r.picks) }));
  }
  remove(id) { this.sql.exec('DELETE FROM entries WHERE id = ?', id); }
  ping() { return true; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const store = env.ENTRIES.get(env.ENTRIES.idFromName('stephens-day-2026'));
    try {
      if (url.pathname === '/api/health') return json({ ok: await store.ping() });
      if (url.pathname !== '/api/entries') return json({ error: 'Not found' }, 404);

      if (request.method === 'POST') return json({ error: 'The quiz is over.' }, 410);
      if (!await keyOk(request)) return json({ error: 'This page needs the full results link, including the part after the #.' }, 401);
      if (request.method === 'GET') return json({ entries: await store.list() });
      if (request.method === 'DELETE') {
        await store.remove(url.searchParams.get('id') || '');
        return json({ ok: true });
      }
      return json({ error: 'Not allowed' }, 405);
    } catch (err) {
      console.error('[quiz]', err);
      return json({ error: 'Could not reach the saved answers.' }, 502);
    }
  },
};
