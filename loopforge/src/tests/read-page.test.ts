import assert from "node:assert/strict";
import { test } from "node:test";
import { pageBytes, readPage } from "../read-page.js";

const common = { snapshotRef: "test", view: "history" };

test("fills the exact MCP envelope through cursor width changes and escaped rows", () => {
  const rows = Array.from({ length: 107 }, (_, i) => ({ i, text: '文💡\t\n"\\'.repeat(1 + i % 3) }));
  const gaps = [{ reason: "partial" }];
  let cursor: string | undefined;
  let index = 0;
  const limit = 950;
  do {
    const page = readPage(common, { cursor }, rows, gaps, limit);
    const items = page.items as unknown[];
    assert.ok(items.length);
    assert.ok(pageBytes(page) <= limit);
    assert.deepEqual(items, rows.slice(index, index + items.length));
    index += items.length;
    cursor = page.nextCursor as string | undefined;
    if (cursor) {
      const nextCursor = index + 1 === rows.length ? undefined : cursor.replace(/^\d+/, String(index + 1));
      assert.ok(pageBytes({ ...page, nextCursor, items: [...items, rows[index]] }) > limit);
    }
  } while (cursor);
  assert.equal(index, rows.length);
});

test("a complete result can fit even when its prefix with a cursor would overflow", () => {
  const rows = [1, 2, 3, 4, 5];
  const complete = { ...common, items: rows, gaps: [], coverage: "complete" };
  assert.deepEqual(readPage(common, {}, rows, [], pageBytes(complete)), complete);
  assert.deepEqual(readPage(common, { pageSize: 2 }, rows).items, [1, 2]);
});

test("splits a large escaped row between code points and finishes as soon as the tail fits", () => {
  const row = { text: '中文🛠\n"\\'.repeat(310) };
  const json = JSON.stringify(row);
  let cursor: string | undefined, restored = "";
  const limit = 519;
  do {
    const page = readPage(common, { cursor }, [row], [], limit);
    const [{ fragment }] = page.items as [{ fragment: { json: string; offset: number; final: boolean } }];
    assert.equal(fragment.offset, restored.length);
    assert.doesNotMatch(fragment.json, /[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/);
    const tail = { index: 0, offset: restored.length, json: json.slice(restored.length), final: true };
    const fits = pageBytes({ ...common, items: [{ fragment: tail }], gaps: [], coverage: "complete" }) <= limit;
    assert.equal(fragment.final, fits);
    assert.ok(pageBytes(page) <= limit);
    restored += fragment.json;
    cursor = page.nextCursor as string | undefined;
  } while (cursor);
  assert.equal(restored, json);
});
