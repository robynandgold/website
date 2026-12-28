// After Dinner Quiz: the same questions for everyone each day, changing at midnight
// Irish time. General knowledge is the main quiz, and each topic has its own. Files in public/ are served as they are.
//
//   GET    /api/group?g=code                       a group's name (public)
//   GET    /api/topics                             the quizzes on today
//   POST   /api/groups   { name }                  make a group: { code, key }
//   POST   /api/start    { g?, player, name, topic?, from? } begin, or pick up, today's quiz
//                        from: where else this phone has played today (group
//                        codes, or '' for solo), so one go counts in every group
//                        In the calls below, `date` is the quiz: 2027-01-01, or
//                        2027-01-01-sport for a topic.
//   POST   /api/answer   { g?, player, date, i, pick }   the answer as typed, or -1 for none
//   POST   /api/next     { g?, player, date, i }   open question i
//   POST   /api/scores   { g, player, date }       the quiz's names and scores, once this player has finished
//   GET    /api/results?g=code                     every member's quizzes (needs the key)
//   GET    /api/questions?g=code&date=…            a quiz's questions and answers (needs the key)
//   DELETE /api/results?g=code&date=…&player=…     remove one quiz (needs the key)
//   DELETE /api/groups?g=code                      remove the group (needs the key)
//   GET    /api/usage                              totals for the site's owner (needs the owner's key)
//   GET    /api/bank-key                           the public key questions are encrypted with
//   GET    /api/health                             can today's questions be read?
//
// Questions are handed out one at a time and marked here, with the clock kept
// here too, so the answers are never in the page for a player to find. This repo
// is public, so the question files are encrypted: see tools/bank.mjs.
import { DurableObject } from 'cloudflare:workers';
import { TYPED_FROM, secondsFor, isRight, GENERAL, TOPICS, QUIZ, quizId, topicOf, aboutQuiz, irishDate, pickSet, cleanText, groupCode, sha256 } from './lib.js';

const GRACE_MS = 3_000;          // a tap in the last second still has to travel
const PLAYERS_PER_DAY = 300;     // in one group
const GROUPS_PER_DAY = 300;      // across the site
const GROUPS_PER_VISITOR = 10;
const MAX_FROM = 10;               // other groups looked in for today's score
const SOLO_KEPT_MS = 3 * 86400e3;

// SHA-256 of the random key in the owner's usage link. The key isn't in this
// (public) repo and can't be worked out from this.
const OWNER_KEY_HASH = 'd5d333a07898bd7fbc20b3aba5e7de911a64160ae99d576c77baac389fe5c477';
// The check that runs after each deploy (test/live.mjs) isn't a visitor.
const CHECK_PLAYER = 'deploy-check-0000000';
const CHECK_GROUP = 'Deploy check';

const json = (data, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const fail = (error, status = 400, more) => ({ error, status, ...more });

const RSA = { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
const bytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

// One instance. Holds the private key that opens the question files, and counts
// new groups so nobody can create them by the thousand.
export class Bank extends DurableObject {
  sets = new Map();

  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS made (who TEXT NOT NULL, at INTEGER NOT NULL)');
    // Totals only: no names, and players only as a salted hash of a random id.
    // One row for each quiz: `date` is the day, plus the topic if it has one.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS days (
      date TEXT PRIMARY KEY, players INTEGER NOT NULL DEFAULT 0, solo INTEGER NOT NULL DEFAULT 0,
      finished INTEGER NOT NULL DEFAULT 0, marks INTEGER NOT NULL DEFAULT 0,
      groups_made INTEGER NOT NULL DEFAULT 0, groups_active INTEGER NOT NULL DEFAULT 0)`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS people (who TEXT PRIMARY KEY, days INTEGER NOT NULL, last TEXT NOT NULL)');
    ctx.blockConcurrencyWhile(async () => {
      this.keys = await ctx.storage.get('keys');
      if (this.keys) return;
      const pair = await crypto.subtle.generateKey(RSA, true, ['encrypt', 'decrypt']);
      this.keys = {
        pub: await crypto.subtle.exportKey('jwk', pair.publicKey),
        priv: await crypto.subtle.exportKey('jwk', pair.privateKey),
        salt: crypto.randomUUID(),
      };
      await ctx.storage.put('keys', this.keys);
    });
  }

  publicKey() { return this.keys.pub; }

  async file(name) {
    const res = await this.env.ASSETS.fetch(`https://assets.local/bank/${name}.json`);
    if (!res.ok) throw new Error(`No question file ${name}`);
    return res.json();
  }

  // Which set a quiz uses. Normally the one written for that day.
  async setFor(id) { return pickSet(await this.file('index'), id); }

  // The topics that have questions today.
  async topics() {
    const today = irishDate();
    const sets = await this.file('index');
    return Object.entries(TOPICS)
      .filter(([topic]) => sets.some(s => topicOf(s) === topic && s.slice(0, 10) <= today))
      .map(([id, about]) => ({ id, ...about }));
  }

  async questions(set) {
    if (this.sets.has(set)) return this.sets.get(set);
    const { key, iv, data } = await this.file(set);
    const priv = await crypto.subtle.importKey('jwk', this.keys.priv, RSA, false, ['decrypt']);
    const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, priv, bytes(key));
    const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const text = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(iv) }, aes, bytes(data)));
    const questions = JSON.parse(text);
    this.sets.set(set, questions);
    return questions;
  }

  count(date, add) {
    this.sql.exec('INSERT OR IGNORE INTO days (date) VALUES (?)', date);
    for (const column of ['players', 'solo', 'finished', 'marks', 'groups_made', 'groups_active']) {
      if (add[column]) this.sql.exec(`UPDATE days SET ${column} = ${column} + ? WHERE date = ?`, add[column], date);
    }
  }
  async countPlayer(id, player, add) {
    const who = await sha256(this.keys.salt + player);
    const date = id.slice(0, 10);
    this.count(id, add);
    this.sql.exec(`INSERT INTO people (who, days, last) VALUES (?, 1, ?)
      ON CONFLICT (who) DO UPDATE SET days = days + (last != excluded.last), last = excluded.last`, who, date);
  }
  async usage(key) {
    if (await sha256(key) !== OWNER_KEY_HASH) return null;
    return {
      today: irishDate(), topics: TOPICS,
      days: this.sql.exec('SELECT * FROM days ORDER BY date DESC').toArray(),
      peopleToday: this.sql.exec('SELECT COUNT(*) AS n FROM people WHERE last = ?', irishDate()).one().n,
      people: this.sql.exec('SELECT COUNT(*) AS n FROM people').one().n,
      returning: this.sql.exec('SELECT COUNT(*) AS n FROM people WHERE days > 1').one().n,
    };
  }

  // The visitor is kept for a day, only as a salted hash.
  async mayCreate(ip) {
    const who = await sha256(this.keys.salt + ip);
    const now = Date.now();
    this.sql.exec('DELETE FROM made WHERE at < ?', now - 86400e3);
    const { n } = this.sql.exec('SELECT COUNT(*) AS n FROM made').one();
    const mine = this.sql.exec('SELECT COUNT(*) AS n FROM made WHERE who = ?', who).one().n;
    if (n >= GROUPS_PER_DAY || mine >= GROUPS_PER_VISITOR) return false;
    this.sql.exec('INSERT INTO made (who, at) VALUES (?, ?)', who, now);
    return true;
  }
}

// One instance per group, so a group's key can only ever reach its own members.
// Somebody playing alone gets an instance too, which clears itself after 3 days.
export class Group extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.bank = env.BANK.get(env.BANK.idFromName('bank'));
    // Only a real group has tables; asking about a made-up code stores nothing.
    this.ready = this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'quizzes'").toArray().length > 0;
  }

  setUp() {
    this.sql.exec('CREATE TABLE IF NOT EXISTS about (name TEXT NOT NULL, key_hash TEXT NOT NULL, at INTEGER NOT NULL)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS quizzes (
      date TEXT NOT NULL,               -- the quiz: its day, plus the topic if it has one
      player TEXT NOT NULL, name TEXT NOT NULL,
      quiz_set TEXT NOT NULL,           -- the quiz the questions were written for
      picks TEXT NOT NULL,              -- answers so far: [what was typed, 1 if right], or -1 for
                                        -- none; before TYPED_FROM, option positions
      marks INTEGER NOT NULL,           -- how many are right
      opened INTEGER NOT NULL,          -- when the latest question was shown
      at INTEGER NOT NULL,
      PRIMARY KEY (date, player))`);
    this.ready = true;
  }

  about() {
    return this.ready ? this.sql.exec('SELECT name, key_hash FROM about').toArray()[0] || null : null;
  }
  create(name, keyHash) {
    if (this.about()) return false;
    this.setUp();
    this.sql.exec('INSERT INTO about (name, key_hash, at) VALUES (?, ?, ?)', name, keyHash, Date.now());
    return true;
  }

  // On 28 December 2026 a quiz could go on past 20 questions into a final round,
  // since dropped. `marks` never included it, and its picks are left out here.
  tidy(r) {
    const { total } = aboutQuiz(r.date);
    const picks = JSON.parse(r.picks).slice(0, total);
    return { ...r, picks, opened: picks.length === total ? 0 : r.opened };
  }
  row(date, player) {
    if (!this.ready) return null;
    const r = this.sql.exec('SELECT * FROM quizzes WHERE date = ? AND player = ?', date, player).toArray()[0];
    return r ? this.tidy(r) : null;
  }
  // The question on screen: the latest answered one until the next is opened.
  // `opened` is 0 while the player is reading an answer.
  record(r, questions, pick) {
    const question = questions[r.picks.length];
    const typed = !question.o;
    const right = typed ? typeof pick === 'string' && isRight(question, pick) : pick === question.a;
    if (right) r.marks += 1;
    if (typed) r.picks.push(typeof pick === 'string' && pick ? [pick, Number(right)] : -1);
    else r.picks.push(Number.isInteger(pick) ? pick : -1);
    r.opened = 0;
    this.store(r);
    if (r.picks.length === questions.length) this.tell(r.player, () => this.bank.count(r.date, { finished: 1, marks: r.marks }));
  }
  // Passes a total on to the usage page, without the player waiting on it.
  tell(player, send) {
    if (player !== CHECK_PLAYER) this.ctx.waitUntil(send().catch(err => console.error('[usage]', err)));
  }
  store(r) {
    this.sql.exec('UPDATE quizzes SET picks = ?, marks = ?, opened = ? WHERE date = ? AND player = ?',
      JSON.stringify(r.picks), r.marks, r.opened, r.date, r.player);
  }

  late(r, questions) {
    return r.opened && Date.now() > r.opened + secondsFor(questions[r.picks.length]) * 1000 + GRACE_MS;
  }
  state(r, questions) {
    if (this.late(r, questions)) this.record(r, questions, -1);
    const done = r.picks.length;
    const past = questions.slice(0, done).map((q, i) => ({
      q: q.q, o: q.o, a: q.a, f: q.f, pick: r.picks[i], right: q.o ? r.picks[i] === q.a : Boolean(r.picks[i][1]),
    }));
    const next = r.opened ? questions[done] : null;
    const limit = next && secondsFor(next) * 1000;
    return {
      date: r.date, topic: topicOf(r.date), name: r.name, marks: r.marks, total: questions.length, repeat: r.quiz_set !== r.date, past,
      open: next && { q: next.q, o: next.o, limit, left: Math.max(0, r.opened + limit - Date.now()) },
    };
  }

  // A player's go at a quiz, for carrying into another group.
  played(date, player) { return this.row(date, player); }

  // `elsewhere` is this player's quizzes in other groups. Everyone gets the same
  // questions, so a second go would be played knowing the answers: a finished one
  // is copied in, and an unfinished one has to be finished first.
  async start(solo, player, name, date, elsewhere) {
    if (!solo && !this.about()) return fail('This group doesn’t exist. Check the link with whoever sent it.', 404);
    const known = this.row(date, player);
    const others = elsewhere.sort((a, b) => a.at - b.at);
    const earlier = others.find(e => e.picks.length === aboutQuiz(date).total);
    if (!known && !earlier && others.length) {
      return fail('You’ve already started this quiz. Finish it, then come back to this link and your score will count here too.', 409, { unfinished: others[0].from });
    }
    const set = known ? known.quiz_set : earlier ? earlier.quiz_set : await this.bank.setFor(date);
    const questions = await this.bank.questions(set);
    if (solo && !this.ready) { this.setUp(); await this.ctx.storage.setAlarm(Date.now() + SOLO_KEPT_MS); }
    // Nothing below waits, so two taps on Start can't begin two quizzes.
    if (!this.row(date, player)) {
      if (!name) return fail('Please enter your name.');
      const today = this.sql.exec('SELECT name FROM quizzes WHERE date = ?', date).toArray();
      if (today.some(t => t.name.toLowerCase() === name.toLowerCase())) {
        return fail(`Somebody called ${name} has already played this quiz in this group. If that wasn’t you, add your surname or an initial.`, 409);
      }
      if (today.length >= PLAYERS_PER_DAY) return fail('This quiz is full for today.', 429);
      const now = Date.now();
      this.sql.exec('INSERT INTO quizzes (date, player, name, quiz_set, picks, marks, opened, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        date, player, name, set, JSON.stringify(earlier?.picks || []), earlier?.marks || 0, earlier ? 0 : now, earlier?.at || now);
      // A score carried in from another group is the same go, already counted there.
      const add = { groups_active: !solo && !today.length ? 1 : 0, players: earlier ? 0 : 1, solo: solo && !earlier ? 1 : 0 };
      this.tell(player, () => (earlier ? this.bank.count(date, add) : this.bank.countPlayer(date, player, add)));
    }
    return this.state(this.row(date, player), questions);
  }

  // Both are safe to repeat: a retry after a lost reply gets the same state back.
  async step(date, player, i, pick) {
    const found = this.row(date, player);
    if (!found) return fail('This quiz is no longer saved. Refresh the page to start again.', 404);
    const questions = await this.bank.questions(found.quiz_set);
    const r = this.row(date, player);
    if (!r) return fail('This quiz is no longer saved. Refresh the page to start again.', 404);
    if (r.picks.length === i && i < questions.length) {
      if (pick === undefined && !r.opened) { r.opened = Date.now(); this.store(r); }
      else if (pick !== undefined && r.opened) this.record(r, questions, this.late(r, questions) ? -1 : pick);
    }
    return this.state(r, questions);
  }

  // For members. Player ids stay out of it: an id is what lets a phone act as that player.
  scores(date, player) {
    if (!this.about()) return fail('This group no longer exists.', 404);
    const { total } = aboutQuiz(date);
    if (this.row(date, player)?.picks.length !== total) return fail('Finish the quiz to see everyone’s scores.', 403);
    return {
      name: this.about().name, total,
      scores: this.sql.exec('SELECT date, player, name, picks, marks FROM quizzes WHERE date = ? ORDER BY marks DESC, at', date).toArray()
        .map(r => this.tidy(r)).map(q => ({ name: q.name, marks: q.marks, answered: q.picks.length, you: q.player === player })),
    };
  }

  async allowed(key) {
    const about = this.about();
    return Boolean(about) && await sha256(key) === about.key_hash;
  }
  async results(key) {
    if (!await this.allowed(key)) return null;
    const quizzes = this.sql.exec('SELECT date, player, name, picks, marks, at FROM quizzes ORDER BY date DESC, marks DESC, at').toArray()
      .map(r => this.tidy(r));
    return { name: this.about().name, today: irishDate(), general: GENERAL, topics: TOPICS, quizzes };
  }
  // Only a quiz somebody has played, so the key can't be used to read ahead.
  async questionsOn(key, date) {
    if (!await this.allowed(key)) return null;
    const r = this.sql.exec('SELECT quiz_set FROM quizzes WHERE date = ? LIMIT 1', date).toArray()[0];
    return { questions: r ? await this.bank.questions(r.quiz_set) : [] };
  }
  async remove(key, date, player) {
    if (!await this.allowed(key)) return null;
    this.sql.exec('DELETE FROM quizzes WHERE date = ? AND player = ?', date, player);
    return { ok: true };
  }
  async destroy(key) {
    if (!await this.allowed(key)) return null;
    await this.ctx.storage.deleteAll();
    this.ready = false;
    return { ok: true };
  }
  async alarm() {
    await this.ctx.storage.deleteAll();
    this.ready = false;
  }
}

const PLAYER = /^[a-z0-9-]{16,64}$/;
const CODE = /^[a-z0-9]{8}$/;

async function api(request, env, url) {
  const bank = env.BANK.get(env.BANK.idFromName('bank'));
  const group = name => env.GROUPS.get(env.GROUPS.idFromName(name));
  const route = `${request.method} ${url.pathname.slice(5)}`;

  if (route === 'GET health') {
    const today = irishDate();
    const ids = [today, ...(await bank.topics()).map(t => quizId(today, t.id))];
    const sets = await Promise.all(ids.map(id => bank.setFor(id)));
    const right = await Promise.all(sets.map(async set => (await bank.questions(set)).length === aboutQuiz(set).total));
    return json({ ok: right.every(Boolean), today, sets, version: env.VERSION });
  }
  if (route === 'GET topics') return json({ general: GENERAL, topics: await bank.topics(), typed: irishDate() >= TYPED_FROM });
  if (route === 'GET bank-key') return json(await bank.publicKey());

  if (request.method === 'POST') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return json({ error: 'Not allowed' }, 403);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') return json({ error: 'Invalid request' }, 400);

    if (route === 'POST groups') {
      const name = cleanText(body.name, 50);
      if (!name) return json({ error: 'Please give the group a name.' }, 400);
      if (!await bank.mayCreate(request.headers.get('CF-Connecting-IP') || '')) {
        return json({ error: 'Too many new groups today. Please try again tomorrow.' }, 429);
      }
      const key = crypto.randomUUID().replaceAll('-', '');
      const code = groupCode();
      if (!await group(`group:${code}`).create(name, await sha256(key))) throw new Error('Group code already taken');
      if (name !== CHECK_GROUP) await bank.count(irishDate(), { groups_made: 1 });
      return json({ code, key, name });
    }

    const solo = !body.g;
    const player = String(body.player || '');
    if (!PLAYER.test(player) || (!solo && !CODE.test(body.g))) return json({ error: 'Invalid request' }, 400);
    const stub = group(solo ? `solo:${player}` : `group:${body.g}`);
    let out;
    if (route === 'POST start') {
      const topic = body.topic || '';
      if (topic && !Object.hasOwn(TOPICS, topic)) return json({ error: 'That topic isn’t on today.' }, 400);
      const id = quizId(irishDate(), topic);
      // A page left open since before answers were typed can't show these questions.
      if (!body.typing && irishDate() >= TYPED_FROM) return json({ error: 'The quiz has changed since you opened this page. Refresh it to play.' }, 409);
      const from = [...new Set(Array.isArray(body.from) ? body.from : [])]
        .filter(f => f !== (body.g || '') && (f === '' || CODE.test(f))).slice(0, MAX_FROM);
      const elsewhere = (await Promise.all(from.map(async f => {
        const quiz = await group(f ? `group:${f}` : `solo:${player}`).played(id, player);
        return quiz && { ...quiz, from: f };
      }))).filter(Boolean);
      out = await stub.start(solo, player, cleanText(body.name, 40), id, elsewhere);
    }
    else if (route === 'POST scores') {
      if (solo || !QUIZ.test(body.date)) return json({ error: 'Invalid request' }, 400);
      out = await stub.scores(body.date, player);
    } else if (route === 'POST answer' || route === 'POST next') {
      const { date, i } = body;
      const pick = typeof body.pick === 'string' ? body.pick.replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 80) : body.pick;
      const answering = route === 'POST answer';
      if (!QUIZ.test(date) || !Number.isInteger(i) || i < 0 || i >= aboutQuiz(date).total
        || (answering && typeof pick !== 'string' && ![-1, 0, 1, 2, 3].includes(pick))) return json({ error: 'Invalid request' }, 400);
      out = await stub.step(date, player, i, answering ? pick : undefined);
    } else return json({ error: 'Not found' }, 404);
    if (!out.error) return json(out);
    const { status, ...problem } = out;
    return json(problem, status);
  }

  const key = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
  if (route === 'GET usage') {
    const usage = await bank.usage(key);
    return usage ? json(usage) : json({ error: 'This page needs the full usage link, including everything after the #.' }, 401);
  }

  const code = url.searchParams.get('g') || '';
  if (!CODE.test(code)) return json({ error: 'Not found' }, 404);
  const stub = group(`group:${code}`);
  if (route === 'GET group') {
    const about = await stub.about();
    return about ? json({ name: about.name }) : json({ error: 'This group doesn’t exist. Check the link with whoever sent it.' }, 404);
  }

  const date = url.searchParams.get('date') || '';
  let out;
  if (route === 'GET results') out = await stub.results(key);
  else if (route === 'GET questions') out = await stub.questionsOn(key, date);
  else if (route === 'DELETE results') out = await stub.remove(key, date, url.searchParams.get('player') || '');
  else if (route === 'DELETE groups') out = await stub.destroy(key);
  else return json({ error: 'Not found' }, 404);
  return out ? json(out) : json({ error: 'This page needs the full organiser link, including everything after the #.' }, 401);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // The Stephen's Day quiz, which used to be at this address.
    if (url.pathname === '/api/entries') return env.STEPHENS_DAY.fetch(request);
    if (url.pathname === '/results') return Response.redirect('https://stephens-day-quiz.drflynn88.workers.dev/results', 302);
    if (url.pathname.startsWith('/g/')) return env.ASSETS.fetch(new Request(new URL('/', url), request));
    if (!url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
    try {
      return await api(request, env, url);
    } catch (err) {
      console.error('[quiz]', err);
      return json({ error: 'Something went wrong. Please try again.' }, 502);
    }
  },
};
