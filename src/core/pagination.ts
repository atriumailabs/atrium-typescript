/**
 * Cursor pages. `await client.agents.list()` gives one page; `for await (const a of
 * client.agents.list())` walks every item across pages, fetching the next page when needed.
 */
import type { Call } from './types.js';

/** Fetches the page a call describes. */
type Fetch<T> = (call: Call) => PromiseLike<Page<T>>;

interface PageBody<T> {
  object: 'list';
  data: T[];
  has_more: boolean;
  next_cursor: string | null;
}

/** One page of a list. */
export class Page<T> implements AsyncIterable<T> {
  readonly object = 'list' as const;
  readonly data: T[];
  readonly has_more: boolean;
  readonly next_cursor: string | null;

  constructor(
    private readonly fetchPage: Fetch<T>,
    private readonly call: Call,
    body: PageBody<T>,
  ) {
    this.data = body.data;
    this.has_more = body.has_more;
    this.next_cursor = body.next_cursor;
  }

  hasNextPage(): boolean {
    return this.has_more && this.next_cursor !== null;
  }

  /** The next page. Throws when there is none: check `hasNextPage()` first. */
  async getNextPage(): Promise<Page<T>> {
    if (!this.hasNextPage()) throw new Error('This is the last page.');
    return this.fetchPage({ ...this.call, query: { ...(this.call.query ?? {}), cursor: this.next_cursor } });
  }

  /** Every item from this page on. */
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    let page: Page<T> = this;
    for (;;) {
      yield* page.data;
      if (!page.hasNextPage()) return;
      page = await page.getNextPage();
    }
  }
}

/** A page on its way: await it for the first page, or iterate it for every item. */
export class PagePromise<T> implements PromiseLike<Page<T>>, AsyncIterable<T> {
  readonly [Symbol.toStringTag] = 'PagePromise';
  constructor(private readonly first: Promise<Page<T>>) {}

  // biome-ignore lint/suspicious/noThenProperty: a page on its way is awaited like a promise.
  then<A = Page<T>, B = never>(
    onFulfilled?: ((p: Page<T>) => A | PromiseLike<A>) | null,
    onRejected?: ((e: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.first.then(onFulfilled, onRejected);
  }

  catch<B = never>(onRejected?: ((e: unknown) => B | PromiseLike<B>) | null): Promise<Page<T> | B> {
    return this.first.catch(onRejected);
  }

  finally(onFinally?: (() => void) | null): Promise<Page<T>> {
    return this.first.finally(onFinally);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    yield* await this.first;
  }
}

export const toPage = <T>(fetchPage: Fetch<T>, call: Call, body: unknown) =>
  new Page<T>(fetchPage, call, body as PageBody<T>);
