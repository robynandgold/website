// Checks and encrypts the daily questions.
//
//   node tools/bank.mjs <folder> [--public-key file] [--replace YYYY-MM-DD[-topic],...]
//
// <folder> holds one plain file per quiz: YYYY-MM-DD.json for general knowledge (20
// questions) and YYYY-MM-DD-<topic>.json for each topic in lib.js (10). Each is an
// array of { q, a: answer, ok: [other ways to put it], no: [near misses], f: fact shown
// afterwards }; ok and no can be left out. isRight() in lib.js marks what is typed.
// Sets before TYPED_FROM have o: [right answer, wrong, wrong, wrong] in place of a.
// Keep that folder out of this repo: the repo is public.
//
// Each quiz becomes public/bank/<same name>.json, which only the Worker can open. The
// options, if any, are put in a random order here. A quiz that is already encrypted is left
// alone, because saved answers were marked against it; --replace redoes those named, and
// is only safe before anyone has played them.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { TYPED_FROM, plain, QUIZ, aboutQuiz, topicOf } from '../lib.js';

const quizIn = file => (file.endsWith('.json') && QUIZ.test(file.slice(0, -5)) ? file.slice(0, -5) : undefined);
const normal = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Every problem in the folder, as a list of sentences.
export function problems(days) {
  const found = [];
  const seen = new Map();
  for (const [date, set] of Object.entries(days)) {
    const { total } = aboutQuiz(date);
    if (!Array.isArray(set) || set.length !== total) { found.push(`${date}: needs ${total} questions, has ${set?.length}`); continue; }
    set.forEach((item, i) => {
      const where = `${date} question ${i + 1}`;
      const same = seen.get(normal(item.q || ''));
      if (same) found.push(`${where}: same question as ${same}`);
      seen.set(normal(item.q || ''), where);
      if (/[–—]/.test(JSON.stringify(item))) found.push(`${where}: has a long dash`);
      if (date >= TYPED_FROM) {
        const strings = list => list === undefined || (Array.isArray(list) && list.every(s => typeof s === 'string' && plain(s)));
        if (!item.q || !item.f || item.o || typeof item.a !== 'string' || !plain(item.a) || !strings(item.ok) || !strings(item.no)) {
          found.push(`${where}: needs q, a and f, with any ok and no as lists`);
        } else {
          if (` ${plain(item.q)} `.includes(` ${plain(item.a)} `)) found.push(`${where}: gives away its answer`);
          if (/which of the(se|m)\b/i.test(item.q)) found.push(`${where}: needs options to make sense`);
        }
        return;
      }
      if (!item.q || !item.f || !Array.isArray(item.o) || item.o.length !== 4 || item.o.some(o => typeof o !== 'string' || !o.trim())) {
        found.push(`${where}: needs q, f and four options`);
        return;
      }
      if (new Set(item.o.map(normal)).size !== 4) found.push(`${where}: two options are the same`);
    });
  }
  return found;
}

export function shuffle(item) {
  if (!item.o) return item;
  const o = [...item.o];
  for (let i = o.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [o[i], o[j]] = [o[j], o[i]];
  }
  return { q: item.q, o, a: o.indexOf(item.o[0]), f: item.f };
}

const b64 = buffer => Buffer.from(buffer).toString('base64');

export async function encrypt(questions, jwk) {
  const pub = await crypto.subtle.importKey('jwk', jwk, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const aes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, new TextEncoder().encode(JSON.stringify(questions)));
  const key = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, pub, await crypto.subtle.exportKey('raw', aes));
  return { key: b64(key), iv: b64(iv), data: b64(data) };
}

export async function build(folder, out, jwk, replace = []) {
  const days = {};
  for (const file of readdirSync(folder).sort()) {
    const date = quizIn(file);
    if (date) days[date] = JSON.parse(readFileSync(path.join(folder, file), 'utf8'));
  }
  const wrong = problems(days);
  if (wrong.length) throw new Error(`Nothing written.\n${wrong.join('\n')}`);
  mkdirSync(out, { recursive: true });
  const added = [];
  for (const [date, set] of Object.entries(days)) {
    const file = path.join(out, `${date}.json`);
    if (existsSync(file) && !replace.includes(date)) continue;
    writeFileSync(file, `${JSON.stringify(await encrypt(set.map(shuffle), jwk))}\n`);
    added.push(date);
  }
  const all = readdirSync(out).map(quizIn).filter(Boolean).sort();
  writeFileSync(path.join(out, 'index.json'), `${JSON.stringify(all)}\n`);
  return { added, all };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const [folder, ...rest] = process.argv.slice(2);
  const option = name => rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined;
  if (!folder) { console.error('Usage: node tools/bank.mjs <folder> [--public-key file] [--out folder] [--replace date]'); process.exit(1); }
  const jwk = JSON.parse(readFileSync(option('--public-key') || path.join(root, 'tools/public-key.json'), 'utf8'));
  try {
    const { added, all } = await build(folder, option('--out') || path.join(root, 'public/bank'), jwk, option('--replace')?.split(','));
    console.log(`Added ${added.length ? added.join(', ') : 'nothing new'}. Last quizzes: ${[...new Map(all.map(id => [topicOf(id), id])).values()].join(', ')}.`);
  } catch (err) { console.error(err.message); process.exit(1); }
}
