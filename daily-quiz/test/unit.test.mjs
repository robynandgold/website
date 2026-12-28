// Run with: node --test daily-quiz/test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { isRight, QUIZ, TOPICS, irishDate, pickSet, cleanText, groupCode } from '../lib.js';
import { problems, shuffle, encrypt } from '../tools/bank.mjs';

const question = n => ({ q: `Question ${n}?`, o: ['Right', 'Wrong one', 'Wrong two', 'Wrong three'], f: 'A fact.' });
const day = (from = 0) => Array.from({ length: 20 }, (_, i) => question(from + i));

test('the day turns over at midnight in Ireland, summer and winter', () => {
  assert.equal(irishDate(Date.parse('2027-01-01T23:59:00Z')), '2027-01-01');
  assert.equal(irishDate(Date.parse('2027-01-02T00:00:00Z')), '2027-01-02');
  assert.equal(irishDate(Date.parse('2027-07-01T22:59:00Z')), '2027-07-01');
  assert.equal(irishDate(Date.parse('2027-07-01T23:00:00Z')), '2027-07-02');
});

test('each day plays its own set, and earlier sets come round if questions run out', () => {
  const dates = ['2027-01-01', '2027-01-02', '2027-01-03'];
  assert.equal(pickSet(dates, '2027-01-02'), '2027-01-02');
  const after = ['2027-01-04', '2027-01-05', '2027-01-06'].map(d => pickSet(dates, d));
  assert.deepEqual([...after].sort(), dates);
  assert.throws(() => pickSet(dates, '2026-12-31'), /No questions/, 'a future set is never played early');
});

test('each topic keeps to its own sets', () => {
  const sets = ['2027-01-01', '2027-01-01-sport', '2027-01-02', '2027-01-02-art'];
  assert.equal(pickSet(sets, '2027-01-01-sport'), '2027-01-01-sport');
  assert.equal(pickSet(sets, '2027-01-05-sport'), '2027-01-01-sport');
  assert.ok(['2027-01-01', '2027-01-02'].includes(pickSet(sets, '2027-01-05')), 'general knowledge never repeats a topic');
  assert.throws(() => pickSet(sets, '2027-01-01-art'), /No questions/);
  assert.ok(QUIZ.test('2027-01-01') && Object.keys(TOPICS).every(t => QUIZ.test(`2027-01-01-${t}`)));
  assert.ok(!QUIZ.test('2027-01-01-cheese') && !QUIZ.test('2027-01-01-'));
});

test('names are tidied and long ones refused', () => {
  assert.equal(cleanText('  Mary \n  Kate ', 40), 'Mary Kate');
  assert.equal(cleanText('x'.repeat(41), 40), '');
  assert.equal(cleanText(undefined, 40), '');
  assert.match(groupCode(), /^[a-z0-9]{8}$/);
});

test('the question check catches mistakes', () => {
  assert.deepEqual(problems({ '2026-12-27': day(), '2026-12-28': day(20) }), []);
  const typed = n => ({ q: `Question ${n}?`, a: 'Right', f: 'A fact.' });
  const quiz = change => ({ '2027-01-01-sport': [{ ...typed(0), ...change }, ...Array.from({ length: 9 }, (_, i) => typed(i + 1))] });
  assert.deepEqual(problems(quiz({ ok: ['Correct'], no: ['Wrong'] })), []);
  assert.match(problems(quiz({ a: '' }))[0], /needs q, a/);
  assert.match(problems(quiz({ q: 'Is it right?' }))[0], /gives away/);
  assert.match(problems(quiz({ q: 'Which of these is it?' }))[0], /needs options/);
  assert.match(problems({ '2026-12-28': day().slice(1) })[0], /needs 20/);
  assert.deepEqual(problems({ '2026-12-28-sport': day().slice(10) }), []);
  assert.match(problems({ '2027-01-01-sport': day() })[0], /needs 10/);
  assert.match(problems({ '2026-12-27': day(), '2026-12-28': day() })[0], /same question/);
  const twin = day(); twin[0].o[3] = 'right';
  assert.match(problems({ '2026-12-28': twin })[0], /two options/);
});

test('typed answers are marked fairly', () => {
  const right = (question, ...answers) => answers.forEach(a => assert.ok(isRight(question, a), `${a} should count for ${question.a}`));
  const wrong = (question, ...answers) => answers.forEach(a => assert.ok(!isRight(question, a), `${a} should not count for ${question.a}`));
  right({ a: 'Sinéad O’Connor' }, 'sinead oconnor', 'SINEAD O\'CONNOR ', 'Sinead O Conor');
  right({ a: 'The Amazon' }, 'amazon', 'the amazon', 'Amazn');
  right({ a: 'Kerry' }, 'Co. Kerry', 'county kerry', 'Kery');
  right({ a: 'Seven' }, '7', 'seven'); wrong({ a: 'Seven' }, '8', 'eleven', 'severn');
  right({ a: '1,440' }, '1440', '1,440', '1 440'); wrong({ a: '1,440' }, '1441', '144');
  right({ a: '9.58 seconds', ok: ['9.58'] }, '9.58', '9.58 seconds'); wrong({ a: '9.58 seconds', ok: ['9.58'] }, '958');
  right({ a: 'St Patrick' }, 'Saint Patrick', 'st. patrick');
  wrong({ a: 'Iraq' }, 'Iran'); wrong({ a: 'Austria' }, 'Australia'); wrong({ a: 'Cork' }, 'York', '', '???');
  wrong({ a: 'Pierce', no: ['Piercy'] }, 'Piercy');
});

test('shuffling keeps the right answer marked, wherever it lands', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const s = shuffle(question(1));
    assert.equal(s.o[s.a], 'Right');
    seen.add(s.a);
  }
  assert.equal(seen.size, 4);
});

test('an encrypted day opens only with the private key', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
  const box = await encrypt(day(), await crypto.subtle.exportKey('jwk', pair.publicKey));
  assert.ok(!JSON.stringify(box).includes('Question'));
  const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, pair.privateKey, Buffer.from(box.key, 'base64'));
  const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(box.iv, 'base64') }, aes, Buffer.from(box.data, 'base64'));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(text)), day());
});

test('the published questions are encrypted, and the index lists exactly them', { skip: !existsSync(new URL('../public/bank/index.json', import.meta.url)) }, () => {
  const bank = new URL('../public/bank/', import.meta.url);
  const files = readdirSync(bank).filter(f => f !== 'index.json').map(f => f.replace('.json', '')).sort();
  assert.deepEqual(JSON.parse(readFileSync(new URL('index.json', bank), 'utf8')), files);
  for (const f of files) assert.deepEqual(Object.keys(JSON.parse(readFileSync(new URL(`${f}.json`, bank), 'utf8'))), ['key', 'iv', 'data'], f);
});
