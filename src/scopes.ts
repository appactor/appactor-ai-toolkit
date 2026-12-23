export const MCP_SCOPES = [
	'workspace:read',
	'analytics:read',
	'catalog:read',
	'catalog:write',
	'workspace:write',
	'workspace:delete',
	'subscribers:read',
	'config:read',
	'config:write',
	'audit:read',
	// Split off workspace:write for the same reason workspace:delete was: prefer_grant_full hands
	// customer money back and a granted refund cannot be reversed, so folding it into a scope every
	// connection already holds would have handed that power to all of them on deploy day with no
	// re-consent. The in-tool confirmation is enforced by a model; requirePrincipal is not.
	'refunds:read',
	'refunds:write',
	'integrations:read',
] as const

export type McpScope = (typeof MCP_SCOPES)[number]

/**
 * Advertised alongside the tool scopes but never required by a tool: a client
 * reads `scopes_supported` to decide what to ask for, and Better Auth mints a
 * refresh token only when `offline_access` is among the scopes it was asked
 * for. Leaving it out is why a connection stopped working an hour after it was
 * approved and had to be approved again in a browser.
 *
 * `integrations:read` is advertised here so clients that do not implement
 * runtime 403 `insufficient_scope` step-up can surface the auth server's
 * unchecked opt-in Integrations toggle during connection. Leaving that toggle
 * unchecked strips `integrations:read` before consent is minted, and
 * `get_integrations` / `get_integration_deliveries` still issue 403 step-up
 * challenges when the scope is absent.
 */
export const OAUTH_SCOPES_ADVERTISED = [
	...MCP_SCOPES,
	'offline_access',
] as const

export const TOOL_SCOPES: Record<string, McpScope> = {
	get_workspace: 'workspace:read',
	get_app_setup: 'workspace:read',
	query_analytics: 'analytics:read',
	get_catalog: 'catalog:read',
	get_subscriber: 'subscribers:read',
	get_config: 'config:read',
	get_audit_log: 'audit:read',
	manage_remote_config: 'config:write',
	manage_experiments: 'config:write',
	manage_products: 'catalog:write',
	manage_entitlements: 'catalog:write',
	manage_offerings: 'catalog:write',
	manage_packages: 'catalog:write',
	create_project: 'workspace:write',
	create_app: 'workspace:write',
	update_app: 'workspace:write',
	get_refund_saver: 'refunds:read',
	manage_refund_saver: 'refunds:write',
	delete_project: 'workspace:delete',
	delete_app: 'workspace:delete',
	get_apple_ads_accounts: 'workspace:read',
	get_apple_ads_apps: 'workspace:read',
	get_apple_ads_reports: 'analytics:read',
	get_apple_ads_campaigns: 'workspace:read',
	manage_apple_ads_campaigns: 'workspace:write',
	// Apple cascades a campaign delete and restores nothing, so it sits with delete_project behind the
	// scope a connection has to be granted on purpose, not with the writes every connection holds.
	delete_apple_ads_campaign: 'workspace:delete',
	get_apple_ads_adgroups: 'workspace:read',
	manage_apple_ads_adgroups: 'workspace:write',
	delete_apple_ads_adgroup: 'workspace:delete',
	get_apple_ads_keywords: 'workspace:read',
	manage_apple_ads_keywords: 'workspace:write',
	get_apple_ads_negative_keywords: 'workspace:read',
	manage_apple_ads_negative_keywords: 'workspace:write',
	get_integrations: 'integrations:read',
	get_integration_deliveries: 'integrations:read',
}

const TOOL_SCOPE_MAP = new Map<string, McpScope>(Object.entries(TOOL_SCOPES))

export const MCP_SCOPE_SET: ReadonlySet<string> = new Set(MCP_SCOPES)

export function hasAnyMcpToolScope(scopes: Iterable<string>): boolean {
	for (const scope of scopes) {
		if (MCP_SCOPE_SET.has(scope)) return true
	}
	return false
}

export function requiredScopeForRequest(request: Request): McpScope | null {
	const tool = request.headers.get('mcp-name')
	if (!tool) return null
	return TOOL_SCOPE_MAP.get(tool) ?? null
}
