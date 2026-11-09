/** Minimal admin API client (auth is disabled on the soak stack). */
export class Api {
  constructor(private readonly base: string) {}

  async raw(method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(`${this.base}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
  }

  /** Request, require one of `ok` statuses, return parsed JSON (or undefined). */
  async json<T>(
    method: string,
    path: string,
    body?: unknown,
    ok: number[] = [200, 201],
  ): Promise<T> {
    const res = await this.raw(method, path, body);
    const text = await res.text();
    if (!ok.includes(res.status)) {
      throw new Error(`${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
