import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';

export interface FakeRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: unknown;
}

export type FakeHandler = (request: FakeRequest, response: ServerResponse) => void | Promise<void>;

export interface FakeDeepSeek {
  /** Pass this as `baseUrl`. */
  baseUrl: string;
  /** Every request the server has received, in order. */
  requests: FakeRequest[];
  /** Replaces what the server answers from now on. */
  respondWith: (handler: FakeHandler) => void;
  close: () => Promise<void>;
}

export function jsonReply(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

/** A local HTTP server that stands in for api.deepseek.com, so tests never spend real money. */
export async function startFakeDeepSeek(initial: FakeHandler): Promise<FakeDeepSeek> {
  let handler = initial;
  const requests: FakeRequest[] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // keep the raw text
      }
      const request: FakeRequest = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(request);
      void Promise.resolve(handler(request, res)).catch(() => res.destroy());
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    respondWith: (next) => {
      handler = next;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
