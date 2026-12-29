import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { RouteContract } from '../rbac-contract';
import {
	diffRbacContracts,
	extractRoutesFromControllerSource,
	scanControllersDirectory,
} from '../rbac-contract';

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-harness-rbac-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe('extractRoutesFromControllerSource', () => {
	it('extracts routes with any decorator ordering, comments, multi-line args, and both @SkipAuth styles', () => {
		const source = `
import { Delete, Get, GlobalScope, Licensed, Patch, Post, ProjectScope, Put, RestController, SkipAuth } from '@n8n/decorators';

@RestController('/projects')
export class ProjectController {
	@Inject()
	private readonly helper!: unknown;

	@Licensed('feat:projectRole:admin')
	@GlobalScope('project:create')
	// Comment between decorators
	@Post('/')
	async createProject(_req: unknown, @Body _payload: unknown) {
		return {};
	}

	@Get('/:projectId')
	@ProjectScope('project:read')
	async getProject(_req: unknown, @Param('projectId') _id: string) {
		return {};
	}

	@Patch('/:projectId', {
		skipAuth: true,
	})
	async publicPatch() {
		return {};
	}

	@SkipAuth()
	@Put('/:projectId/public')
	async publicPut() {
		return {};
	}

	@Delete('/:projectId')
	@ProjectScope('project:delete')
	@GlobalScope(['project:delete', 'admin:all'])
	async deleteProject() {
		return {};
	}
}
`;
		const routes = extractRoutesFromControllerSource('project.controller.ts', source);
		expect(routes).toEqual([
			{
				method: 'POST',
				path: '/projects',
				file: 'project.controller.ts',
				handler: 'createProject',
				globalScopes: ['project:create'],
				projectScopes: [],
				licenseFlag: 'feat:projectRole:admin',
				skipAuth: false,
			},
			{
				method: 'GET',
				path: '/projects/:projectId',
				file: 'project.controller.ts',
				handler: 'getProject',
				globalScopes: [],
				projectScopes: ['project:read'],
				licenseFlag: null,
				skipAuth: false,
			},
			{
				method: 'PATCH',
				path: '/projects/:projectId',
				file: 'project.controller.ts',
				handler: 'publicPatch',
				globalScopes: [],
				projectScopes: [],
				licenseFlag: null,
				skipAuth: true,
			},
			{
				method: 'PUT',
				path: '/projects/:projectId/public',
				file: 'project.controller.ts',
				handler: 'publicPut',
				globalScopes: [],
				projectScopes: [],
				licenseFlag: null,
				skipAuth: true,
			},
			{
				method: 'DELETE',
				path: '/projects/:projectId',
				file: 'project.controller.ts',
				handler: 'deleteProject',
				globalScopes: ['admin:all', 'project:delete'],
				projectScopes: ['project:delete'],
				licenseFlag: null,
				skipAuth: false,
			},
		]);
	});

	it('handles default @RestController() root path and allowUnauthenticated option', () => {
		const source = `
@RestController()
export class HealthController {
	@Get('/healthz', { allowUnauthenticated: true })
	health() {
		return { ok: true };
	}
}
`;
		const routes = extractRoutesFromControllerSource('health.controller.ts', source);
		expect(routes).toHaveLength(1);
		expect(routes[0]).toMatchObject({
			method: 'GET',
			path: '/healthz',
			handler: 'health',
			skipAuth: true,
		});
	});
});

describe('diffRbacContracts', () => {
	function makeRoute(overrides: Partial<RouteContract> = {}): RouteContract {
		return {
			method: 'GET',
			path: '/workflows/:id',
			file: 'workflows.controller.ts',
			handler: 'getWorkflow',
			globalScopes: [],
			projectScopes: ['workflow:read'],
			licenseFlag: null,
			skipAuth: false,
			...overrides,
		};
	}

	it('passes when routes are unchanged or new routes are added', () => {
		const base = [makeRoute()];
		const cand = [
			makeRoute(),
			makeRoute({ method: 'POST', path: '/workflows', handler: 'create' }),
		];
		const report = diffRbacContracts(base, cand);
		expect(report.passed).toBe(true);
		expect(report.findings).toHaveLength(0);
	});

	it('flags route-removed as error', () => {
		const report = diffRbacContracts([makeRoute()], []);
		expect(report.passed).toBe(false);
		expect(report.findings[0]).toMatchObject({
			severity: 'error',
			rule: 'route-removed',
		});
	});

	it('flags auth-dropped as error when skipAuth becomes true, but allows tightening auth', () => {
		const dropped = diffRbacContracts(
			[makeRoute({ skipAuth: false })],
			[makeRoute({ skipAuth: true })],
		);
		expect(dropped.passed).toBe(false);
		expect(dropped.findings[0]).toMatchObject({
			severity: 'error',
			rule: 'auth-dropped',
		});

		const tightened = diffRbacContracts(
			[makeRoute({ skipAuth: true })],
			[makeRoute({ skipAuth: false })],
		);
		expect(tightened.passed).toBe(true);
		expect(tightened.findings).toHaveLength(0);
	});

	it('flags scope-tightened as warning and scope-loosened as error', () => {
		const tightened = diffRbacContracts(
			[makeRoute({ globalScopes: [], projectScopes: ['workflow:read'] })],
			[
				makeRoute({
					globalScopes: ['audit:read'],
					projectScopes: ['workflow:read', 'workflow:list'],
				}),
			],
		);
		expect(tightened.passed).toBe(true);
		expect(tightened.warningCount).toBe(2);
		expect(tightened.findings.every((f) => f.rule === 'scope-tightened')).toBe(true);

		const loosened = diffRbacContracts(
			[makeRoute({ globalScopes: ['user:manage'], projectScopes: ['workflow:read'] })],
			[makeRoute({ globalScopes: [], projectScopes: [] })],
		);
		expect(loosened.passed).toBe(false);
		expect(loosened.errorCount).toBe(2);
		expect(loosened.findings.every((f) => f.rule === 'scope-loosened')).toBe(true);
	});

	it('flags license-gate-changed as warning when @Licensed is added, changed, or removed', () => {
		const added = diffRbacContracts(
			[makeRoute({ licenseFlag: null })],
			[makeRoute({ licenseFlag: 'feat:sharing' })],
		);
		expect(added.passed).toBe(true);
		expect(added.warningCount).toBe(1);
		expect(added.findings[0]?.rule).toBe('license-gate-changed');

		const changed = diffRbacContracts(
			[makeRoute({ licenseFlag: 'feat:sharing' })],
			[makeRoute({ licenseFlag: 'feat:enterprise' })],
		);
		expect(changed.warningCount).toBe(1);
		expect(changed.findings[0]?.rule).toBe('license-gate-changed');
	});
});

describe('scanControllersDirectory', () => {
	it('recursively scans controllers and ignores test files', () => {
		const dir = createTempDir();
		const sub = path.join(dir, 'nested');
		fs.mkdirSync(sub, { recursive: true });
		fs.writeFileSync(
			path.join(sub, 'items.controller.ts'),
			"@RestController('/items')\nexport class ItemsController {\n\t@Get('/')\n\tlist() {}\n}\n",
		);
		fs.writeFileSync(
			path.join(sub, 'items.controller.test.ts'),
			"@RestController('/fake')\nexport class Fake {\n\t@Get('/')\n\tlist() {}\n}\n",
		);

		const routes = scanControllersDirectory(dir);
		expect(routes).toHaveLength(1);
		expect(routes[0]?.path).toBe('/items');
	});

	it('smoke-tests real n8n CLI controllers directory without crashing', () => {
		const currentDir = __dirname;
		const cliControllersDir = path.resolve(currentDir, '../../../../../../cli/src/controllers');

		if (!fs.existsSync(cliControllersDir)) {
			return;
		}

		const routes = scanControllersDirectory(cliControllersDir);
		expect(routes.length).toBeGreaterThan(20);

		const aiSettingsRoute = routes.find(
			(r) => r.method === 'PATCH' && r.path === '/ai-preference-settings',
		);
		expect(aiSettingsRoute).toBeDefined();
		expect(aiSettingsRoute?.globalScopes).toContain('aiPreference:manage');

		const securityRoute = routes.find((r) => r.method === 'GET' && r.path === '/security-settings');
		if (securityRoute) {
			expect(securityRoute.licenseFlag).toBe('feat:personalSpacePolicy');
		}
	});
});
