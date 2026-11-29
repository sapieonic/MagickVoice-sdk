export type Step = Response | Error | (() => Response | Promise<Response>);

export interface StubFetch {
  fetch: typeof fetch;
  calls: { url: string; init: RequestInit }[];
}

/** A fetch that answers from `steps` in order (an Error is thrown, as a network failure). */
export function stubFetch(steps: Step[]): StubFetch {
  const calls: StubFetch['calls'] = [];
  const queue = [...steps];
  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    // Snapshot the headers: the client may reuse one object across attempts.
    calls.push({ url: String(input), init: { ...init, headers: { ...(init.headers as Record<string, string>) } } });
    const step = queue.shift();
    if (step === undefined) throw new Error('stubFetch: no more steps');
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return step();
    return step;
  };
  return { fetch: impl as typeof fetch, calls };
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': `req_${status}`, ...headers },
  });
}

export function envelope(status: number, code: string, headers: Record<string, string> = {}): Response {
  return json(status, { error: { code, message: `msg ${code}`, request_id: `env_${code}` } }, headers);
}

export function header(call: { init: RequestInit }, name: string): string | undefined {
  const headers = call.init.headers as Record<string, string>;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : headers[key];
}

export const KEY = 'mvk_live_' + 'a1'.repeat(20);
export const noSleep = async (): Promise<void> => {};

/** The rejection of `promise` (fails the test if it resolves). */
export async function caught<E = Error>(promise: PromiseLike<unknown>): Promise<E> {
  try {
    await promise;
  } catch (err) {
    return err as E;
  }
  throw new Error('expected the promise to reject');
}
