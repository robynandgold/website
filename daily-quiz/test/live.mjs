// A quick run through the live site after a deploy: makes a group, answers one
// question, reads the results, then deletes the group.
//   node daily-quiz/test/live.mjs https://afterdinnerquiz.com
import assert from 'node:assert/strict';

const site = process.argv[2];
const call = async (method, path, { body, key } = {}) => {
  const res = await fetch(`${site}/api/${path}`, {
    method,
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(key && { Authorization: `Bearer ${key}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
};

const { status, data: { code: g, key } } = await call('POST', 'groups', { body: { name: 'Deploy check' } });
assert.equal(status, 200, 'group made');
try {
  const player = 'deploy-check-0000000';
  const started = (await call('POST', 'start', { body: { g, player, name: 'Robot', typing: true } })).data;
  assert.ok(started.open.q && started.open.left > 0);
  assert.equal(started.open.a, undefined, 'the answer is not sent with the question');
  assert.equal(started.repeat, false, 'today has questions of its own');
  const { data } = await call('POST', 'answer', { body: { g, player, date: started.date, i: 0, pick: started.open.o ? 0 : 'robot' } });
  assert.equal(data.past.length, 1);
  assert.ok(data.past[0].a !== undefined && typeof data.past[0].right === 'boolean');
  assert.equal((await call('POST', 'scores', { body: { g, player, date: started.date } })).status, 403, 'scores wait until the quiz is finished');
  const unfinished = await call('POST', 'start', { body: { player, name: 'Robot', typing: true, from: [g] } });
  assert.equal(unfinished.data.unfinished, g, 'a quiz under way must be finished before it counts elsewhere');
  for (const { id, total } of (await call('GET', 'topics')).data.topics) {
    const topic = (await call('POST', 'start', { body: { g, player, name: 'Robot', typing: true, topic: id } })).data;
    assert.equal(topic.date, `${started.date}-${id}`);
    assert.equal(topic.total, total);
    assert.equal(topic.repeat, false, `${id} has questions of its own today`);
  }
  assert.equal((await call('GET', `results?g=${g}`)).status, 401, 'results need the key');
  assert.equal((await call('GET', `results?g=${g}`, { key })).data.quizzes[0].name, 'Robot');
} finally {
  assert.equal((await call('DELETE', `groups?g=${g}`, { key })).status, 200, 'group deleted');
}
assert.equal((await call('GET', `group?g=${g}`)).status, 404);
// An empty entry is refused by the Stephen's Day quiz itself, which shows it is still reachable.
assert.deepEqual((await call('POST', 'entries')).data, { error: 'Invalid entry' });
assert.equal((await call('GET', 'usage')).status, 401, 'usage needs the owner’s key');
console.log('Live site works end to end');
