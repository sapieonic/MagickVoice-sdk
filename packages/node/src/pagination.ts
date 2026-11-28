import type { ListResponse } from './types.js';

/** Fetches one page; `cursor` is null for the first page. */
export type PageFetcher<T> = (cursor: string | null) => Promise<Page<T>>;

/**
 * One page of a v1 list (`{ data, next_cursor }`).
 *
 * `for await (const item of page)` walks every item from this page to the last one, fetching
 * pages as it goes; `page.pages()` walks the pages themselves.
 */
export class Page<T> implements AsyncIterable<T> {
  readonly data: T[];
  readonly nextCursor: string | null;
  /** `X-Request-Id` of the response that carried this page. */
  readonly requestId: string | null;
  readonly #fetch: PageFetcher<T>;

  constructor(body: ListResponse<T>, fetchPage: PageFetcher<T>, requestId: string | null = null) {
    this.data = body.data;
    this.nextCursor = body.next_cursor;
    this.requestId = requestId;
    this.#fetch = fetchPage;
  }

  hasNextPage(): boolean {
    return this.nextCursor !== null;
  }

  /** The next page; throws when this is the last one (check `hasNextPage()` first). */
  async getNextPage(): Promise<Page<T>> {
    if (this.nextCursor === null) throw new RangeError('This is the last page: there is no next page.');
    return this.#fetch(this.nextCursor);
  }

  /** This page, then every following page. */
  async *pages(): AsyncGenerator<Page<T>, void, undefined> {
    yield this;
    let cursor = this.nextCursor;
    while (cursor !== null) {
      const page = await this.#fetch(cursor);
      yield page;
      cursor = page.nextCursor;
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    for await (const page of this.pages()) {
      yield* page.data;
    }
  }
}

/**
 * A pending first page: `await` it for the `Page`, or `for await` it directly for every item.
 * Returned by list methods.
 */
export class PagePromise<T> implements PromiseLike<Page<T>>, AsyncIterable<T> {
  readonly #first: Promise<Page<T>>;

  constructor(first: Promise<Page<T>>) {
    this.#first = first;
  }

  then<R1 = Page<T>, R2 = never>(
    onfulfilled?: ((value: Page<T>) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.#first.then(onfulfilled, onrejected);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    yield* await this.#first;
  }
}

/**
 * The cursor auto-pager over any `{ data, next_cursor }` source.
 *
 * ```ts
 * for await (const item of paginate((cursor) => fetchMyList({ cursor }))) { ... }
 * ```
 */
export function paginate<T>(
  fetchBody: (cursor: string | null) => Promise<ListResponse<T> | Page<T>>,
): PagePromise<T> {
  const fetchPage: PageFetcher<T> = async (cursor) => {
    const body = await fetchBody(cursor);
    if (body instanceof Page) return body;
    return new Page(body, fetchPage);
  };
  return new PagePromise(fetchPage(null));
}
