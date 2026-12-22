import { z } from 'zod'

export const PlatformSchema = z.enum(['ios', 'android', 'web'])
export const StoreSchema = z.enum(['apple', 'google', 'stripe'])
export const PurchaseEnvironmentSchema = z.enum(['production', 'sandbox'])
export const StripePriceIdSchema = z
	.string()
	.max(100)
	.regex(/^price_[a-zA-Z0-9]+$/)
