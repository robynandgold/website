// The parts of the Worker that need nothing from Cloudflare, so tests can load them.
export const TOTAL = 20;

// The final round: a player who has finished the 20 can back one subject for a
// few harder questions. Right scores RIGHT, wrong costs WRONG, a pass is nothing.
export const SPECIAL = 3;
export const RIGHT = 2;
export const WRONG = -1;
export const SUBJECTS = {
  sport: 'Sport',
  art: 'Art and books',
  nature: 'Nature',
  history: 'History',
  screen: 'Film and music',
  science: 'Science and space',
};
export const bonusFor = (pick, answer) => (pick === answer ? RIGHT : pick === -1 ? 0 : WRONG);

export const irishDate = (now = Date.now()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

// A day's own set if it has one. If the questions ever run out, earlier sets come
// round again in order, rather than the quiz going dark.
export function pickSet(dates, date) {
  if (dates.includes(date)) return date;
  const past = dates.filter(d => d < date).sort();
  if (!past.length) throw new Error(`No questions for ${date}`);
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
