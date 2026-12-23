import { type AuthInfo, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import pkg from '../package.json' with { type: 'json' }
import type { AppActorApiClient } from './appactor-api'
import {
	AnalyticsRequestSchema,
	AnalyticsResponseSchema,
	AppSetupSchema,
	CatalogRequestSchema,
	CatalogResponseSchema,
	type Workspace,
	WorkspaceSchema,
} from './contracts'
import {
	READ_TOOL_ANNOTATIONS,
	errorResult,
	requirePrincipal,
	successResult,
} from './tool-runtime'
import { registerAppleAdsTools } from './tools/apple-ads'
import { registerCatalogWriteTools } from './tools/catalog-writes'
import { registerConfigTools } from './tools/config-tools'
import { DELETE_CONFIRMATION_RULE } from './tools/delete-protocol'
import { registerIntegrationReadTools } from './tools/integrations'
import { registerRefundTools } from './tools/refunds'
import { registerSubscriberReadTools } from './tools/subscriber-reads'
import { registerWorkspaceWriteTools } from './tools/workspace-writes'

// One entry per rule, joined at the end. As a single literal this was a 647-character unwrappable
// line carrying four unrelated policies, so every edit showed up as a whole-line rewrite with no
// visible delta.
const SERVER_INSTRUCTIONS = [
	'For every logical write, generate one idempotencyKey. If a timeout or uncertain result occurs, retry the exact same arguments with that same key; never generate a new key for the retry.',
	'Show an offering publication preview to the user and obtain approval before apply_publish.',
	`Deleting a project, an app, or an Apple Ads campaign or ad group is permanent: show the preview, end your turn, and ${DELETE_CONFIRMATION_RULE.charAt(0).toLowerCase()}${DELETE_CONFIRMATION_RULE.slice(1)}`,
	'Never request store credential JSON, Stripe keys, or webhook secrets. Choose native store credentials and Apple Ads connections by name. Connect Stripe for web apps in the dashboard.',
	'Setting a refund mode of prefer_grant_full makes AppActor grant refunds automatically and cannot be reversed: get the user to confirm in a message of their own before calling it.',
	'Integration tools expose read-only metadata for explicitly selected projects. Use get_integrations for status and health, then get_integration_deliveries for delivery reasons. Never request destination URLs, credentials or raw payloads.',
].join(' ')

function workspaceSummary(data: Workspace) {
	const more = data.appsPagination?.hasMore ? ' More apps are available.' : ''
	return `${data.organizations.length} organization(s), ${data.projects.length} project(s), and ${data.apps.length} app(s).${more}`
}

export function createAppActorMcpServer(
	api: AppActorApiClient,
	authInfo?: AuthInfo,
) {
	const server = new McpServer(
		{ name: 'appactor-mcp', version: pkg.version },
		{ instructions: SERVER_INSTRUCTIONS },
	)

	server.registerTool(
		'get_workspace',
		{
			title: 'Get AppActor Workspace',
			description:
				'List AppActor organizations. Pass organizationId to include visible projects and iOS, Android and web apps. Web apps include stripeConnections and stripeOauthAvailable for production and sandbox.',
			inputSchema: z.object({
				organizationId: z
					.uuid()
					.optional()
					.describe(
						'Organization ID returned by a previous get_workspace call.',
					),
				appCursor: z
					.string()
					.max(2048)
					.optional()
					.describe('Cursor from appsPagination.nextCursor.'),
				appLimit: z.number().int().min(1).max(500).default(100),
			}),
			outputSchema: WorkspaceSchema,
			annotations: READ_TOOL_ANNOTATIONS,
		},
		async ({ organizationId, appCursor, appLimit }) => {
			try {
				const principal = requirePrincipal(authInfo, 'workspace:read')
				const data = await api.getWorkspace(
					{ ...principal, tool: 'get_workspace' },
					{ organizationId, appCursor, appLimit },
				)
				return successResult(data, workspaceSummary(data))
			} catch (error) {
				return errorResult(error)
			}
		},
	)

	server.registerTool(
		'get_app_setup',
		{
			title: 'Get App Setup',
			description:
				'Get SDK setup, store connection status and dashboard links. For web apps, check connections.stripeConnections and connections.stripeOauthAvailable for production and sandbox. Stripe webhook URLs are redacted.',
			inputSchema: z.object({ organizationId: z.uuid(), appId: z.uuid() }),
			outputSchema: AppSetupSchema,
			annotations: READ_TOOL_ANNOTATIONS,
		},
		async ({ organizationId, appId }) => {
			try {
				const principal = requirePrincipal(authInfo, 'workspace:read')
				const data = await api.getAppSetup(
					{ ...principal, tool: 'get_app_setup' },
					organizationId,
					appId,
				)
				return successResult(
					data,
					`${data.app.name} (${data.app.platform}) setup and connection status.`,
				)
			} catch (error) {
				return errorResult(error)
			}
		},
	)

	server.registerTool(
		'query_analytics',
		{
			title: 'Query AppActor Analytics',
			description: [
				'Read dashboard analytics for an organization, project or app. Use platform (ios, android or web) on overview, transactions, revenue, users and trials. Set environment to "sandbox" for test data. The default is "production".',
				'For Stripe revenue, users or trials, set filters.store to "stripe". If you specify both platform and filters.platform, they must agree.',
				'Use refund_defense with appId and windowDays for iOS or Android. Android includes data.googleReadiness and data.outcomeObservation.confidenceBreakdown. This tool is read-only.',
			].join(' '),
			inputSchema: AnalyticsRequestSchema,
			outputSchema: AnalyticsResponseSchema,
			annotations: READ_TOOL_ANNOTATIONS,
		},
		async (request) => {
			try {
				const principal = requirePrincipal(authInfo, 'analytics:read')
				const result = await api.queryAnalytics(
					{ ...principal, tool: 'query_analytics' },
					request,
				)
				return successResult(
					result,
					`${request.kind} analytics result for the requested scope.`,
				)
			} catch (error) {
				return errorResult(error)
			}
		},
	)

	server.registerTool(
		'get_catalog',
		{
			title: 'Read AppActor Catalog',
			description:
				'Read products, entitlements, offerings, packages and store setup for an accessible AppActor project. Web products include stripePriceId and stripeEnvironment. This tool is read-only.',
			inputSchema: CatalogRequestSchema,
			outputSchema: CatalogResponseSchema,
			annotations: READ_TOOL_ANNOTATIONS,
		},
		async (request) => {
			try {
				const principal = requirePrincipal(authInfo, 'catalog:read')
				const result = await api.getCatalog(
					{ ...principal, tool: 'get_catalog' },
					request,
				)
				return successResult(
					result,
					`${request.view} catalog view for project ${request.projectId}.`,
				)
			} catch (error) {
				return errorResult(error)
			}
		},
	)

	registerSubscriberReadTools(server, api, authInfo)
	registerConfigTools(server, api, authInfo)
	registerCatalogWriteTools(server, api, authInfo)
	registerWorkspaceWriteTools(server, api, authInfo)
	registerRefundTools(server, api, authInfo)
	registerAppleAdsTools(server, api, authInfo)
	registerIntegrationReadTools(server, api, authInfo)

	return server
}
