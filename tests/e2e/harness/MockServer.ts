/**
 * MockServer.ts — Lightweight In-Process Mock HTTP/CDN Probe Handler.
 *
 * Supports:
 *   - HTTP 206 Partial Content byte ranges (Range: bytes=start-end)
 *   - HTTP 200 Full Content responses
 *   - Content-Type / MIME inspection
 *   - Fault injection: Range ignored (200), Range Not Satisfiable (416), Bad MIME, 404, 500
 *   - Both direct in-memory invocation and optional real ephemeral HTTP listener.
 */

import * as http from 'http';
import { AddressInfo } from 'net';

export interface MockServerOptions {
  content?: Buffer;
  contentType?: string;
  simulateRangeIgnored?: boolean;
  simulateRangeNotSatisfiable?: boolean;
  simulateBadMime?: boolean;
  simulateTruncatedPayload?: boolean;
  simulateNotFound?: boolean;
  simulateServerError?: boolean;
}

export interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
}

export class MockServer {
  private content: Buffer;
  private contentType: string;
  private options: MockServerOptions;
  private server: http.Server | null = null;
  private listeningPort: number | null = null;

  constructor(options: MockServerOptions = {}) {
    this.options = { ...options };
    this.content = options.content ?? Buffer.from('FAKE_VIDEO_PAYLOAD_FOR_TESTING');
    this.contentType = options.contentType ?? 'video/mp4';
  }

  public setContent(content: Buffer, contentType?: string): void {
    this.content = content;
    if (contentType) this.contentType = contentType;
  }

  public setOptions(options: Partial<MockServerOptions>): void {
    this.options = { ...this.options, ...options };
    if (options.contentType) this.contentType = options.contentType;
    if (options.content) this.content = options.content;
  }

  /**
   * Directly handles an HTTP request in memory without socket I/O.
   */
  public handleRequest(method: string, urlPath: string, headers: Record<string, string | undefined>): MockResponse {
    if (this.options.simulateServerError) {
      return {
        statusCode: 500,
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.from(JSON.stringify({ error: 'Internal Server Error' })),
      };
    }

    if (this.options.simulateNotFound || urlPath.includes('404')) {
      return {
        statusCode: 404,
        headers: { 'Content-Type': 'text/plain' },
        body: Buffer.from('Not Found'),
      };
    }

    const effectiveMime = this.options.simulateBadMime ? 'text/html' : this.contentType;
    const totalSize = this.content.length;

    // Normal HEAD request
    if (method.toUpperCase() === 'HEAD') {
      return {
        statusCode: 200,
        headers: {
          'Content-Type': effectiveMime,
          'Content-Length': String(totalSize),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=86400',
        },
        body: Buffer.alloc(0),
      };
    }

    const rangeHeader = headers['range'] || headers['Range'];

    // If Range header requested and not ignored by fault simulation
    if (rangeHeader && !this.options.simulateRangeIgnored) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());

      if (!match) {
        return {
          statusCode: 400,
          headers: { 'Content-Type': 'text/plain' },
          body: Buffer.from('Malformed Range Header'),
        };
      }

      let start = match[1] ? parseInt(match[1], 10) : 0;
      let end = match[2] ? parseInt(match[2], 10) : totalSize - 1;

      if (this.options.simulateRangeNotSatisfiable || start >= totalSize || start > end) {
        return {
          statusCode: 416,
          headers: {
            'Content-Range': `bytes */${totalSize}`,
            'Content-Type': 'text/plain',
          },
          body: Buffer.from('Requested Range Not Satisfiable'),
        };
      }

      // Bound end
      end = Math.min(end, totalSize - 1);
      const chunkSize = end - start + 1;
      let chunk = this.content.subarray(start, end + 1);

      if (this.options.simulateTruncatedPayload && chunk.length > 5) {
        chunk = chunk.subarray(0, chunk.length - 4); // truncated
      }

      return {
        statusCode: 206,
        headers: {
          'Content-Type': effectiveMime,
          'Content-Range': `bytes ${start}-${end}/${totalSize}`,
          'Content-Length': String(chunk.length),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=3600',
        },
        body: chunk,
      };
    }

    // Default full content HTTP 200
    return {
      statusCode: 200,
      headers: {
        'Content-Type': effectiveMime,
        'Content-Length': String(totalSize),
        'Accept-Ranges': 'bytes',
      },
      body: this.content,
    };
  }

  /**
   * Starts a real HTTP server on an ephemeral port.
   */
  public async start(port = 0): Promise<string> {
    if (this.server) {
      return `http://127.0.0.1:${this.listeningPort}`;
    }

    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        const url = req.url || '/';
        const method = req.method || 'GET';
        const headers: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          headers[k] = Array.isArray(v) ? v[0] : v;
        }

        const mockRes = this.handleRequest(method, url, headers);
        res.writeHead(mockRes.statusCode, mockRes.headers);
        if (method !== 'HEAD') {
          res.end(mockRes.body);
        } else {
          res.end();
        }
      });

      this.server.listen(port, '127.0.0.1', () => {
        const addr = this.server!.address() as AddressInfo;
        this.listeningPort = addr.port;
        resolve(`http://127.0.0.1:${this.listeningPort}`);
      });

      this.server.on('error', (err) => {
        reject(err);
      });
    });
  }

  /**
   * Stops the HTTP server if running.
   */
  public async stop(): Promise<void> {
    if (!this.server) return;
    return new Promise((resolve, reject) => {
      this.server!.close((err) => {
        this.server = null;
        this.listeningPort = null;
        if (err) reject(err);
        else resolve();
      });
    });
  }

  public getPort(): number | null {
    return this.listeningPort;
  }
}
