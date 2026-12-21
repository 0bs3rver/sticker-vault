import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../../src/store.js';

test('setState 浅合并状态', () => {
  const store = createStore({ a: 1 });
  store.setState({ b: 2 });
  assert.deepEqual(store.getState(), { a: 1, b: 2 });
});

test('setState 支持函数式更新', () => {
  const store = createStore({ n: 1 });
  store.setState((s) => ({ n: s.n + 1 }));
  assert.equal(store.getState().n, 2);
});

test('subscribe 收到新状态，unsubscribe 后不再收到', () => {
  const store = createStore({ n: 0 });
  const seen = [];
  const unsub = store.subscribe((s) => seen.push(s.n));
  store.setState({ n: 1 });
  store.setState({ n: 2 });
  unsub();
  store.setState({ n: 3 });
  assert.deepEqual(seen, [1, 2]);
});

test('setState 不共享引用（返回副本）', () => {
  const store = createStore({ a: 1 });
  const before = store.getState();
  store.setState({ a: 2 });
  assert.notEqual(store.getState(), before);
});
