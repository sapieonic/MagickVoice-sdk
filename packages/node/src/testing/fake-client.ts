import { MagickVoice, MagickVoiceError, errorForCode } from '@magickvoice/sdk';
import type { AnyErrorCode, ErrorForCodeInit, MagickVoiceClient, Me, RequestOptions, WithRequestId } from '@magickvoice/sdk';
import { FAKE_IDENTITY } from './server.js';

export interface FakeCall {
  method: 'me';
  options: RequestOptions | undefined;
}

export interface FakeMagickVoiceOptions {
  /** What `me()` answers. Default `FAKE_IDENTITY`. */
  identity?: Me;
  /** When given, checked with the real client's key rules (so a bad key fails here too). */
  apiKey?: string;
}

/**
 * An in-memory stand-in for `MagickVoice`: the same public methods, no network. It does not
 * retry: a queued error is what the real client would throw after its retries.
 */
export class FakeMagickVoice implements MagickVoiceClient {
  identity: Me;
  /** Every call, in order. */
  readonly calls: FakeCall[] = [];
  readonly #errors: MagickVoiceError[] = [];
  #counter = 0;

  constructor(options: FakeMagickVoiceOptions = {}) {
    if (options.apiKey !== undefined) new MagickVoice(options.apiKey);
    this.identity = structuredClone(options.identity ?? (FAKE_IDENTITY as Me));
  }

  async me(options?: RequestOptions): Promise<WithRequestId<Me>> {
    this.calls.push({ method: 'me', options });
    if (options?.signal?.aborted) throw options.signal.reason;
    const error = this.#errors.shift();
    if (error) throw error;
    const data = structuredClone(this.identity);
    Object.defineProperty(data, 'requestId', { value: this.#nextRequestId(), enumerable: false });
    return data as WithRequestId<Me>;
  }

  /**
   * Makes the next call throw: pass an error, or a code (built exactly as the real client
   * would, e.g. `failNext('rate_limited', { retryAfter: 3 })`). Calls queue up.
   */
  failNext(error: MagickVoiceError | AnyErrorCode, init: ErrorForCodeInit = {}): this {
    this.#errors.push(
      error instanceof MagickVoiceError ? error : errorForCode(error, { requestId: this.#nextRequestId(), ...init }),
    );
    return this;
  }

  setIdentity(identity: Me): this {
    this.identity = structuredClone(identity);
    return this;
  }

  /** Forget calls and queued errors. */
  reset(): this {
    this.calls.length = 0;
    this.#errors.length = 0;
    return this;
  }

  #nextRequestId(): string {
    this.#counter += 1;
    return `req_fake_${String(this.#counter).padStart(6, '0')}`;
  }
}
