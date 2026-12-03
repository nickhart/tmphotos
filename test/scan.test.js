import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportUnreadable } from '../src/scan.js';

test('reportUnreadable lists each unreadable path once, most snapshots first', () => {
  const lines = /** @type {string[]} */ ([]);
  const docs = 'Macintosh HD - Data/Users/nick/Documents';
  reportUnreadable(
    [
      { snapshot: 'a', unreadable: new Map([[docs, 'EACCES']]) },
      {
        snapshot: 'b',
        unreadable: new Map([
          [docs, 'EACCES'],
          ['Macintosh HD - Data/Users/nick/Desktop', 'EACCES'],
          ['Macintosh HD - Data/broken', 'EIO'],
        ]),
      },
    ],
    (m) => lines.push(m),
  );
  assert.match(lines[0], /^Warning: 3 path\(s\) could not be read \(2 EACCES, 1 EIO\)/);
  assert.equal(lines[1], `  EACCES  ${docs}  (2 snapshots)`);
  assert.equal(lines.length, 4);
});

test('reportUnreadable is silent when everything was read', () => {
  const lines = /** @type {string[]} */ ([]);
  reportUnreadable([{ snapshot: 'a', unreadable: new Map() }], (m) => lines.push(m));
  assert.deepEqual(lines, []);
});

test('reportUnreadable caps the list', () => {
  const lines = /** @type {string[]} */ ([]);
  const many = new Map(Array.from({ length: 15 }, (_, i) => [`dir${i}`, 'EACCES']));
  reportUnreadable([{ snapshot: 'a', unreadable: many }], (m) => lines.push(m));
  assert.equal(lines.length, 12);
  assert.equal(lines.at(-1), '  ... and 5 more');
});
