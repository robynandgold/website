// The parts of the Worker that need nothing from Cloudflare, so tests can load them.

// The main quiz is general knowledge. Each topic has a daily quiz of its own beside it.
export const GENERAL = { name: 'General Knowledge', total: 20 };
export const TOPICS = {
  sport: { name: 'Sport', total: 10 },
  art: { name: 'Art and Books', total: 10 },
  nature: { name: 'Nature', total: 10 },
};

// A quiz is named after its day, with the topic on the end if it has one:
// 2027-01-01 or 2027-01-01-sport. Question files and saved quizzes both use this.
export const QUIZ = new RegExp(`^\\d{4}-\\d\\d-\\d\\d(-(${Object.keys(TOPICS).join('|')}))?$`);
export const quizId = (date, topic) => (topic ? `${date}-${topic}` : date);
export const topicOf = id => id.slice(11);
export const aboutQuiz = id => TOPICS[topicOf(id)] || GENERAL;

export const irishDate = (now = Date.now()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

// A day's own set if it has one. If the questions ever run out, earlier sets come
// round again in order, rather than the quiz going dark.
export function pickSet(sets, id) {
  if (sets.includes(id)) return id;
  const date = id.slice(0, 10);
  const past = sets.filter(s => topicOf(s) === topicOf(id) && s < id).sort();
  if (!past.length) throw new Error(`No questions for ${id}`);
  return past[Math.round(Date.parse(date) / 86400e3) % past.length];
}

export const cleanText = (text, max) => {
  const clean = String(text ?? '').replace(/[\p{C}\s]+/gu, ' ').trim();
  return clean.length <= max ? clean : '';
};

// No 0/o, 1/l/i or vowels, so a code is easy to read out and spells nothing.
const LETTERS = 'bcdfghjkmnpqrstvwxyz23456789';
export const groupCode = () => {
  let code = '';
  while (code.length < 8) {
    const [n] = crypto.getRandomValues(new Uint8Array(1));
    if (n < LETTERS.length * 9) code += LETTERS[n % LETTERS.length];
  }
  return code;
};

export async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Answers have been typed since this day. Before it, players picked one of four,
// and those questions have their options in `o` and the right one's position in `a`.
export const TYPED_FROM = '2026-12-29';
export const secondsFor = question => (question.o ? 25 : 40);

const NUMBERS = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');

// What two answers have to share to count as the same: accents, capitals,
// punctuation, "the", "County" and numbers in words don't matter.
export const plain = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/(\d)[,\s](?=\d{3}\b)/g, '$1').replace(/&/g, ' and ').replace(/[’'‘`]/g, '')
  .replace(/(\d)\.(?=\d)/g, '$1point').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ')
  .map(word => (NUMBERS.includes(word) ? String(NUMBERS.indexOf(word)) : TENS.includes(word) ? `${TENS.indexOf(word) + 2}0` : word === 'saint' ? 'st' : word))
  .join(' ').replace(/\b([2-9])0 ([1-9])\b/g, '$1$2').split(' ')        // fifty two
  .filter((word, i, all) => all.length === 1 || !['the', 'a', 'an', 'of', 'and', 'in', 'on', 'its', 'it', 'is'].includes(word))
  .join(' ').replace(/^(county|co) (?=.)/, '');

// How many letters have to change, counting two swapped neighbours as one.
function slips(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] !== b[j - 1]));
      if (a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], (d[i - 2]?.[j - 2] ?? Infinity) + 1);
    }
  }
  return d[a.length][b.length];
}

// Is a typed answer right? `a` is the answer, `ok` other ways to put it, and `no`
// near misses that a spelling allowance would otherwise let through. Short words and
// anything with a number in it have to be exact.
export function isRight(question, text) {
  const said = plain(text).replaceAll(' ', '');
  const same = answer => plain(answer).replaceAll(' ', '');
  if (!said || (question.no || []).some(answer => same(answer) === said)) return false;
  return [question.a, ...(question.ok || [])].some(answer => {
    const want = same(answer);
    if (want === said) return true;
    if (/\d/.test(want + said)) return false;
    return slips(said, want) <= (want.length < 5 ? 0 : want.length < 8 ? 1 : want.length < 13 ? 2 : 3);
  });
}
