import { z } from 'zod'

const IdSchema = z.uuid()
const TimestampSchema = z.iso.datetime({ offset: true })
// Matches API Zod 3.25.76 `z.string().datetime({ offset: true })`, which allows
// omitting `:SS`, while also enforcing strict `[+-]HH:MM` offset bounds and a
// valid Gregorian calendar date.
const TIMESTAMP_INPUT_PATTERN =
	/^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

function isValidCalendarTimestamp(value: string): boolean {
	const match = TIMESTAMP_INPUT_PATTERN.exec(value)
	if (!match) return false
	const year = Number(match[1])
	const month = Number(match[2])
	const day = Number(match[3])
	const date = new Date(0)
	date.setUTCFullYear(year, month - 1, day)
	return (
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day
	)
}

const TimestampInputSchema = z
	.string()
	.regex(TIMESTAMP_INPUT_PATTERN, {
		message: 'Expected an ISO-8601 timestamp with timezone offset.',
	})
	.refine(isValidCalendarTimestamp, {
		message: 'Expected a valid calendar date.',
	})
const NonNegIntSchema = z
	.number()
	.int()
	.nonnegative()
	.max(Number.MAX_SAFE_INTEGER)
const HttpStatusSchema = z.number().int().min(100).max(599)
const ConnectionStatusSchema = z.enum(['active', 'paused', 'suspended'])
const EnvironmentSchema = z.enum(['production', 'sandbox'])
const AcceptanceLevelSchema = z.enum(['transport', 'queued', 'confirmed'])
const DeliveryStatusSchema = z.enum([
	'deferred',
	'transient_fail',
	'ambiguous',
	'blocked',
	'canceled',
	'expired',
	'permanent_fail',
	'accepted',
])
const ReasonCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,79}$/)
const ConnectorOrOperationKeySchema = z
	.string()
	.regex(/^[a-z][a-z0-9_-]{0,63}$/)
const ExecutionIdSchema = z.string().regex(/^exec_[0-9a-f]{64}$/)
const DeliveryIdSchema = z.string().regex(/^del_[0-9a-f]{64}$/)
const EventIdSchema = z.string().regex(/^evt_(?:ping_)?[0-9a-f]{64}$/)
const PaginationInput = {
	limit: z.number().int().min(1).max(100).default(50),
	cursor: z.string().min(1).max(2048).optional(),
}
const PaginationOutputSchema = z.object({
	limit: z.number().int().min(1).max(100),
	hasMore: z.boolean(),
	nextCursor: z.string().min(1).max(2048).nullable(),
})

export const MAX_DELIVERY_WINDOW_MS = 30 * 86_400_000

const ExecutionIdInputSchema = z
	.string()
	.min(1)
	.max(256)
	.refine(
		(value) => {
			for (let i = 0; i < value.length; i++) {
				const code = value.charCodeAt(i)
				if (code <= 0x20 || code === 0x7f) return false
			}
			return !/\s/.test(value)
		},
		{
			message: 'executionId must not contain whitespace or control characters.',
		},
	)

export const IntegrationsRequestSchema = z.discriminatedUnion('view', [
	z
		.object({
			view: z.literal('connections'),
			organizationId: IdSchema,
			projectId: IdSchema,
			...PaginationInput,
		})
		.strict(),
	z
		.object({
			view: z.literal('health'),
			organizationId: IdSchema,
			projectId: IdSchema,
			connectionId: IdSchema,
		})
		.strict(),
])

export type IntegrationsRequest = z.infer<typeof IntegrationsRequestSchema>

export const IntegrationDeliveriesRequestSchema = z
	.discriminatedUnion('view', [
		z
			.object({
				view: z.literal('list'),
				organizationId: IdSchema,
				projectId: IdSchema,
				from: TimestampInputSchema,
				to: TimestampInputSchema,
				connectionId: IdSchema.optional(),
				bindingId: IdSchema.optional(),
				status: DeliveryStatusSchema.optional(),
				eventType: z.string().min(1).max(80).optional(),
				...PaginationInput,
			})
			.strict(),
		z
			.object({
				view: z.literal('detail'),
				organizationId: IdSchema,
				projectId: IdSchema,
				executionId: ExecutionIdInputSchema,
			})
			.strict(),
	])
	.superRefine((value, ctx) => {
		if (value.view !== 'list') return
		const fromMs = Date.parse(value.from)
		const toMs = Date.parse(value.to)
		if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
			ctx.addIssue({
				code: 'custom',
				path: ['to'],
				message: '`from` must be earlier than `to`.',
			})
			return
		}
		if (toMs - fromMs > MAX_DELIVERY_WINDOW_MS) {
			ctx.addIssue({
				code: 'custom',
				path: ['to'],
				message: 'Delivery query window must not exceed 30 days.',
			})
		}
	})

export type IntegrationDeliveriesRequest = z.infer<
	typeof IntegrationDeliveriesRequestSchema
>

// Plain (non-strict) objects on responses: Zod recursively strips unknown keys
// so unexpected or sensitive upstream fields cannot leak to MCP clients.
export const IntegrationBindingSchema = z.object({
	id: IdSchema,
	appId: IdSchema.nullable(),
	environment: EnvironmentSchema,
	status: ConnectionStatusSchema,
	operationKey: ConnectorOrOperationKeySchema,
})

export const IntegrationConnectionSchema = z.object({
	id: IdSchema,
	projectId: IdSchema,
	connectorId: ConnectorOrOperationKeySchema,
	status: ConnectionStatusSchema,
	createdAt: TimestampSchema,
	updatedAt: TimestampSchema,
	bindings: z.array(IntegrationBindingSchema),
})

export const IntegrationConnectionsPageSchema = z.object({
	items: z.array(IntegrationConnectionSchema),
	pagination: PaginationOutputSchema,
})

export const IntegrationHealthSchema = z.object({
	connectionId: IdSchema,
	projectId: IdSchema,
	connectionStatus: ConnectionStatusSchema,
	healthStatus: z.enum([
		'suspended',
		'paused',
		'degraded',
		'unmeasured',
		'healthy',
	]),
	windowHours: z.literal(24),
	measuredAt: TimestampSchema,
	circuit: z.object({
		status: z.enum(['open', 'not_observed']),
		deferredCount: NonNegIntSchema,
		openBindingIds: z.array(IdSchema),
	}),
	backlog: z.object({
		deferredCount: NonNegIntSchema,
		oldestDeferredAgeSeconds: NonNegIntSchema.nullable(),
		resultPendingCount: NonNegIntSchema,
	}),
	decisions: z.object({
		openAmbiguousCount: NonNegIntSchema,
		openPermanentFailCount: NonNegIntSchema,
		openExpiredCount: NonNegIntSchema,
	}),
	telemetry: z.object({
		status: z.enum(['measured', 'no_traffic', 'unavailable']),
		lastAcceptedAt: TimestampSchema.nullable(),
		lastAttemptAt: TimestampSchema.nullable(),
		accepted24h: NonNegIntSchema.nullable(),
		failed24h: NonNegIntSchema.nullable(),
		ambiguous24h: NonNegIntSchema.nullable(),
		dataFreshnessLagSeconds: NonNegIntSchema.nullable(),
	}),
	bindings: z.array(
		z.object({
			id: IdSchema,
			status: ConnectionStatusSchema,
			environment: EnvironmentSchema,
			operationKey: ConnectorOrOperationKeySchema,
		}),
	),
})

export const IntegrationsResponseSchema = z
	.object({
		view: z.enum(['connections', 'health']),
		data: z.union([IntegrationConnectionsPageSchema, IntegrationHealthSchema]),
		generatedAt: TimestampSchema,
	})
	.superRefine((value, ctx) => {
		if (value.view === 'connections' && !('items' in value.data)) {
			ctx.addIssue({
				code: 'custom',
				path: ['data'],
				message: 'Expected connections page payload for view "connections".',
			})
		}
		if (value.view === 'health' && !('connectionId' in value.data)) {
			ctx.addIssue({
				code: 'custom',
				path: ['data'],
				message: 'Expected health payload for view "health".',
			})
		}
	})

export type IntegrationsResponse = z.infer<typeof IntegrationsResponseSchema>

export const IntegrationDeliverySchema = z.object({
	executionId: ExecutionIdSchema,
	deliveryId: DeliveryIdSchema,
	eventId: EventIdSchema,
	eventType: z
		.string()
		.regex(/^[a-z][a-z0-9._]{0,79}$/)
		.nullable(),
	connectionId: IdSchema.nullable(),
	bindingId: IdSchema,
	appId: IdSchema,
	environment: EnvironmentSchema,
	operationKey: ConnectorOrOperationKeySchema,
	status: DeliveryStatusSchema,
	acceptanceLevel: AcceptanceLevelSchema.nullable(),
	lastHttpStatus: HttpStatusSchema.nullable(),
	lastReason: ReasonCodeSchema.nullable(),
	attemptCount: NonNegIntSchema,
	firstRecordedAt: TimestampSchema,
	updatedAt: TimestampSchema,
	expiresAt: TimestampSchema,
})

export const IntegrationDeliveriesPageSchema = z.object({
	items: z.array(IntegrationDeliverySchema),
	pagination: PaginationOutputSchema,
})

export const IntegrationDeliveryDetailSchema = IntegrationDeliverySchema.extend(
	{
		attempts: z.array(
			z.object({
				status: z.enum([
					'accepted',
					'transient_fail',
					'permanent_fail',
					'ambiguous',
				]),
				acceptanceLevel: AcceptanceLevelSchema.nullable(),
				httpStatus: HttpStatusSchema.nullable(),
				reason: ReasonCodeSchema.nullable(),
				durationMs: NonNegIntSchema.nullable(),
				step: NonNegIntSchema,
				generation: NonNegIntSchema,
				recordedAt: TimestampSchema,
				expiresAt: TimestampSchema,
			}),
		),
		routingDecisions: z.array(
			z.object({
				decision: z.enum(['filtered', 'blocked', 'canceled']),
				reason: ReasonCodeSchema.nullable(),
				recordedAt: TimestampSchema,
				expiresAt: TimestampSchema,
			}),
		),
		executionDecision: z
			.object({
				status: z.enum(['permanent_fail', 'expired', 'ambiguous']),
				reason: ReasonCodeSchema.nullable(),
				lastHttpStatus: HttpStatusSchema.nullable(),
				attemptCount: NonNegIntSchema,
				resolutionStatus: z.enum(['open', 'reconciled', 'manually_closed']),
				resolvedAt: TimestampSchema.nullable(),
				createdAt: TimestampSchema,
				updatedAt: TimestampSchema,
			})
			.nullable(),
	},
)

export const IntegrationDeliveriesResponseSchema = z
	.object({
		view: z.enum(['list', 'detail']),
		data: z.union([
			IntegrationDeliveriesPageSchema,
			IntegrationDeliveryDetailSchema,
		]),
		generatedAt: TimestampSchema,
	})
	.superRefine((value, ctx) => {
		if (value.view === 'list' && !('items' in value.data)) {
			ctx.addIssue({
				code: 'custom',
				path: ['data'],
				message: 'Expected deliveries page payload for view "list".',
			})
		}
		if (value.view === 'detail' && !('executionId' in value.data)) {
			ctx.addIssue({
				code: 'custom',
				path: ['data'],
				message: 'Expected delivery detail payload for view "detail".',
			})
		}
	})

export type IntegrationDeliveriesResponse = z.infer<
	typeof IntegrationDeliveriesResponseSchema
>
