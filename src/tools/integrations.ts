import {
	type AuthInfo,
	type McpServer,
	requireScopes,
} from '@modelcontextprotocol/server'
import { type AppActorApiClient, AppActorApiError } from '../appactor-api'
import {
	IntegrationDeliveriesRequestSchema,
	type IntegrationDeliveriesResponse,
	IntegrationDeliveriesResponseSchema,
	IntegrationsRequestSchema,
	type IntegrationsResponse,
	IntegrationsResponseSchema,
} from '../contracts/integrations'
import {
	READ_TOOL_ANNOTATIONS,
	errorResult,
	requirePrincipal,
	successResult,
} from '../tool-runtime'

const SAFE_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/
const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

const SAFE_MESSAGE_BY_CODE: Readonly<Record<string, string>> = {
	UPSTREAM_CONTRACT_INVALID:
		'AppActor API returned an invalid response contract.',
	UPSTREAM_TIMEOUT: 'AppActor API request timed out.',
	UPSTREAM_UNAVAILABLE: 'AppActor API could not be reached.',
	TOOL_BUSY: 'Tool capacity reached. Retry after a short delay.',
	TOOL_TIMEOUT: 'Integration read timed out. Retry after a short delay.',
}

const SAFE_MESSAGE_BY_STATUS: Readonly<Record<number, string>> = {
	400: 'Invalid integration request parameters.',
	401: 'Authentication is required to read integrations.',
	403: 'You do not have permission to read integrations for this project.',
	404: 'The requested integration resource was not found.',
	429: 'Rate limit reached for integration reads.',
	502: 'AppActor API returned an invalid or unavailable response.',
	503: 'Integration read service is temporarily unavailable.',
	504: 'Integration read request timed out.',
}

function integrationErrorResult(error: unknown) {
	if (error instanceof AppActorApiError) {
		const safeCode =
			error.code && SAFE_ERROR_CODE_PATTERN.test(error.code)
				? error.code
				: undefined
		const safeRequestId =
			error.requestId && SAFE_REQUEST_ID_PATTERN.test(error.requestId)
				? error.requestId
				: undefined
		const safeMessage =
			(safeCode ? SAFE_MESSAGE_BY_CODE[safeCode] : undefined) ??
			SAFE_MESSAGE_BY_STATUS[error.status] ??
			'Integration read failed.'
		return errorResult(
			new AppActorApiError(
				safeMessage,
				error.status,
				safeCode,
				safeRequestId,
				error.retryAfterSeconds,
			),
		)
	}
	if (error instanceof Error) {
		if (error.message === 'Authenticated user is missing.')
			return errorResult(new Error('Authenticated user is missing.'))
		if (error.message === 'This tool requires the integrations:read scope.')
			return errorResult(
				new Error('This tool requires the integrations:read scope.'),
			)
	}
	return errorResult(new Error('Integration read failed.'))
}

function integrationsSummary(projectId: string, result: IntegrationsResponse) {
	if (result.view === 'connections' && 'items' in result.data) {
		const more = result.data.pagination.hasMore
			? ' More connections are available.'
			: ''
		return `${result.data.items.length} integration connection(s) for project ${projectId}.${more}`
	}
	if (result.view === 'health' && 'connectionId' in result.data) {
		return `Connection ${result.data.connectionId} health is ${result.data.healthStatus} (telemetry: ${result.data.telemetry.status}, deferred: ${result.data.backlog.deferredCount}).`
	}
	return `Integration metadata for project ${projectId}.`
}

function deliveriesSummary(
	projectId: string,
	result: IntegrationDeliveriesResponse,
) {
	if (result.view === 'list' && 'items' in result.data) {
		const more = result.data.pagination.hasMore
			? ' More deliveries are available.'
			: ''
		return `${result.data.items.length} delivery record(s) for project ${projectId}.${more}`
	}
	if (result.view === 'detail' && 'executionId' in result.data) {
		return `Execution ${result.data.executionId} status is ${result.data.status} (${result.data.attempts.length} attempt(s), ${result.data.routingDecisions.length} routing decision(s)).`
	}
	return `Integration delivery metadata for project ${projectId}.`
}

export function registerIntegrationReadTools(
	server: McpServer,
	api: AppActorApiClient,
	authInfo?: AuthInfo,
) {
	const integrationsScopeChallenge = requireScopes('integrations:read')

	server.registerTool(
		'get_integrations',
		{
			title: 'Read AppActor Integrations',
			description:
				"List integration connections and bindings or read one connection's 24-hour delivery health for a selected project. Unmeasured health does not indicate success. Export publication is outside this view. Requires integrations:read and project integrations.read permission.",
			inputSchema: IntegrationsRequestSchema,
			outputSchema: IntegrationsResponseSchema,
			annotations: READ_TOOL_ANNOTATIONS,
			scopeChallenge: integrationsScopeChallenge,
		},
		async (request) => {
			try {
				const principal = requirePrincipal(authInfo, 'integrations:read')
				const result = await api.getIntegrations(
					{ ...principal, tool: 'get_integrations' },
					request,
				)
				return successResult(
					result,
					integrationsSummary(request.projectId, result),
				)
			} catch (error) {
				return integrationErrorResult(error)
			}
		},
	)

	server.registerTool(
		'get_integration_deliveries',
		{
			title: 'Read AppActor Integration Deliveries',
			description:
				"List delivery statuses and reason codes for a selected project within a required time window of up to 30 days, or inspect one execution's attempts and decisions by executionId. Use nextCursor with unchanged filters. No payloads, secrets or replay.",
			inputSchema: IntegrationDeliveriesRequestSchema,
			outputSchema: IntegrationDeliveriesResponseSchema,
			annotations: READ_TOOL_ANNOTATIONS,
			scopeChallenge: integrationsScopeChallenge,
		},
		async (request) => {
			try {
				const principal = requirePrincipal(authInfo, 'integrations:read')
				const result = await api.getIntegrationDeliveries(
					{ ...principal, tool: 'get_integration_deliveries' },
					request,
				)
				return successResult(
					result,
					deliveriesSummary(request.projectId, result),
				)
			} catch (error) {
				return integrationErrorResult(error)
			}
		},
	)
}
