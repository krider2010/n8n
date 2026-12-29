import type { StartedTestContainer } from 'testcontainers';
import { describe, expect, test, vi } from 'vitest';

import { PostgresHelper } from '../services/postgres';

function helperWith(result: { exitCode: number; output: string }) {
	const exec = vi.fn().mockResolvedValue(result);
	const container = { exec } as unknown as StartedTestContainer;
	const helper = new PostgresHelper(container, {
		database: 'n8n_db',
		username: 'n8n_user',
		password: 'test_password',
	});

	return { helper, exec };
}

describe('PostgresHelper.truncateEngineDatabase', () => {
	test('empties the engine database', async () => {
		const { helper, exec } = helperWith({ exitCode: 0, output: '' });

		await helper.truncateEngineDatabase();

		const [args] = exec.mock.calls[0] as [string[]];
		expect(args).toContain('n8n_engine');
		expect(args.at(-1)).toContain('TRUNCATE TABLE');
	});

	test('reports a psql failure instead of leaving the worker on stale rows', async () => {
		const { helper } = helperWith({
			exitCode: 1,
			output: 'FATAL: database "n8n_engine" does not exist',
		});

		await expect(helper.truncateEngineDatabase()).rejects.toThrow(/does not exist/);
	});
});

describe('PostgresHelper.terminateConnections', () => {
	test('terminates active backends for the requested database via postgres maintenance db', async () => {
		const { helper, exec } = helperWith({ exitCode: 0, output: '' });

		await helper.terminateConnections('n8n_baseline');

		expect(exec).toHaveBeenCalledTimes(1);
		const [args] = exec.mock.calls[0] as [string[]];
		expect(args).toEqual([
			'psql',
			'-U',
			'n8n_user',
			'-d',
			'postgres',
			'-v',
			'ON_ERROR_STOP=1',
			'-c',
			"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'n8n_baseline' AND pid <> pg_backend_pid();",
		]);
	});

	test.each(['', 'bad-name', 'n8n.db', 'db; DROP DATABASE x', 'n8n db'])(
		'rejects invalid database identifier %j before invoking psql',
		async (invalidName) => {
			const { helper, exec } = helperWith({ exitCode: 0, output: '' });

			await expect(helper.terminateConnections(invalidName)).rejects.toThrow(
				/Invalid PostgreSQL database identifier/,
			);
			expect(exec).not.toHaveBeenCalled();
		},
	);

	test('throws when psql fails to terminate connections', async () => {
		const { helper } = helperWith({ exitCode: 1, output: 'ERROR: permission denied' });

		await expect(helper.terminateConnections('n8n_db')).rejects.toThrow(
			/Failed to terminate connections to database "n8n_db": ERROR: permission denied/,
		);
	});
});

describe('PostgresHelper.cloneDatabase', () => {
	test('terminates connections on source then runs CREATE DATABASE WITH TEMPLATE', async () => {
		const { helper, exec } = helperWith({ exitCode: 0, output: '' });

		await helper.cloneDatabase('n8n_base', 'n8n_twin_a');

		expect(exec).toHaveBeenCalledTimes(2);
		const [terminateArgs] = exec.mock.calls[0] as [string[]];
		const [cloneArgs] = exec.mock.calls[1] as [string[]];
		expect(terminateArgs).toContain('-d');
		expect(terminateArgs).toContain('postgres');
		expect(terminateArgs).toContain('ON_ERROR_STOP=1');
		expect(terminateArgs.at(-1)).toContain("datname = 'n8n_base'");
		expect(cloneArgs).toEqual([
			'psql',
			'-U',
			'n8n_user',
			'-d',
			'postgres',
			'-v',
			'ON_ERROR_STOP=1',
			'-c',
			'CREATE DATABASE "n8n_twin_a" WITH TEMPLATE "n8n_base";',
		]);
	});

	test('rejects invalid source or target database identifiers before invoking psql', async () => {
		const { helper, exec } = helperWith({ exitCode: 0, output: '' });

		await expect(helper.cloneDatabase('bad-src', 'valid_target')).rejects.toThrow(
			/Invalid PostgreSQL database identifier/,
		);
		await expect(helper.cloneDatabase('valid_src', 'bad;target')).rejects.toThrow(
			/Invalid PostgreSQL database identifier/,
		);
		expect(exec).not.toHaveBeenCalled();
	});

	test('rejects cloning a database onto itself', async () => {
		const { helper, exec } = helperWith({ exitCode: 0, output: '' });

		await expect(helper.cloneDatabase('n8n_db', 'n8n_db')).rejects.toThrow(
			/Cannot clone database "n8n_db" onto itself/,
		);
		expect(exec).not.toHaveBeenCalled();
	});

	test('throws when CREATE DATABASE WITH TEMPLATE fails', async () => {
		const exec = vi.fn().mockResolvedValueOnce({ exitCode: 0, output: '' }).mockResolvedValueOnce({
			exitCode: 1,
			output: 'ERROR: database "n8n_twin_a" already exists',
		});
		const container = { exec } as unknown as StartedTestContainer;
		const helper = new PostgresHelper(container, {
			database: 'n8n_db',
			username: 'n8n_user',
			password: 'test_password',
		});

		await expect(helper.cloneDatabase('n8n_base', 'n8n_twin_a')).rejects.toThrow(
			/Failed to clone database "n8n_base" to "n8n_twin_a": ERROR: database "n8n_twin_a" already exists/,
		);
	});
});

describe('PostgresHelper.dropDatabase', () => {
	test('terminates connections then drops the database if it exists', async () => {
		const { helper, exec } = helperWith({ exitCode: 0, output: '' });

		await helper.dropDatabase('n8n_twin_a');

		expect(exec).toHaveBeenCalledTimes(2);
		const [terminateArgs] = exec.mock.calls[0] as [string[]];
		const [dropArgs] = exec.mock.calls[1] as [string[]];
		expect(terminateArgs.at(-1)).toContain("datname = 'n8n_twin_a'");
		expect(dropArgs).toEqual([
			'psql',
			'-U',
			'n8n_user',
			'-d',
			'postgres',
			'-v',
			'ON_ERROR_STOP=1',
			'-c',
			'DROP DATABASE IF EXISTS "n8n_twin_a";',
		]);
	});

	test('rejects invalid database identifier before invoking psql', async () => {
		const { helper, exec } = helperWith({ exitCode: 0, output: '' });

		await expect(helper.dropDatabase('n8n-twin')).rejects.toThrow(
			/Invalid PostgreSQL database identifier/,
		);
		expect(exec).not.toHaveBeenCalled();
	});

	test('throws when DROP DATABASE fails', async () => {
		const exec = vi.fn().mockResolvedValueOnce({ exitCode: 0, output: '' }).mockResolvedValueOnce({
			exitCode: 1,
			output: 'ERROR: cannot drop the currently open database',
		});
		const container = { exec } as unknown as StartedTestContainer;
		const helper = new PostgresHelper(container, {
			database: 'n8n_db',
			username: 'n8n_user',
			password: 'test_password',
		});

		await expect(helper.dropDatabase('n8n_twin_a')).rejects.toThrow(
			/Failed to drop database "n8n_twin_a": ERROR: cannot drop the currently open database/,
		);
	});
});
