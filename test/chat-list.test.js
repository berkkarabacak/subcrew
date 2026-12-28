// The list of all chats on the start page (public/js/chatList.js): its search, its days and its Shift+click range.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findChats, groupChats, idsBetween } from '../public/js/chatList.js';

const ids = (chats) => chats.map((c) => c.id);

test('the search looks at the title and the project name, every word, in any order and without accents', () => {
  const chats = [
    { id: 1, title: 'Fix the login page', project: 'Shop' },
    { id: 2, title: 'İstanbul çalışması', project: 'Travel' },
    { id: 3, title: 'New colours', project: 'Shop login' },
  ];
  assert.deepEqual(ids(findChats(chats, '  ')), [1, 2, 3]);
  assert.deepEqual(ids(findChats(chats, 'LOGIN')), [1, 3]);
  assert.deepEqual(ids(findChats(chats, 'shop fix')), [1]);
  assert.deepEqual(ids(findChats(chats, 'istanbul calismasi')), [2]);
  assert.deepEqual(findChats(chats, 'nothing like it'), []);
});

test('chats are grouped by calendar day, pinned ones first, and keep their order', () => {
  const now = new Date(2026, 11, 29, 0, 30); // half past midnight: an hour ago was yesterday
  const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString();
  const chats = [
    { id: 1, last_active: at(29, 0, 10) },
    { id: 2, last_active: at(29, 0) },
    { id: 3, last_active: at(28, 23, 59) },
    { id: 4, last_active: at(28, 0) },
    { id: 5, last_active: at(27, 23, 59) },
    { id: 6, last_active: at(22, 0), pinned: true },
    { id: 7, last_active: at(22, 0) },
    { id: 8, last_active: at(21, 23, 59) },
    { id: 9, last_active: null },
  ];
  assert.deepEqual(groupChats(chats, now).map(([name, list]) => [name, ids(list)]),
    [['Pinned', [6]], ['Today', [1, 2]], ['Yesterday', [3, 4]], ['Last 7 days', [5, 7]], ['Older', [8, 9]]]);
  assert.deepEqual(groupChats(chats.slice(0, 1), now).map(([name]) => name), ['Today'], 'no heading without chats');
  assert.deepEqual(groupChats([], now), []);
});

test('Shift+click takes everything between two chats, in both directions', () => {
  assert.deepEqual(idsBetween([5, 9, 2, 7], 9, 7), [9, 2, 7]);
  assert.deepEqual(idsBetween([5, 9, 2, 7], 7, 9), [9, 2, 7]);
  assert.deepEqual(idsBetween([5, 9, 2, 7], 2, 2), [2]);
  assert.deepEqual(idsBetween([5, 9, 2, 7], null, 2), [], 'nothing was clicked before');
  assert.deepEqual(idsBetween([5, 9, 2, 7], 4, 2), [], 'the first one is not shown any more');
});
