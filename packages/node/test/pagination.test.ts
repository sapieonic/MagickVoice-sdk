import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MagickVoice, Page, PagePromise, paginate } from '../src/index.js';
import { FAKE_API_KEY, startFakeServer } from '../src/testing/index.js';
import type { FakeServer } from '../src/testing/index.js';

const LIST = '/integrations/v1/_test/items';
let server: FakeServer;
let mv: MagickVoice;

beforeAll(async () => {
  server = await startFakeServer();
  mv = new MagickVoice(FAKE_API_KEY, { baseUrl: server.url, sleep: async () => {} });
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => server.reset());

describe('Page / PagePromise over the fake list route', () => {
  it('for await walks every item across pages, sending the cursor', async () => {
    const ids: string[] = [];
    for await (const item of mv._list<{ id: string }>(LIST, { limit: 3 })) ids.push(item.id);
    expect(ids).toEqual(['item_1', 'item_2', 'item_3', 'item_4', 'item_5', 'item_6', 'item_7']);
    expect(server.requests.map((r) => r.query)).toEqual([{ limit: '3' }, { limit: '3', cursor: '3' }, { limit: '3', cursor: '6' }]);
  });

  it('await gives the first page; pages() walks pages', async () => {
    const page = await mv._list<{ id: string }>(LIST, { limit: 5 });
    expect(page).toBeInstanceOf(Page);
    expect(page.data.map((i) => i.id)).toEqual(['item_1', 'item_2', 'item_3', 'item_4', 'item_5']);
    expect(page.nextCursor).toBe('5');
    expect(page.hasNextPage()).toBe(true);
    expect(page.requestId).toBe('req_fake_000001');
    const sizes: number[] = [];
    for await (const p of page.pages()) sizes.push(p.data.length);
    expect(sizes).toEqual([5, 2]);
  });

  it('getNextPage on the last page throws', async () => {
    const page = await mv._list(LIST, { limit: 100 });
    expect(page.hasNextPage()).toBe(false);
    expect(page.nextCursor).toBeNull();
    await expect(page.getNextPage()).rejects.toThrow(RangeError);
  });

  it('an error on a later page surfaces from the iterator', async () => {
    server.enqueue({ status: 200, body: { data: [{ id: 'a' }], next_cursor: 'c1' } });
    server.enqueueError('invalid_request', { message: 'Unknown cursor.' });
    const seen: unknown[] = [];
    await expect(async () => {
      for await (const item of mv._list(LIST)) seen.push(item);
    }).rejects.toMatchObject({ code: 'invalid_request' });
    expect(seen).toEqual([{ id: 'a' }]);
  });

  it('retries a page like any call', async () => {
    server.enqueueError('service_unavailable');
    const page = await mv._list(LIST, { limit: 2 });
    expect(page.data).toHaveLength(2);
    expect(server.requests).toHaveLength(2);
  });
});

describe('paginate()', () => {
  it('pages any { data, next_cursor } source', async () => {
    const pages: Record<string, { data: number[]; next_cursor: string | null }> = {
      start: { data: [1, 2], next_cursor: 'b' },
      b: { data: [], next_cursor: 'c' },
      c: { data: [3], next_cursor: null },
    };
    const cursors: (string | null)[] = [];
    const pager = paginate(async (cursor) => {
      cursors.push(cursor);
      return pages[cursor ?? 'start']!;
    });
    expect(pager).toBeInstanceOf(PagePromise);
    const all: number[] = [];
    for await (const n of pager) all.push(n);
    expect(all).toEqual([1, 2, 3]);
    expect(cursors).toEqual([null, 'b', 'c']);
  });

  it('a single empty page yields nothing', async () => {
    const all: unknown[] = [];
    for await (const n of paginate(async () => ({ data: [], next_cursor: null }))) all.push(n);
    expect(all).toEqual([]);
  });
});
