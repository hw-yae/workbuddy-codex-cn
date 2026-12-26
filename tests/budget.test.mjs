import test from 'node:test';
import assert from 'node:assert/strict';
import {budgetChat} from '../src/panel/budget.mjs';

const msg = (role, content) => ({role, content});
const user = text => msg('user', text);
const call = (...ids) => ({
  role: 'assistant', content: null,
  tool_calls: ids.map(id => ({id, type: 'function', function: {name: 'check', arguments: '{}'}}))
});
const result = id => ({...msg('tool', 'ok'), tool_call_id: id});
const chat = messages => ({
  model: 'wb/example', stream: true, messages,
  tools: [{type: 'function', function: {name: 'check', description: '检查', parameters: {type: 'object'}}}]
});
const cost = x => budgetChat(x, 1e9).estimate;
const over = fn => assert.throws(fn, {code: 'WB_CONTEXT_LIMIT'});
const system = msg('system', '全程遵守'), dev = msg('developer', '常驻说明');
const first = [user('旧问题'.repeat(100)), call('a'), result('a'), msg('assistant', '旧回答')];
const second = [user('second'), msg('assistant', 'answer')];
const current = [user('当前问题'), call('b', 'c'), result('c'), result('b'), call('d'), result('d')];
const full = chat([system, ...first, dev, ...second, ...current]);
const middle = chat([system, dev, ...second, ...current]);
const latest = chat([system, dev, ...current]);

test('preserve instructions, tools, parallel calls and exact whole-turn boundaries', () => {
  const original = structuredClone(full);
  for (const [target, omitted] of [[full, 0], [middle, 1], [latest, 2]]) {
    assert.deepEqual(budgetChat(full, cost(target)), {chat: target, omitted, estimate: cost(target)});
  }
  assert.equal(budgetChat(full, cost(full) - 1).omitted, 1);
  over(() => budgetChat(full, cost(latest) - 1));
  assert.deepEqual(full, original);
});

test('a single current turn and pinned-only payloads cannot be truncated', () => {
  for (const x of [latest, chat([system, dev]), chat([user('中'.repeat(300))]), chat([])]) {
    over(() => budgetChat(x, cost(x) - 1));
    assert.equal(budgetChat(x, cost(x)).omitted, 0);
  }
  for (const n of [0, -1, NaN]) over(() => budgetChat(latest, n));
  assert.ok(cost(latest) > cost({...latest, tools: []}));
});

test('Chinese is costlier than the same number of Latin letters, and pictures ignore base64 length', () => {
  assert.ok(cost(chat([user('中'.repeat(500))])) > cost(chat([user('x'.repeat(500))])));
  const image = (len, detail) => chat([user([{type: 'image_url', image_url: {
    detail, url: 'data:image/png;base64,' + 'A'.repeat(len)
  }}])]);
  assert.equal(cost(image(20)), cost(image(2_000_000)));
  assert.ok(cost(image(20)) > cost(image(20, 'low')));
  assert.ok(cost(image(20, 'low')) > cost(chat([user('')])));
});

test('linked tool results cannot be stranded by interleaved user messages', () => {
  const x = chat([user('旧'.repeat(300)), call('e'), user('插话'), result('e')]);
  over(() => budgetChat(x, cost(x) - 1));
  const merged = chat([...x.messages, ...current]);
  const r = budgetChat(merged, cost(merged) - 1);
  assert.equal(r.omitted, 2);
  assert.deepEqual(r.chat.messages, current);
});
