# After Dinner Quiz

https://afterdinnerquiz.com: 20 new general knowledge questions a day, changing
at midnight Irish time, a shorter daily quiz on each of a few topics, and private results for whoever sets up a group. It is a Worker of its own
(`after-dinner-quiz`) with its own storage, and shares nothing with the shop.

- **Players** open `/g/<code>`, type a name and get one go a day.
  Once they finish, they see the group's names and scores for the day. `/` is the same
  quiz without a group; nobody else sees that score. That one go counts in every
  group they open on the same phone (the page remembers where it played today).
- **Organisers** make a group at `/admin` and get a private link,
  `/admin#<code>.<key>`. Only a hash of the key is stored, so a lost link can't be
  recovered.
- **The owner** sees totals at `/usage#<key>`: players, finishes and groups per day,
  with no names. Its key is only in the project's files; the hash is in `worker.js`.

## Adding questions

This repo is public, so questions are committed encrypted and only the Worker can
read them. Write each quiz as a plain `YYYY-MM-DD.json`, or `YYYY-MM-DD-<topic>.json`
for a topic, **outside the repo** (the
format is at the top of `tools/bank.mjs`), then:

```bash
node tools/bank.mjs <folder>
```

Players type their answers. Capitals, accents, punctuation and small misspellings are
forgiven (`isRight()` in `lib.js`); list any other fair way to put the answer in `ok`,
and anything close but wrong in `no`. Sets before 29 December 2026 were multiple choice.

It checks every day in the folder, skips those already published, and rewrites
`public/bank/`. If a quiz has no questions for a day, an earlier set is played again.

To add a topic, put it in `TOPICS` in `lib.js` and publish its first set. It appears
on the day of that set.

`tools/public-key.json` is the Worker's public key. The private key was made
inside the Worker's storage and has never left it. If that storage is ever wiped,
fetch the new key from `/api/bank-key` and encrypt every day again.

## Deploying

A push that touches this folder deploys it (`.github/workflows/deploy-daily-quiz.yml`).
Tests: `node --test daily-quiz/test/unit.test.mjs`.
