// Checks and encrypts the daily questions.
//
//   node tools/bank.mjs <folder> [--public-key file] [--replace YYYY-MM-DD]
//
// <folder> holds one plain file per day, YYYY-MM-DD.json: an array of 20
// { q, o: [right answer, wrong, wrong, wrong], f: fact shown afterwards }.
// A day's final round is special-YYYY-MM-DD.json: { subject: [3 questions], … }, with
// the subjects in lib.js.
// Keep that folder out of this repo: the repo is public.
//
// Each day becomes public/bank/<date>.json, which only the Worker can open. The
// options are put in a random order here. A day that is already encrypted is left
// alone, because saved answers are option positions; --replace redoes one, and is
// only safe before anyone has played it.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { TOTAL, SPECIAL, SUBJECTS } from '../lib.js';

const DAY = /^((?:special-)?\d{4}-\d\d-\d\d)\.json$/;
const normal = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Every problem in the folder, as a list of sentences.
export function problems(days) {
  const found = [];
  const seen = new Map();
  const sets = Object.entries(days).flatMap(([date, set]) => (date.startsWith('special-')
    ? Object.keys(SUBJECTS).map(id => [`${date} ${id}`, set[id], SPECIAL])
    : [[date, set, TOTAL]]));
  for (const [date, set, size] of sets) {
    if (!Array.isArray(set) || set.length !== size) { found.push(`${date}: needs ${size} questions, has ${set?.length}`); continue; }
    set.forEach((item, i) => {
      const where = `${date} question ${i + 1}`;
      if (!item.q || !item.f || !Array.isArray(item.o) || item.o.length !== 4 || item.o.some(o => typeof o !== 'string' || !o.trim())) {
        found.push(`${where}: needs q, f and four options`);
        return;
      }
      if (new Set(item.o.map(normal)).size !== 4) found.push(`${where}: two options are the same`);
      if (/[–—]/.test(item.q + item.f + item.o.join(''))) found.push(`${where}: has a long dash`);
      const same = seen.get(normal(item.q));
      if (same) found.push(`${where}: same question as ${same}`);
      seen.set(normal(item.q), where);
    });
  }
  return found;
}

export function shuffle(item) {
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

export async function build(folder, out, jwk, replace) {
  const days = {};
  for (const file of readdirSync(folder).sort()) {
    const date = DAY.exec(file)?.[1];
    if (date) days[date] = JSON.parse(readFileSync(path.join(folder, file), 'utf8'));
  }
  const wrong = problems(days);
  if (wrong.length) throw new Error(`Nothing written.\n${wrong.join('\n')}`);
  mkdirSync(out, { recursive: true });
  const added = [];
  for (const [date, set] of Object.entries(days)) {
    const file = path.join(out, `${date}.json`);
    if (existsSync(file) && date !== replace) continue;
    const shuffled = Array.isArray(set) ? set.map(shuffle)
      : Object.fromEntries(Object.entries(set).map(([id, questions]) => [id, questions.map(shuffle)]));
    writeFileSync(file, `${JSON.stringify(await encrypt(shuffled, jwk))}\n`);
    added.push(date);
  }
  const all = readdirSync(out).map(f => DAY.exec(f)?.[1]).filter(Boolean).sort();
  const special = all.filter(d => d.startsWith('special-')).map(d => d.slice(8));
  const general = all.filter(d => !d.startsWith('special-'));
  writeFileSync(path.join(out, 'index.json'), `${JSON.stringify(general)}\n`);
  writeFileSync(path.join(out, 'special.json'), `${JSON.stringify(special)}\n`);
  return { added, general, special };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const [folder, ...rest] = process.argv.slice(2);
  const option = name => rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined;
  if (!folder) { console.error('Usage: node tools/bank.mjs <folder> [--public-key file] [--out folder] [--replace date]'); process.exit(1); }
  const jwk = JSON.parse(readFileSync(option('--public-key') || path.join(root, 'tools/public-key.json'), 'utf8'));
  try {
    const { added, general, special } = await build(folder, option('--out') || path.join(root, 'public/bank'), jwk, option('--replace'));
    console.log(`Added ${added.length ? added.join(', ') : 'nothing new'}. General questions run to ${general.at(-1)}, final rounds to ${special.at(-1) || 'nowhere yet'}.`);
  } catch (err) { console.error(err.message); process.exit(1); }
}
