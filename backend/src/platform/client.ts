export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export class DocumentClient {
  private base: URL;
  constructor(baseUrl: string, private token: string, private fetchFn: typeof fetch = fetch) {
    this.base = new URL(baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
    if (!['http:', 'https:'].includes(this.base.protocol)) throw new Error('HTTP API URL required');
    if (!token) throw new Error('Authenticated document API token required');
  }
  // Streams an owned source document. The ID is validated so the model or caller cannot pick another path.
  async source(documentId: string): Promise<Response> {
    if (!/^[0-9a-f-]{36}$/i.test(documentId)) throw new ApiError(400, 'invalid document ID');
    const response = await this.fetchFn(new URL(`documents/${documentId}/source`, this.base), {
      headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(45000), redirect: 'error' });
    if (!response.ok) { await response.body?.cancel(); throw new ApiError(response.status, `Source API returned ${response.status}`); }
    return response;
  }
  async request<T = unknown>(path: string, method = 'GET', body?: unknown): Promise<T> {
    // Paths are fixed by tools. Never accept model-selected hosts or arbitrary URLs.
    if (path.startsWith('/') || path.includes('..') || /^\w+:/.test(path)) throw new Error('Invalid API path');
    const url = new URL(path, this.base);
    if (url.origin !== this.base.origin || !url.pathname.startsWith(this.base.pathname)) throw new Error('Invalid API destination');
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchFn(url, { method, headers: { authorization: `Bearer ${this.token}`, ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body), signal: AbortSignal.timeout(45000), redirect: 'error' });
      } catch {
        if (method === 'GET' && attempt < 2) continue;
        throw new ApiError(502, 'Document service unavailable');
      }
      if (method === 'GET' && [429,502,503,504].includes(response.status) && attempt < 2) { await response.body?.cancel(); continue; }
      if (!response.ok) throw new ApiError(response.status, `Document API returned ${response.status}`);
      if (response.status === 204) return undefined as T;
      try { return await response.json() as T; }
      catch { throw new ApiError(502, 'Service response could not be read'); }
    }
  }
}
