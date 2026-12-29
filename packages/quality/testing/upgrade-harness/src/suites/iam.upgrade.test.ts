import { describe, expect, it } from 'vitest';

import { resolveUpgradeRunConfig } from '../config';
import { runTwinWorldUpgrade } from '../runner/docker-twin-world';
import { IamUpgradeSuite, loginProvisionedIamUsers, provisionIamRoleUsers } from '../scenarios/iam';

const runConfig = resolveUpgradeRunConfig();

describe.skipIf(!runConfig)('Slice 3: IAM & Enterprise Entitlements (Docker Upgrade)', () => {
	it('keeps Enterprise modules enabled via test-license shim and preserves team projects and multi-user RBAC boundaries', async () => {
		if (!runConfig) return;

		const report = await runTwinWorldUpgrade(
			{
				name: 'iam-and-enterprise-continuity',
				seed: async (client) => {
					const prefix = `iam-${Date.now().toString(36)}`;
					const baseline = await IamUpgradeSuite.seedIamBaseline(client, { prefix });
					const { users } = await provisionIamRoleUsers(client, {
						prefix,
						alphaProjectId: baseline.projects.alpha.id,
						betaProjectId: baseline.projects.beta.id,
						...(baseline.customRole?.supported ? { customRoleSlug: baseline.customRole.slug } : {}),
					});
					return { baseline, users };
				},
				verify: async (client, seedState, _branch, context) => {
					const entitlementChecks = await IamUpgradeSuite.verifyEnterpriseEntitlements(client, {
						expectMultiMain: runConfig.topology === 'multi-main',
					});
					const { roleClients, loginOutcomes } = await loginProvisionedIamUsers(
						context.baseUrl,
						seedState.users,
					);
					const iamChecks = await IamUpgradeSuite.verifyPostUpgrade(
						client,
						seedState.baseline,
						roleClients,
					);
					return [...entitlementChecks, ...loginOutcomes, ...iamChecks];
				},
			},
			{
				config: runConfig,
				testLicense: { plan: 'enterprise' },
			},
		);

		expect(report.regressions, JSON.stringify(report, null, 2)).toEqual([]);
		expect(report.overallVerdict, JSON.stringify(report, null, 2)).toBe('PASS');
	});
});
