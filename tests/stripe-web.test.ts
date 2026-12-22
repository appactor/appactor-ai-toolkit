import { afterEach, describe, expect, test } from 'bun:test'
import { AnalyticsRequestSchema, AppSetupSchema } from '../src/contracts'
import {
	CreateAppRequestSchema,
	ManageProductsRequestSchema,
} from '../src/contracts/write'
import {
	CreateAppResponseSchema,
	ManageProductsResponseSchema,
} from '../src/contracts/write-responses'
import {
	createMcpAppFixture,
	issueAccessToken,
	mcpRpc,
	modernMeta,
	stopTestServers,
} from './helpers/mcp-app-fixture'
import {
	app,
	appSetup,
	ids,
	product,
	succeeded,
	timestamp,
	updateOutcome,
} from './helpers/write-response-fixtures'

afterEach(stopTestServers)

const organizationId = ids.organization
const projectId = ids.project
const appId = ids.secondary
const productId = ids.resource
const write = { organizationId, idempotencyKey: 'web-write-1' }
const webApp = { ...app, id: appId, platform: 'web', bundleId: null }
const stripe = { stripePriceId: 'price_A1', stripeEnvironment: 'sandbox' }
const entry = {
	storeProductId: 'prod_monthly',
	productType: 'subscription',
	displayName: 'Monthly',
	...stripe,
}
const row = { ...product, ...entry, storeState: 'ACTIVE' }

// Exercise the SDK, handler and API client together. Capture the request
// outside the fetcher so a failed assertion cannot become an upstream error.
async function call(
	name: string,
	args: Record<string, unknown>,
	target: string,
	data: unknown,
) {
	const requests: Request[] = []
	const fixture = await createMcpAppFixture(async (request) => {
		requests.push(request)
		return Response.json({ data, requestId: 'req-web' })
	})
	const token = await issueAccessToken(
		fixture,
		'workspace:read workspace:write catalog:read catalog:write analytics:read',
	)
	const response = await mcpRpc(
		fixture,
		token,
		'tools/call',
		{ name, arguments: args, _meta: modernMeta() },
		name,
	)
	const body = await response.json()
	expect(body.result?.isError).not.toBe(true)
	expect(requests).toHaveLength(1)
	const [request] = requests
	expect(request.url).toBe(`https://api.example.com/v1/internal/mcp/${target}`)
	if (target.includes('?')) {
		expect(request.method).toBe('GET')
	} else {
		expect(request.method).toBe('POST')
		expect(await request.json()).toEqual(args)
	}
	return body.result.structuredContent
}

test('tools/list advertises web and Stripe fields to MCP clients', async () => {
	const fixture = await createMcpAppFixture()
	const token = await issueAccessToken(fixture, 'workspace:read')
	const response = await mcpRpc(fixture, token, 'tools/list', {
		_meta: modernMeta(),
	})
	const { result } = await response.json()
	const tools = result.tools as Array<{
		name: string
		inputSchema: unknown
		outputSchema: unknown
	}>
	for (const [name, input, output] of [
		['create_app', 'web', 'web'],
		['manage_products', 'stripePriceId', 'stripeEnvironment'],
		['get_subscriber', 'web', 'web_utm'],
		['get_workspace', 'appCursor', 'stripeConnections'],
		['get_app_setup', 'appId', 'stripeOauthAvailable'],
	]) {
		const tool = tools.find((item) => item.name === name)
		expect(JSON.stringify(tool?.inputSchema)).toContain(`"${input}"`)
		expect(JSON.stringify(tool?.outputSchema)).toContain(`"${output}"`)
	}
	for (const [name, field] of [
		['query_analytics', 'stripe'],
		['get_config', 'web'],
		['manage_remote_config', 'web'],
		['manage_experiments', 'web'],
	]) {
		const tool = tools.find((item) => item.name === name)
		expect(JSON.stringify(tool?.inputSchema)).toContain(`"${field}"`)
	}
})

describe('web workspace', () => {
	const create = { ...write, projectId, name: webApp.name, platform: 'web' }
	const connection = {
		status: 'active',
		stripeAccountId: 'acct_A1',
		stripeAuthMode: 'oauth',
		webhookSecretConfigured: true,
		webhookUrl: 'https://api.example.com/v1/webhooks/stripe/[redacted]',
	}
	const setup = {
		stripeConnections: { production: null, sandbox: connection },
		stripeOauthAvailable: { production: false, sandbox: true },
	}

	test('creates and renames a web app without native settings or a public key', async () => {
		const created = succeeded('create', { app: webApp, publicApiKey: null })
		expect(await call('create_app', create, 'apps', created)).toEqual(created)
		const updated = succeeded('update', {
			...updateOutcome().result,
			app: { ...webApp, name: 'Shop' },
		})
		expect(
			await call(
				'update_app',
				{ ...write, appId, name: 'Shop' },
				'apps/update',
				updated,
			),
		).toEqual(updated)
		for (const field of ['bundleId', 'packageName', 'credentialName']) {
			expect(() =>
				CreateAppRequestSchema.parse({ ...create, [field]: 'native' }),
			).toThrow()
		}
	})

	test.each([
		['ios', 'bundleId', 'apple'],
		['android', 'packageName', 'google'],
	])(
		'keeps %s identifiers, credentials and store filters',
		(platform, field, store) => {
			const native = { ...create, platform, credentialName: 'Store' }
			expect(() => CreateAppRequestSchema.parse(native)).toThrow()
			const identifier = { [field]: 'com.example.app' }
			const args = { ...native, ...identifier }
			expect(CreateAppRequestSchema.parse(args)).toMatchObject(args)
			const result = { app: { ...webApp, platform, ...identifier } }
			expect(() =>
				CreateAppResponseSchema.parse(
					succeeded('create', { ...result, publicApiKey: null }),
				),
			).toThrow()
			expect(
				CreateAppResponseSchema.parse(
					succeeded('create', { ...result, publicApiKey: 'pk_app' }),
				),
			).toMatchObject({ result })
			expect(
				AnalyticsRequestSchema.parse({
					organizationId,
					kind: 'revenue',
					metric: 'sales',
					platform,
					filters: { store },
				}),
			).toMatchObject({ platform, filters: { store } })
		},
	)

	test('workspace and app setup preserve sanitized per-environment status only', async () => {
		const upstream = {
			...setup,
			stripeConnections: {
				production: null,
				sandbox: {
					...connection,
					credentialId: 'private',
					webhookToken: 'private',
				},
			},
			stripeApiKey: 'private',
		}
		const workspace = await call(
			'get_workspace',
			{ organizationId, appCursor: 'a+b', appLimit: 2 },
			`workspace?organizationId=${organizationId}&appCursor=a%2Bb&appLimit=2`,
			{
				organizations: [],
				selectedOrganization: null,
				projects: [],
				apps: [
					{ ...app, appleConnection: null },
					{ ...webApp, appleConnection: null, ...upstream },
				],
				appsPagination: null,
			},
		)
		expect(workspace.apps[0]).not.toHaveProperty('stripeConnections')
		expect(workspace.apps[1]).toMatchObject(setup)
		const base = appSetup(null)
		const detail = await call(
			'get_app_setup',
			{ organizationId, appId },
			`apps/${appId}/setup?organizationId=${organizationId}`,
			{
				...base,
				app: { ...webApp, publicApiKey: null },
				connections: { ...base.connections, ...upstream },
			},
		)
		expect(detail.connections).toEqual({ ...base.connections, ...setup })
		expect(JSON.stringify([workspace, detail])).not.toContain('private')
		const raw = {
			...connection,
			webhookUrl: 'https://api.example.com/v1/webhooks/stripe/private',
		}
		expect(() =>
			AppSetupSchema.parse({
				...detail,
				connections: {
					...detail.connections,
					stripeConnections: { production: raw, sandbox: null },
				},
			}),
		).toThrow()
	})
})

describe('Stripe catalog', () => {
	const discover = { organizationId, appId, action: 'discover' }
	const create = { ...write, action: 'create', appId, ...entry }
	const update = { ...write, action: 'update', productId, ...stripe }
	const fallback = { ...entry, stripePriceId: null }
	const bulk = { ...write, action: 'import', appId, products: [fallback] }

	test.each([undefined, 'production', 'sandbox'])(
		'discovers %s without changing the requested environment',
		async (environment) => {
			const args = environment ? { ...discover, environment } : discover
			const data = {
				status: 'discovered',
				platform: 'web',
				products: [entry, fallback].map((item) => ({
					...item,
					stripeEnvironment: environment ?? 'production',
				})),
			}
			expect(await call('manage_products', args, 'products', data)).toEqual(
				data,
			)
			expect(
				ManageProductsRequestSchema.parse({ ...bulk, products: data.products }),
			).toMatchObject({ products: data.products })
		},
	)

	test('retains Stripe identity on every product write and catalog reads', async () => {
		const classify = {
			...update,
			action: 'classify',
			productType: 'subscription',
		}
		for (const args of [create, update, classify, bulk]) {
			const data = succeeded(
				args.action,
				args.action === 'import'
					? {
							total: 1,
							imported: 1,
							products: [{ ...row, stripePriceId: null }],
						}
					: { product: row },
			)
			expect(await call('manage_products', args, 'products', data)).toEqual(
				data,
			)
		}
		const payload = { view: 'product', data: row, generatedAt: timestamp }
		expect(
			await call(
				'get_catalog',
				{ organizationId, projectId, productId, view: 'product' },
				'catalog',
				payload,
			),
		).toEqual(payload)
	})

	test('requires stripeEnvironment for every Stripe price on create and import', () => {
		const { stripeEnvironment: _environment, ...unscoped } = entry
		expect(() =>
			ManageProductsRequestSchema.parse({
				...write,
				action: 'create',
				appId,
				...unscoped,
			}),
		).toThrow('stripeEnvironment')
		expect(() =>
			ManageProductsRequestSchema.parse({
				...bulk,
				products: [entry, unscoped],
			}),
		).toThrow('stripeEnvironment')
	})

	test('rejects misplaced environments, invalid prices, secrets and unscoped null prices', () => {
		for (const invalid of [
			{ ...discover, environment: 'test' },
			{ ...discover, stripeEnvironment: 'sandbox' },
			{ ...create, environment: 'production' },
			{ ...create, stripePriceId: null },
			{ ...create, stripePriceId: 'invalid' },
			{ ...create, stripeApiKey: 'private' },
			{ ...update, stripePriceId: null },
			{ ...update, stripeEnvironment: 'test' },
			{ ...update, action: 'classify' },
			{ ...bulk, products: [{ ...fallback, stripeEnvironment: undefined }] },
			{ ...bulk, products: [{ ...entry, stripePriceId: 'invalid' }] },
		]) {
			expect(ManageProductsRequestSchema.safeParse(invalid).success).toBe(false)
		}
		expect(() =>
			ManageProductsResponseSchema.parse(
				succeeded('update', { product: { ...row, stripeApiKey: 'private' } }),
			),
		).toThrow()
	})
})

test.each(['overview', 'transactions'])(
	'analytics rejects unsupported filters on %s',
	(kind) => {
		const filters = { platform: 'web', store: 'stripe' }
		expect(() =>
			AnalyticsRequestSchema.parse({ organizationId, kind, filters }),
		).toThrow('filters')
	},
)

test('analytics scopes web traffic and preserves Stripe cohort and attribution data', async () => {
	const scope = { organizationId, platform: 'web', environment: 'sandbox' }
	const filters = { store: 'stripe', platform: 'web' }
	const args = {
		...scope,
		kind: 'revenue',
		metric: 'cohort_refunds',
		filters,
		windowDays: 28,
	}
	const result = {
		kind: args.kind,
		data: { store: 'stripe', adNetwork: 'web_utm' },
		generatedAt: timestamp,
	}
	expect(await call('query_analytics', args, 'analytics', result)).toEqual(
		result,
	)
	for (const kind of ['transactions', 'overview']) {
		expect(AnalyticsRequestSchema.parse({ ...scope, kind })).toMatchObject(
			scope,
		)
	}
	for (const metric of [
		{ kind: 'revenue', metric: 'sales' },
		{ kind: 'trials', metric: 'new_trials' },
		{ kind: 'users', metric: 'new_to_paid' },
	]) {
		const request = { organizationId, ...metric, filters }
		expect(AnalyticsRequestSchema.parse(request)).toMatchObject(request)
		expect(() =>
			AnalyticsRequestSchema.parse({ ...request, platform: 'ios' }),
		).toThrow('platform and filters.platform must agree')
	}
})
