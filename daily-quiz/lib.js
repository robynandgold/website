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
