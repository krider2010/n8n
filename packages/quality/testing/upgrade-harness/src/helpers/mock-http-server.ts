import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedMockRequest {
	method: string;
	path: string;
	query: Record<string, string>;
	headers: Record<string, string>;
	body: string;
	receivedAtIso: string;
}

export interface StartMockHttpServerOptions {
	host?: string;
	port?: number;
	/** Header name checked by `/auth/header` (default: `'x-upgrade-secret'`). */
	headerAuthName?: string;
	/** Query parameter name checked by `/auth/query` (default: `'api_key'`). */
	queryAuthName?: string;
	/** When true, calls Testcontainers `exposeHostPorts` so Docker containers can reach this host server. */
	exposeToContainers?: boolean;
}

/**
 * Lightweight zero-dependency HTTP server used to verify encrypted credential decryption
 * and outbound `httpRequest` node execution across minor n8n upgrades.
 */
export class UpgradeMockHttpServer {
	private server: http.Server | undefined;
	private _port = 0;
	private _host = '127.0.0.1';
	private _containerHost = 'host.docker.internal';
	private headerAuthName = 'x-upgrade-secret';
	private queryAuthName = 'api_key';
	private recorded: RecordedMockRequest[] = [];

	get port(): number {
		return this._port;
	}

	get hostBaseUrl(): string {
		if (!this.server || this._port === 0) {
			throw new Error('UpgradeMockHttpServer has not been started');
		}
		return `http://${this._host}:${this._port}`;
	}

	get containerBaseUrl(): string {
		if (!this.server || this._port === 0) {
			throw new Error('UpgradeMockHttpServer has not been started');
		}
		return `http://${this._containerHost}:${this._port}`;
	}

	getRecordedRequests(): RecordedMockRequest[] {
		return [...this.recorded];
	}

	clearRecordedRequests(): void {
		this.recorded = [];
	}

	async start(options: StartMockHttpServerOptions = {}): Promise<{
		port: number;
		hostBaseUrl: string;
		containerBaseUrl: string;
	}> {
		if (this.server) {
			return {
				port: this._port,
				hostBaseUrl: this.hostBaseUrl,
				containerBaseUrl: this.containerBaseUrl,
			};
		}

		this._host = options.host ?? '127.0.0.1';
		this.headerAuthName = (options.headerAuthName ?? 'x-upgrade-secret').toLowerCase();
		this.queryAuthName = options.queryAuthName ?? 'api_key';
		this._containerHost = 'host.docker.internal';

		const server = http.createServer((req, res) => {
			void this.handleRequest(req, res);
		});

		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(options.port ?? 0, this._host, () => {
				server.off('error', reject);
				resolve();
			});
		});

		this.server = server;
		const addr = server.address() as AddressInfo | null;
		this._port = addr?.port ?? 0;

		if (options.exposeToContainers && this._port > 0) {
			try {
				const tc = (await import('testcontainers')) as {
					Testcontainers?: { exposeHostPorts?: (ports: number[]) => Promise<void> };
				};
				if (tc.Testcontainers?.exposeHostPorts) {
					await tc.Testcontainers.exposeHostPorts([this._port]);
					this._containerHost = 'host.testcontainers.internal';
				}
			} catch {
				// Fall back to host.docker.internal when Testcontainers host-port exposure is unavailable.
				this._containerHost = 'host.docker.internal';
			}
		}

		return {
			port: this._port,
			hostBaseUrl: this.hostBaseUrl,
			containerBaseUrl: this.containerBaseUrl,
		};
	}

	async stop(): Promise<void> {
		if (!this.server) return;
		const active = this.server;
		this.server = undefined;
		this._port = 0;
		await new Promise<void>((resolve, reject) => {
			active.close((closeError) => {
				if (closeError) reject(closeError);
				else resolve();
			});
		});
	}

	private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const rawUrl = req.url ?? '/';
		const parsed = new URL(rawUrl, `http://${this._host}:${this._port || 80}`);
		const path = parsed.pathname;
		const query: Record<string, string> = {};
		for (const [k, v] of parsed.searchParams.entries()) {
			query[k] = v;
		}

		const headers: Record<string, string> = {};
		for (const [k, v] of Object.entries(req.headers)) {
			if (typeof v === 'string') headers[k.toLowerCase()] = v;
			else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(', ');
		}

		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
		}
		const body = Buffer.concat(chunks).toString('utf8');

		this.recorded.push({
			method: (req.method ?? 'GET').toUpperCase(),
			path,
			query,
			headers,
			body,
			receivedAtIso: new Date().toISOString(),
		});

		const sendJson = (status: number, payload: unknown) => {
			res.statusCode = status;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify(payload));
		};

		if (path === '/echo') {
			let parsedBody: unknown = body;
			if (body.length > 0) {
				try {
					parsedBody = JSON.parse(body);
				} catch {
					parsedBody = body;
				}
			}
			sendJson(200, {
				ok: true,
				method: (req.method ?? 'GET').toUpperCase(),
				path,
				query,
				headers,
				body: parsedBody,
			});
			return;
		}

		if (path === '/auth/header') {
			const value = headers[this.headerAuthName];
			if (!value) {
				sendJson(401, {
					ok: false,
					authKind: 'header',
					error: `Missing header ${this.headerAuthName}`,
				});
				return;
			}
			sendJson(200, {
				ok: true,
				authKind: 'header',
				headerName: this.headerAuthName,
				received: value,
			});
			return;
		}

		if (path === '/auth/basic') {
			const auth = headers.authorization ?? '';
			if (!auth.startsWith('Basic ')) {
				sendJson(401, {
					ok: false,
					authKind: 'basic',
					error: 'Missing Basic Authorization header',
				});
				return;
			}
			const decoded = Buffer.from(auth.slice('Basic '.length).trim(), 'base64').toString('utf8');
			const sep = decoded.indexOf(':');
			if (sep < 0) {
				sendJson(401, {
					ok: false,
					authKind: 'basic',
					error: 'Malformed Basic Authorization header',
				});
				return;
			}
			sendJson(200, {
				ok: true,
				authKind: 'basic',
				username: decoded.slice(0, sep),
				password: decoded.slice(sep + 1),
			});
			return;
		}

		if (path === '/auth/query') {
			const value = query[this.queryAuthName];
			if (!value) {
				sendJson(401, {
					ok: false,
					authKind: 'query',
					error: `Missing query parameter ${this.queryAuthName}`,
				});
				return;
			}
			sendJson(200, {
				ok: true,
				authKind: 'query',
				paramName: this.queryAuthName,
				received: value,
			});
			return;
		}

		sendJson(404, { ok: false, error: `Unknown mock route: ${path}` });
	}
}
