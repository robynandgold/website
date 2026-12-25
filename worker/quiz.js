// POST /api/quiz — who played the Christmas quiz and what they answered.
//
// Three shapes, all POST:
//   { id, name, picks }     → save one finished quiz (public)
//   { password }            → { entries: [{ id, name, picks, at }, …] }
//   { password, remove }    → delete one entry by id
//
// A pick is an option's position, or -1 when the time ran out.
// Only the picks are stored, never a score: the results page marks them
// against src/js/christmas-quiz-questions.js, so fixing a wrong answer there
// re-marks everyone who has already played.
//
// Saving is open to anyone with the link, so the row's shape is fixed, a
// repeat of the same id is ignored (a retry can't count twice), and a day's
// entries are capped.
import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';

export const QUESTIONS = 20;
export const NAME_MAX = 40;
export const PER_DAY = 300;

const SCHEMA =
  'CREATE TABLE IF NOT EXISTS quiz_entries (' +
  'id TEXT PRIMARY KEY, name TEXT NOT NULL, ' +
  'picks TEXT NOT NULL, at INTEGER NOT NULL)';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

/** Check a finished quiz. Returns { value } or { error }. */
export function validateEntry(body) {
  const b = body || {};
  const id = String(b.id || '');
  if (!/^[a-z0-9-]{8,64}$/.test(id)) return { error: 'Invalid entry' };
  const name = String(b.name == null ? '' : b.name).replace(/\s+/g, ' ').trim();
  if (!name || name.length > NAME_MAX) return { error: 'Please enter a name.' };
  const picks = b.picks;
  if (!Array.isArray(picks) || picks.length !== QUESTIONS || !picks.every(p => [-1, 0, 1, 2, 3].includes(p))) {
    return { error: 'Invalid answers' };
  }
  return { value: { id, name, picks: JSON.stringify(picks) } };
}

function passwordOk(given, expected) {
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}

async function review(body, env) {
  if (!env.ADMIN_PASSWORD) return json({ error: 'Admin access is not configured on the server.' }, 500);
  if (!passwordOk(body.password, env.ADMIN_PASSWORD)) return json({ error: 'Incorrect password' }, 401);
  if (!env.DB) return json({ error: 'The quiz database is not set up.' }, 503);
  try {
    await env.DB.prepare(SCHEMA).run();
    if (body.remove !== undefined) {
      await env.DB.prepare('DELETE FROM quiz_entries WHERE id = ?1').bind(String(body.remove)).run();
      return json({ ok: true });
    }
    const rs = await env.DB.prepare('SELECT id, name, picks, at FROM quiz_entries ORDER BY at').all();
    return json({
      entries: (rs.results || []).map(r => ({
        id: r.id, name: r.name, picks: JSON.parse(r.picks), at: Number(r.at),
      })),
    });
  } catch (err) {
    console.error('[quiz] Review failed:', err && err.message);
    return json({ error: 'Could not reach the quiz database.' }, 502);
  }
}

export async function handleQuiz(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (err) {
    return json({ error: 'Invalid request' }, 400);
  }
  if (body && body.password !== undefined) return review(body, env);

  // Browsers always send Origin on a cross-origin POST, so this stops another
  // site posting entries.
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: 'Not allowed' }, 403);

  const { value, error } = validateEntry(body);
  if (error) return json({ error }, 400);
  if (!env.DB) return json({ error: 'The quiz database is not set up.' }, 503);

  const now = Date.now();
  try {
    await env.DB.prepare(SCHEMA).run();
    const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM quiz_entries WHERE at > ?1')
      .bind(now - 86400e3).first();
    if (Number(recent && recent.n) >= PER_DAY) return json({ error: 'Too many entries today.' }, 429);
    await env.DB.prepare('INSERT OR IGNORE INTO quiz_entries (id, name, picks, at) VALUES (?1, ?2, ?3, ?4)')
      .bind(value.id, value.name, value.picks, now).run();
  } catch (err) {
    console.error('[quiz] Save failed:', err && err.message);
    return json({ error: 'Could not save.' }, 502);
  }
  return json({ ok: true });
}
