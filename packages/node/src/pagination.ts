import { APIError } from './errors.js';
import type { ListResponse } from './types.js';

/** Fetches one page; `cursor` is null for the first page. */
export type PageFetcher<T> = (cursor: string | null) => Promise<Page<T>>;

/**
 * One page of a v1 list (`{ data, next_cursor }`, and `has_more` where the list sends it).
 *
 * `for await (const item of page)` walks every item from this page to the last one, fetching
 * pages as it goes; `page.pages()` walks the pages themselves.
 */
export class Page<T> implements AsyncIterable<T> {
  readonly data: T[];
  /**
   * The cursor after this page. On the events feed it is set on the last page too: keep the last
   * page's `nextCursor` and pass it as `after` later to read only what happened since.
   */
  readonly nextCursor: string | null;
  /** Whether another page follows now (`has_more`, or a `next_cursor` on a list without it). */
  readonly hasMore: boolean;
  /** `X-Request-Id` of the response that carried this page. */
  readonly requestId: string | null;
  readonly #fetch: PageFetcher<T>;

  constructor(body: ListResponse<T>, fetchPage: PageFetcher<T>, requestId: string | null = null) {
    this.data = body.data;
    this.nextCursor = body.next_cursor;
    this.hasMore = body.has_more ?? body.next_cursor !== null;
    this.requestId = requestId;
    this.#fetch = fetchPage;
  }

  hasNextPage(): boolean {
    return this.hasMore && this.nextCursor !== null;
  }

  /** The next page; throws when this is the last one (check `hasNextPage()` first). */
  async getNextPage(): Promise<Page<T>> {
    if (!this.hasNextPage() || this.nextCursor === null) throw new RangeError('This is the last page: there is no next page.');
    return this.#fetch(this.nextCursor);
  }

  /**
   * This page, then every following page. A cursor the server already gave once ends the walk
   * with `APIError` `unexpected_response` instead of looping forever.
   */
  async *pages(): AsyncGenerator<Page<T>, void, undefined> {
    yield this;
    const seen = new Set<string>();
    let cursor = this.hasNextPage() ? this.nextCursor : null;
    while (cursor !== null) {
      if (seen.has(cursor)) throw repeatedCursor(cursor, this.requestId);
      seen.add(cursor);
      const page = await this.#fetch(cursor);
      yield page;
      cursor = page.hasNextPage() ? page.nextCursor : null;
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
 * Returned by list methods. Lazy: nothing is requested until it is awaited or iterated, so a
 * pager kept for later never leaves an unhandled rejection behind.
 */
export class PagePromise<T> implements PromiseLike<Page<T>>, AsyncIterable<T> {
  readonly #start: () => Promise<Page<T>>;
  #first: Promise<Page<T>> | undefined;

  constructor(start: () => Promise<Page<T>>) {
    this.#start = start;
  }

  #page(): Promise<Page<T>> {
    this.#first ??= this.#start();
    return this.#first;
  }

  then<R1 = Page<T>, R2 = never>(
    onfulfilled?: ((value: Page<T>) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.#page().then(onfulfilled, onrejected);
  }

  catch<R = never>(onrejected?: ((reason: unknown) => R | PromiseLike<R>) | null): Promise<Page<T> | R> {
    return this.#page().catch(onrejected);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    yield* await this.#page();
  }
}

/** The error for a server that hands back a cursor it already gave. */
export function repeatedCursor(cursor: string, requestId: string | null): APIError {
  return new APIError({
    message: `The MagickVoice API returned the cursor "${cursor}" again; stopping instead of looping.`,
    code: 'unexpected_response',
    requestId,
    retryable: false,
  });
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
    // `has_more` is honoured when the source sends it; otherwise the cursor alone decides.
    return new Page(body, fetchPage);
  };
  return new PagePromise(() => fetchPage(null));
}
