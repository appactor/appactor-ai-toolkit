import { afterEach, describe, expect, test } from 'bun:test'
import { jwtVerify } from 'jose'
import {
	IntegrationDeliveriesRequestSchema,
	IntegrationDeliveriesResponseSchema,
	IntegrationsRequestSchema,
	IntegrationsResponseSchema,
	MAX_DELIVERY_WINDOW_MS,
} from '../src/contracts/integrations'
import { sha256Hex } from '../src/request-binding'
import { MCP_SCOPES, OAUTH_SCOPES_ADVERTISED, TOOL_SCOPES } from '../src/scopes'
import { READ_TOOL_ANNOTATIONS } from '../src/tool-runtime'
import {
	issueAccessToken as accessToken,
	createMcpAppFixture,
	modernMeta,
	mcpRpc as rpc,
	stopTestServers,
} from './helpers/mcp-app-fixture'
import { ids, timestamp } from './helpers/write-response-fixtures'

afterEach(stopTestServers)

const organizationId = ids.organization
const projectId = ids.project
const appId = ids.secondary
const connectionId = ids.resource
const bindingId = ids.operation
const executionId = `exec_${'a'.repeat(64)}`
const deliveryId = `del_${'b'.repeat(64)}`
const eventId = `evt_${'c'.repeat(64)}`
const pingEventId = `evt_ping_${'d'.repeat(64)}`
const laterTimestamp = '2026-08-26T13:00:00.000Z'
const offsetTimestamp = '2026-08-26T15:00:00+03:00'

const baseBinding = {
	id: bindingId,
	appId,
	environment: 'production' as const,
	status: 'active' as const,
	operationKey: 'webhook_dispatch',
}

const baseConnection = {
	id: connectionId,
	projectId,
	connectorId: 'custom-webhook',
	status: 'active' as const,
	createdAt: timestamp,
	updatedAt: laterTimestamp,
	bindings: [baseBinding],
}

const connectionsResponse = {
	view: 'connections' as const,
	data: {
		items: [baseConnection],
		pagination: { limit: 50, hasMore: false, nextCursor: null },
	},
	generatedAt: timestamp,
}

const healthResponse = {
	view: 'health' as const,
	data: {
		connectionId,
		projectId,
		connectionStatus: 'active' as const,
		healthStatus: 'unmeasured' as const,
		windowHours: 24 as const,
		measuredAt: timestamp,
		circuit: {
			status: 'not_observed' as const,
			deferredCount: 0,
			openBindingIds: [],
		},
		backlog: {
			deferredCount: 0,
			oldestDeferredAgeSeconds: null,
			resultPendingCount: 0,
		},
		decisions: {
			openAmbiguousCount: 0,
			openPermanentFailCount: 0,
			openExpiredCount: 0,
		},
		telemetry: {
			status: 'no_traffic' as const,
			lastAcceptedAt: null,
			lastAttemptAt: null,
			accepted24h: 0,
			failed24h: 0,
			ambiguous24h: 0,
			dataFreshnessLagSeconds: null,
		},
		bindings: [
			{
				id: bindingId,
				status: 'active' as const,
				environment: 'production' as const,
				operationKey: 'webhook_dispatch',
			},
		],
	},
	generatedAt: timestamp,
}

const baseDelivery = {
	executionId,
	deliveryId,
	eventId,
	eventType: 'subscription.renewed',
	connectionId,
	bindingId,
	appId,
	environment: 'production' as const,
	operationKey: 'webhook_dispatch',
	status: 'accepted' as const,
	acceptanceLevel: 'confirmed' as const,
	lastHttpStatus: 200,
	lastReason: 'ok',
	attemptCount: 1,
	firstRecordedAt: timestamp,
	updatedAt: laterTimestamp,
	expiresAt: offsetTimestamp,
}

const deliveriesListResponse = {
	view: 'list' as const,
	data: {
		items: [baseDelivery],
		pagination: { limit: 50, hasMore: true, nextCursor: 'cursor-1' },
	},
	generatedAt: timestamp,
}

const deliveryDetailResponse = {
	view: 'detail' as const,
	data: {
		...baseDelivery,
		eventId: pingEventId,
		attempts: [
			{
				status: 'accepted' as const,
				acceptanceLevel: 'transport' as const,
				httpStatus: 200,
				reason: 'ok',
				durationMs: 142,
				step: 1,
				generation: 0,
				recordedAt: timestamp,
				expiresAt: laterTimestamp,
			},
		],
		routingDecisions: [
			{
				decision: 'filtered' as const,
				reason: 'event_filtered',
				recordedAt: timestamp,
				expiresAt: laterTimestamp,
			},
		],
		executionDecision: {
			status: 'ambiguous' as const,
			reason: 'timeout',
			lastHttpStatus: 504,
			attemptCount: 1,
			resolutionStatus: 'open' as const,
			resolvedAt: null,
			createdAt: timestamp,
			updatedAt: laterTimestamp,
		},
	},
	generatedAt: timestamp,
}

function captureApi(
	payload: unknown,
	capture?: { request?: Request; body?: string },
) {
	return async (request: Request) => {
		const clone = request.clone()
		if (capture) {
			capture.request = request
			capture.body = await clone.text()
		}
		return Response.json({ data: payload, requestId: 'req-int-1' })
	}
}

function legacyRpc(
	fixture: Awaited<ReturnType<typeof createMcpAppFixture>>,
	token: string,
	method: string,
	params: Record<string, unknown>,
) {
	return fixture.app.request('https://mcp.example.com/mcp', {
		method: 'POST',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
		},
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method,
			params,
		}),
	})
}

async function readJsonRpcBody(response: Response): Promise<{
	result?: Record<string, unknown> & {
		isError?: boolean
		tools?: Array<{ name: string }>
		content?: Array<{ text?: string }>
		structuredContent?: Record<string, unknown>
	}
}> {
	const text = await response.text()
	if (response.headers.get('content-type')?.includes('text/event-stream')) {
		const data = text
			.split('\n')
			.filter((line) => line.startsWith('data:'))
			.map((line) => line.slice(5).trim())
			.find((line) => line.includes('"result"'))
		if (!data) throw new Error(`No JSON-RPC result in SSE body: ${text}`)
		return JSON.parse(data)
	}
	return JSON.parse(text)
}

describe('integration read tools registration and scopes', () => {
	test('registers only the two read-only integration tools with integrations:read scope', async () => {
		expect(MCP_SCOPES).toContain('integrations:read')
		expect(OAUTH_SCOPES_ADVERTISED).toContain('integrations:read')
		expect(TOOL_SCOPES.get_integrations).toBe('integrations:read')
		expect(TOOL_SCOPES.get_integration_deliveries).toBe('integrations:read')

		const fixture = await createMcpAppFixture()
		const token = await accessToken(fixture, 'workspace:read')
		const discovery = await rpc(fixture, token, 'server/discover', {
			_meta: modernMeta(),
		})
		const discoveryBody = await discovery.json()
		expect(discoveryBody.result?.instructions).toContain(
			'Never request destination URLs, credentials or raw payloads.',
		)

		const response = await rpc(fixture, token, 'tools/list', {
			_meta: modernMeta(),
		})
		expect(response.status).toBe(200)
		const body = await response.json()
		const tools = body.result.tools as Array<{
			name: string
			description: string
			annotations: Record<string, boolean>
			inputSchema: Record<string, unknown>
			outputSchema: Record<string, unknown>
		}>

		const integrationToolNames = tools
			.map((tool) => tool.name)
			.filter((name) => /integration|webhook|export|replay/i.test(name))
		expect(integrationToolNames).toEqual([
			'get_integrations',
			'get_integration_deliveries',
		])

		for (const name of integrationToolNames) {
			const tool = tools.find((entry) => entry.name === name)
			expect(tool?.annotations).toEqual(READ_TOOL_ANNOTATIONS)
			expect(tool?.inputSchema).toBeDefined()
			expect(tool?.outputSchema).toBeDefined()
		}
	})

	test('rejects missing integrations:read on modern and legacy requests before calling upstream', async () => {
		let upstreamCalls = 0
		const fixture = await createMcpAppFixture(async () => {
			upstreamCalls++
			return Response.json({ data: connectionsResponse, requestId: 'req-x' })
		})
		const token = await accessToken(fixture, 'workspace:read analytics:read')

		const calls = [
			{
				name: 'get_integrations',
				arguments: { view: 'connections', organizationId, projectId },
			},
			{
				name: 'get_integration_deliveries',
				arguments: {
					view: 'list',
					organizationId,
					projectId,
					from: timestamp,
					to: laterTimestamp,
				},
			},
		]

		for (const call of calls) {
			const modern = await rpc(
				fixture,
				token,
				'tools/call',
				{ ...call, _meta: modernMeta() },
				call.name,
			)
			expect(modern.status).toBe(403)
			const modernChallenge = modern.headers.get('www-authenticate') ?? ''
			expect(modernChallenge).toContain('insufficient_scope')
			expect(modernChallenge).toContain('integrations:read')

			const legacy = await legacyRpc(fixture, token, 'tools/call', call)
			expect(legacy.status).toBe(403)
			const legacyChallenge = legacy.headers.get('www-authenticate') ?? ''
			expect(legacyChallenge).toContain('insufficient_scope')
			expect(legacyChallenge).toContain('integrations:read')
		}

		expect(upstreamCalls).toBe(0)
	})

	test('allows integrations:read-only tokens through discovery while still gating workspace tools', async () => {
		const upstreamScopes: unknown[] = []
		const fixture = await createMcpAppFixture(async (request) => {
			const authHeader = request.headers.get('authorization') ?? ''
			const { payload } = await jwtVerify(
				authHeader.slice(7),
				fixture.internalPublicKey,
				{ issuer: 'appactor-mcp', audience: 'appactor-api' },
			)
			upstreamScopes.push(payload.scope)
			return Response.json({
				data: connectionsResponse,
				requestId: 'req-int-only',
			})
		})
		const token = await accessToken(fixture, 'integrations:read')

		const init = await legacyRpc(fixture, token, 'initialize', {
			protocolVersion: '2025-06-18',
			capabilities: {},
			clientInfo: { name: 'int-only-client', version: '1.0.0' },
		})
		expect(init.status).toBe(200)
		const initBody = await readJsonRpcBody(init)
		expect(initBody.result?.protocolVersion).toBe('2025-06-18')

		const list = await legacyRpc(fixture, token, 'tools/list', {})
		expect(list.status).toBe(200)
		const listBody = await readJsonRpcBody(list)
		expect(listBody.result?.tools).toHaveLength(35)

		const integrationsCall = await legacyRpc(fixture, token, 'tools/call', {
			name: 'get_integrations',
			arguments: { view: 'connections', organizationId, projectId },
		})
		expect(integrationsCall.status).toBe(200)
		const integrationsBody = await readJsonRpcBody(integrationsCall)
		expect(integrationsBody.result?.isError).toBeUndefined()
		expect(integrationsBody.result?.structuredContent).toEqual(
			connectionsResponse,
		)
		expect(upstreamScopes).toEqual(['integrations:read'])

		const callsBeforeWorkspace = upstreamScopes.length
		const workspaceCall = await legacyRpc(fixture, token, 'tools/call', {
			name: 'get_workspace',
			arguments: {},
		})
		const workspaceBody = await readJsonRpcBody(workspaceCall)
		expect(workspaceBody.result?.isError).toBe(true)
		expect(workspaceBody.result?.content?.[0]?.text).toContain('workspace:read')
		expect(upstreamScopes).toHaveLength(callsBeforeWorkspace)
	})

	test('keeps offline_access-only tokens blocked on discovery and tool calls', async () => {
		let upstreamCalls = 0
		const fixture = await createMcpAppFixture(async () => {
			upstreamCalls++
			return Response.json({ data: connectionsResponse, requestId: 'req-off' })
		})
		const token = await accessToken(fixture, 'offline_access')

		for (const [method, params] of [
			[
				'initialize',
				{
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 'offline-client', version: '1.0.0' },
				},
			],
			['tools/list', {}],
			['tools/call', { name: 'get_workspace', arguments: {} }],
		] as const) {
			const response = await legacyRpc(fixture, token, method, params)
			expect(response.status).toBe(403)
			const challenge = response.headers.get('www-authenticate') ?? ''
			expect(challenge).toContain('insufficient_scope')
			expect(challenge).toContain('workspace:read')
		}

		expect(upstreamCalls).toBe(0)
	})
})

describe('integration read tools request signing and routing', () => {
	const cases = [
		{
			tool: 'get_integrations',
			target: '/v1/internal/mcp/integrations',
			args: { view: 'connections', organizationId, projectId },
			expectedBody: {
				view: 'connections',
				organizationId,
				projectId,
				limit: 50,
			},
			payload: connectionsResponse,
			summaryFragment: '1 integration connection(s)',
		},
		{
			tool: 'get_integrations',
			target: '/v1/internal/mcp/integrations',
			args: { view: 'health', organizationId, projectId, connectionId },
			expectedBody: { view: 'health', organizationId, projectId, connectionId },
			payload: healthResponse,
			summaryFragment: 'health is unmeasured',
		},
		{
			tool: 'get_integration_deliveries',
			target: '/v1/internal/mcp/integration-deliveries',
			args: {
				view: 'list',
				organizationId,
				projectId,
				from: timestamp,
				to: laterTimestamp,
				status: 'accepted',
			},
			expectedBody: {
				view: 'list',
				organizationId,
				projectId,
				from: timestamp,
				to: laterTimestamp,
				status: 'accepted',
				limit: 50,
			},
			payload: deliveriesListResponse,
			summaryFragment: '1 delivery record(s)',
		},
		{
			tool: 'get_integration_deliveries',
			target: '/v1/internal/mcp/integration-deliveries',
			args: { view: 'detail', organizationId, projectId, executionId },
			expectedBody: { view: 'detail', organizationId, projectId, executionId },
			payload: deliveryDetailResponse,
			summaryFragment: '1 attempt(s), 1 routing decision(s)',
		},
	] as const

	for (const entry of cases) {
		test(`signs and executes ${entry.tool} (${entry.args.view})`, async () => {
			const capture: { request?: Request; body?: string } = {}
			const fixture = await createMcpAppFixture(
				captureApi(entry.payload, capture),
			)
			const token = await accessToken(fixture, 'integrations:read')
			const response = await rpc(
				fixture,
				token,
				'tools/call',
				{ name: entry.tool, arguments: entry.args, _meta: modernMeta() },
				entry.tool,
			)
			expect(response.status).toBe(200)
			const body = await response.json()
			expect(body.result.isError).toBeUndefined()
			expect(body.result.structuredContent).toEqual(entry.payload)
			expect(body.result.content[0].text).toContain(entry.summaryFragment)

			const authHeader = capture.request?.headers.get('authorization') ?? ''
			const { payload } = await jwtVerify(
				authHeader.slice(7),
				fixture.internalPublicKey,
				{ issuer: 'appactor-mcp', audience: 'appactor-api' },
			)
			expect(payload.tool).toBe(entry.tool)
			expect(payload.scope).toBe('integrations:read')
			expect(payload.method).toBe('POST')
			expect(payload.target).toBe(entry.target)
			expect(payload.body_sha256).toBe(await sha256Hex(capture.body))
			expect(JSON.parse(capture.body ?? '{}')).toEqual(entry.expectedBody)
		})
	}
})

describe('integration read tools redaction and safe error mapping', () => {
	test('recursively strips sensitive and unknown upstream fields from structuredContent', async () => {
		const pollutedConnections = {
			...connectionsResponse,
			extraTop: 'top-secret-field',
			data: {
				...connectionsResponse.data,
				items: [
					{
						...baseConnection,
						displayName: 'Leaked Name',
						maskedTargetUrl: 'https://hooks.example.com/***abc',
						statusReason: 'secret reason',
						config: { token: 'whsec_123' },
						customHeaderNames: ['X-Internal-Secret'],
						webhookSecret: 'whsec_live',
						bindings: [
							{
								...baseBinding,
								config: { endpoint: 'https://internal.example.com' },
								webhookSecret: 'binding-secret',
							},
						],
					},
				],
			},
		}

		const pollutedDetail = {
			...deliveryDetailResponse,
			data: {
				...deliveryDetailResponse.data,
				payloadText: '{"email":"alice@example.com"}',
				appUserId: 'app-user-123',
				userId: 'user-456',
				maskedTargetUrl: 'https://hooks.example.com/***xyz',
				webhookSecret: 'whsec_detail',
				attempts: [
					{
						...deliveryDetailResponse.data.attempts[0],
						attemptItemId: 'att-item-999',
						payloadText: 'attempt-body-secret',
					},
				],
				routingDecisions: [
					{
						...deliveryDetailResponse.data.routingDecisions[0],
						decisionKey: 'dec-key-999',
						userId: 'routing-user-secret',
					},
				],
				executionDecision: {
					...deliveryDetailResponse.data.executionDecision,
					resolutionNote: 'manual note secret',
					resolvedBy: 'admin@example.com',
				},
			},
		}

		const forbiddenMarkers = [
			'top-secret-field',
			'displayName',
			'Leaked Name',
			'maskedTargetUrl',
			'statusReason',
			'config',
			'customHeaderNames',
			'X-Internal-Secret',
			'webhookSecret',
			'whsec_',
			'payloadText',
			'alice@example.com',
			'appUserId',
			'app-user-123',
			'userId',
			'user-456',
			'resolutionNote',
			'manual note secret',
			'attemptItemId',
			'att-item-999',
			'decisionKey',
			'dec-key-999',
			'resolvedBy',
			'admin@example.com',
		]

		for (const [tool, args, polluted, expected] of [
			[
				'get_integrations',
				{ view: 'connections', organizationId, projectId },
				pollutedConnections,
				connectionsResponse,
			],
			[
				'get_integration_deliveries',
				{ view: 'detail', organizationId, projectId, executionId },
				pollutedDetail,
				deliveryDetailResponse,
			],
		] as const) {
			const fixture = await createMcpAppFixture(captureApi(polluted))
			const token = await accessToken(fixture, 'integrations:read')
			const response = await rpc(
				fixture,
				token,
				'tools/call',
				{ name: tool, arguments: args, _meta: modernMeta() },
				tool,
			)
			expect(response.status).toBe(200)
			const body = await response.json()
			expect(body.result.isError).toBeUndefined()
			expect(body.result.structuredContent).toEqual(expected)
			expect(JSON.parse(body.result.content[1].text)).toEqual(expected)
			const serialized = JSON.stringify(body.result.structuredContent)
			for (const marker of forbiddenMarkers) {
				expect(serialized).not.toContain(marker)
				expect(body.result.content[1].text).not.toContain(marker)
			}
		}
	})

	test('strips upstream error.message and error.details while preserving safe status/code/requestId and 429 retry hint', async () => {
		const fixture = await createMcpAppFixture(async () =>
			Response.json(
				{
					error: {
						code: 'RATE_LIMITED',
						message:
							'Failed calling https://secret.example.com?token=whsec_999',
						details: { webhookSecret: 'whsec_999', payloadText: 'private' },
					},
					requestId: 'req-rate-429',
				},
				{ status: 429, headers: { 'retry-after': '17' } },
			),
		)
		const token = await accessToken(fixture, 'integrations:read')
		const response = await rpc(
			fixture,
			token,
			'tools/call',
			{
				name: 'get_integrations',
				arguments: { view: 'connections', organizationId, projectId },
				_meta: modernMeta(),
			},
			'get_integrations',
		)
		const body = await response.json()
		const text = body.result.content[0].text as string
		expect(body.result.isError).toBe(true)
		expect(text).toContain('Rate limit reached for integration reads.')
		expect(text).toContain('RATE_LIMITED')
		expect(text).toContain('req-rate-429')
		expect(text).toContain('429')
		expect(text).toContain('Wait 17 second(s)')
		expect(text).not.toContain('secret.example.com')
		expect(text).not.toContain('whsec_999')
		expect(text).not.toContain('private')
		expect(text).not.toContain('details')
	})

	test('sanitizes arbitrary error codes and requestIds on upstream errors', async () => {
		const fixture = await createMcpAppFixture(async () =>
			Response.json(
				{
					error: {
						code: 'https://secret.example.com/leak',
						message: 'raw secret message',
						details: { leaked: true },
					},
					requestId: 'bad request id with secret',
				},
				{ status: 403 },
			),
		)
		const token = await accessToken(fixture, 'integrations:read')
		const response = await rpc(
			fixture,
			token,
			'tools/call',
			{
				name: 'get_integration_deliveries',
				arguments: { view: 'detail', organizationId, projectId, executionId },
				_meta: modernMeta(),
			},
			'get_integration_deliveries',
		)
		const body = await response.json()
		const text = body.result.content[0].text as string
		expect(body.result.isError).toBe(true)
		expect(text).toContain(
			'You do not have permission to read integrations for this project.',
		)
		expect(text).toContain('"status":403')
		expect(text).not.toContain('secret.example.com')
		expect(text).not.toContain('raw secret message')
		expect(text).not.toContain('bad request id')
		expect(text).not.toContain('leaked')
	})
})

describe('integration contracts and view validation', () => {
	test('enforces the 30-day delivery query window and strict executionId checks', () => {
		const from = '2026-11-23T00:00:00.000Z'
		const exactly30d = new Date(
			Date.parse(from) + MAX_DELIVERY_WINDOW_MS,
		).toISOString()
		const over30d = new Date(
			Date.parse(from) + MAX_DELIVERY_WINDOW_MS + 1,
		).toISOString()

		expect(
			IntegrationDeliveriesRequestSchema.parse({
				view: 'list',
				organizationId,
				projectId,
				from,
				to: exactly30d,
			}),
		).toMatchObject({ view: 'list', from, to: exactly30d, limit: 50 })

		expect(() =>
			IntegrationDeliveriesRequestSchema.parse({
				view: 'list',
				organizationId,
				projectId,
				from,
				to: over30d,
			}),
		).toThrow()

		for (const badTo of [from, '2026-11-22T23:59:59.999Z']) {
			expect(() =>
				IntegrationDeliveriesRequestSchema.parse({
					view: 'list',
					organizationId,
					projectId,
					from,
					to: badTo,
				}),
			).toThrow()
		}

		for (const badExecId of ['exec abc', 'exec\nabc', 'exec\x00abc']) {
			expect(() =>
				IntegrationDeliveriesRequestSchema.parse({
					view: 'detail',
					organizationId,
					projectId,
					executionId: badExecId,
				}),
			).toThrow()
		}

		expect(() =>
			IntegrationsRequestSchema.parse({
				view: 'connections',
				organizationId,
				projectId,
				includeSecrets: true,
			}),
		).toThrow()
	})

	test('accepts ISO-8601 timestamps without seconds while rejecting naive or invalid dates', () => {
		for (const [from, to] of [
			['2026-12-01T00:00Z', '2026-12-02T00:00Z'],
			['2026-12-01T03:00+03:00', '2026-12-02T03:00+03:00'],
		] as const) {
			expect(
				IntegrationDeliveriesRequestSchema.parse({
					view: 'list',
					organizationId,
					projectId,
					from,
					to,
				}),
			).toMatchObject({ view: 'list', from, to })
		}

		for (const [from, to] of [
			['2026-12-01T00:00', '2026-12-02T00:00'],
			['2026-02-30T00:00Z', '2026-03-01T00:00Z'],
			['2026-12-01T00:00+24:00', '2026-12-02T00:00Z'],
		] as const) {
			expect(() =>
				IntegrationDeliveriesRequestSchema.parse({
					view: 'list',
					organizationId,
					projectId,
					from,
					to,
				}),
			).toThrow()
		}
	})

	test('rejects mismatched response view shapes in schemas and client calls', async () => {
		expect(() =>
			IntegrationsResponseSchema.parse({
				view: 'connections',
				data: healthResponse.data,
				generatedAt: timestamp,
			}),
		).toThrow()

		expect(() =>
			IntegrationDeliveriesResponseSchema.parse({
				view: 'list',
				data: deliveryDetailResponse.data,
				generatedAt: timestamp,
			}),
		).toThrow()

		const fixture = await createMcpAppFixture(captureApi(healthResponse))
		const token = await accessToken(fixture, 'integrations:read')
		const response = await rpc(
			fixture,
			token,
			'tools/call',
			{
				name: 'get_integrations',
				arguments: { view: 'connections', organizationId, projectId },
				_meta: modernMeta(),
			},
			'get_integrations',
		)
		const body = await response.json()
		expect(body.result.isError).toBe(true)
		expect(body.result.content[0].text).toContain('UPSTREAM_CONTRACT_INVALID')

		const deliveryFixture = await createMcpAppFixture(
			captureApi(deliveryDetailResponse),
		)
		const deliveryToken = await accessToken(
			deliveryFixture,
			'integrations:read',
		)
		const deliveryResponse = await rpc(
			deliveryFixture,
			deliveryToken,
			'tools/call',
			{
				name: 'get_integration_deliveries',
				arguments: {
					view: 'list',
					organizationId,
					projectId,
					from: timestamp,
					to: laterTimestamp,
				},
				_meta: modernMeta(),
			},
			'get_integration_deliveries',
		)
		const deliveryBody = await deliveryResponse.json()
		expect(deliveryBody.result.isError).toBe(true)
		expect(deliveryBody.result.content[0].text).toContain(
			'UPSTREAM_CONTRACT_INVALID',
		)
	})
})
