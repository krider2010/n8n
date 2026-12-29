import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { analyzeMigrationsDirectory, analyzeMigrationSource } from '../migration-safety';

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-harness-mig-'));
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

describe('analyzeMigrationSource', () => {
	it('flags DROP TABLE in SQL and schemaBuilder dropTable()', () => {
		const source = `
export class BadMigration {
	async up({ runQuery, schemaBuilder }: MigrationContext) {
		await runQuery('DROP TABLE IF EXISTS "legacy_audit"');
		await schemaBuilder.dropTable('old_cache');
	}
}
`;
		const findings = analyzeMigrationSource('1799000000001-Bad.ts', source);
		expect(findings).toHaveLength(2);
		expect(findings.every((f) => f.rule === 'drop-table' && f.severity === 'error')).toBe(true);
	});

	it('flags DROP COLUMN in SQL and dropColumn() helper calls', () => {
		const source = `
export class DropColMigration {
	async up({ runQuery, schemaBuilder }: MigrationContext) {
		await runQuery(\`ALTER TABLE "workflow_entity" DROP COLUMN "legacyFlag"\`);
		await schemaBuilder.dropColumn('workflow_entity', 'otherFlag');
	}
}
`;
		const findings = analyzeMigrationSource('1799000000002-DropCol.ts', source);
		expect(findings).toHaveLength(2);
		expect(findings.every((f) => f.rule === 'drop-column' && f.severity === 'error')).toBe(true);
	});

	it('flags RENAME COLUMN in SQL and renameColumn() helper calls', () => {
		const source = `
export class RenameColMigration {
	async up({ runQuery, queryRunner }: MigrationContext) {
		await runQuery('ALTER TABLE "user" RENAME COLUMN "firstName" TO "givenName"');
		await queryRunner.renameColumn('user', 'lastName', 'familyName');
	}
}
`;
		const findings = analyzeMigrationSource('1799000000003-RenameCol.ts', source);
		expect(findings).toHaveLength(2);
		expect(findings.every((f) => f.rule === 'rename-column' && f.severity === 'error')).toBe(true);
	});

	it('flags ALTER COLUMN ... TYPE, SET DATA TYPE, and MODIFY COLUMN including concatenated multi-line SQL', () => {
		const source = `
export class AlterTypeMigration {
	async up({ runQuery }: MigrationContext) {
		await runQuery(
			\`ALTER TABLE "execution_entity" \` +
				\`ALTER COLUMN "status" TYPE varchar(64)\`,
		);
		await runQuery('ALTER TABLE "tag_entity" ALTER COLUMN "name" SET DATA TYPE text');
		await runQuery('ALTER TABLE "settings" MODIFY COLUMN "value" text');
	}
}
`;
		const findings = analyzeMigrationSource('1799000000004-AlterType.ts', source);
		expect(findings).toHaveLength(3);
		expect(findings.every((f) => f.rule === 'alter-column-type' && f.severity === 'error')).toBe(
			true,
		);
	});

	it('flags ADD COLUMN ... NOT NULL without DEFAULT, including lowercase and multi-clause ALTER TABLE', () => {
		const source = `
ALTER TABLE users
	ADD COLUMN safe_col text NOT NULL DEFAULT 'guest',
	add column unsafe_col text not null;
`;
		const findings = analyzeMigrationSource('001-add-cols.sql', source);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			rule: 'not-null-without-default',
			severity: 'error',
		});
	});

	it('does NOT false-positive on ADD COLUMN with DEFAULT or CHECK (... IS NOT NULL)', () => {
		const source = `
export class SafeAddCol {
	async up({ runQuery }: MigrationContext) {
		await runQuery(\`ALTER TABLE "users" ADD COLUMN "role" varchar(32) NOT NULL DEFAULT 'member'\`);
		await runQuery(
			\`ALTER TABLE "scheduled_job" ADD COLUMN "concurrencyLimit" int \` +
				\`CONSTRAINT "CHK_limit" CHECK ("concurrencyLimit" IS NULL OR "concurrencyLimit" >= 1)\`,
		);
		await runQuery(\`CREATE INDEX "idx_limit" ON "scheduled_job" ("concurrencyLimit") WHERE "concurrencyLimit" IS NOT NULL\`);
	}
}
`;
		const findings = analyzeMigrationSource('1799000000005-SafeAdd.ts', source);
		expect(findings).toHaveLength(0);
	});

	it('flags CREATE UNIQUE INDEX without CONCURRENTLY as warning, and allows CONCURRENTLY', () => {
		const source = `
export class UniqueIdxMigration {
	async up({ runQuery }: MigrationContext) {
		await runQuery('CREATE UNIQUE INDEX "UQ_var_key" ON "variables" ("key")');
		await runQuery('CREATE UNIQUE INDEX CONCURRENTLY "UQ_var_project" ON "variables" ("projectId", "key")');
	}
}
`;
		const findings = analyzeMigrationSource('1799000000006-UniqueIdx.ts', source);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			rule: 'drop-constraint-or-index-risk',
			severity: 'warning',
		});
	});

	it('ignores rollback operations inside async down() and ignores SQL keywords inside comments', () => {
		const source = `
/**
 * Never run DROP TABLE or DROP COLUMN in up()!
 */
export class ReversibleAddMigration implements ReversibleMigration {
	async up({ runQuery, schemaBuilder }: MigrationContext) {
		// Safe: nullable column addition (not a RENAME COLUMN or ALTER COLUMN TYPE)
		await runQuery(\`ALTER TABLE "scheduled_job" ADD COLUMN "notes" text\`);
		await schemaBuilder.createTable('new_stats');
	}

	async down({ runQuery, schemaBuilder }: MigrationContext) {
		await schemaBuilder.dropTable('new_stats');
		await runQuery(\`ALTER TABLE "scheduled_job" DROP COLUMN "notes"\`);
	}
}
`;
		const findings = analyzeMigrationSource('1799000000007-Reversible.ts', source);
		expect(findings).toHaveLength(0);
	});

	it('honors inline and preceding-line upgrade-safe opt-outs without suppressing subsequent statements', () => {
		const source = `
export class OptOutMigration {
	async up({ runQuery }: MigrationContext) {
		await runQuery('DROP TABLE "scratch_a"'); // upgrade-safe: ephemeral table removed 2 minors ago

		// upgrade-safe: widening varchar(36) to varchar(64) is metadata-only in Postgres
		await runQuery(
			\`ALTER TABLE "poller_state" ALTER COLUMN "nodeId" TYPE varchar(64)\`,
		);

		/* upgrade-safe: empty new table backfill */
		await runQuery('ALTER TABLE "scratch_b" ADD COLUMN "code" int NOT NULL');

		// This next statement has NO opt-out and MUST still be flagged
		await runQuery('ALTER TABLE "workflow_entity" DROP COLUMN "active"');
	}
}
`;
		const findings = analyzeMigrationSource('1799000000008-OptOut.ts', source);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			rule: 'drop-column',
			severity: 'error',
		});
	});
});

describe('analyzeMigrationsDirectory', () => {
	it('scans migration files, respects onlyFiles filter, and ignores test/index files', () => {
		const dir = createTempDir();
		fs.writeFileSync(
			path.join(dir, '1700000000001-Safe.ts'),
			'export class Safe { async up(q) { await q.runQuery("ALTER TABLE a ADD COLUMN b int"); } }',
		);
		fs.writeFileSync(
			path.join(dir, '1700000000002-Unsafe.ts'),
			'export class Unsafe { async up(q) { await q.runQuery("DROP TABLE legacy"); } }',
		);
		fs.writeFileSync(
			path.join(dir, '1700000000003-Warn.ts'),
			'export class Warn { async up(q) { await q.runQuery("CREATE UNIQUE INDEX idx ON a (b)"); } }',
		);
		fs.writeFileSync(path.join(dir, 'index.ts'), '// DROP TABLE ignored');
		fs.writeFileSync(path.join(dir, '1700000000002-Unsafe.test.ts'), '// DROP TABLE ignored');

		const fullReport = analyzeMigrationsDirectory(dir);
		expect(fullReport.analyzer).toBe('migration-safety');
		expect(fullReport.passed).toBe(false);
		expect(fullReport.errorCount).toBe(1);
		expect(fullReport.warningCount).toBe(1);

		const warnOnlyReport = analyzeMigrationsDirectory(dir, {
			onlyFiles: ['1700000000003-Warn.ts'],
		});
		expect(warnOnlyReport.passed).toBe(true);
		expect(warnOnlyReport.errorCount).toBe(0);
		expect(warnOnlyReport.warningCount).toBe(1);
	});

	it('smoke-tests real n8n postgresdb migration files cleanly', () => {
		const currentDir = __dirname;
		const postgresMigrationsDir = path.resolve(
			currentDir,
			'../../../../../../@n8n/db/src/migrations/postgresdb',
		);

		if (!fs.existsSync(postgresMigrationsDir)) {
			return;
		}

		const report = analyzeMigrationsDirectory(postgresMigrationsDir, {
			onlyFiles: [
				'1790073725529-AddConcurrencyLimitToScheduledJob.ts',
				'1795444905001-CreateAgentExecutionStatisticsDelta.ts',
			],
		});

		expect(report.passed).toBe(true);
		expect(report.errorCount).toBe(0);
	});
});
