import { InterceptorSimulationExport } from '../types/visualizer-types.js'
import type { GnosisSafeTransactionStack } from '../types/gnosisSafeTypes.js'
import { generate256BitRandomBigInt } from '../utils/bigint.js'

const REVIEW_LIFETIME_MS = 5 * 60 * 1000
const reviewApproval = Symbol('reviewed imported SAFE proposals')
export type ImportedSafeProposalReviewApproval = {
	readonly [reviewApproval]: true
	readonly proposalHashes: ReadonlySet<bigint>
}

// Keep one bounded, ephemeral review. A service-worker restart or another review requires showing the proposals again, never silently granting approval.
let pendingReview: { token: string, payload: string, expiresAt: number, proposalHashes: ReadonlySet<bigint> } | undefined
const requiredReviews = new WeakMap<Error, readonly GnosisSafeTransactionStack[]>()
const serializePayload = (data: InterceptorSimulationExport) => JSON.stringify(InterceptorSimulationExport.serialize(data))

export function requireImportedSafeProposalReview(stacks: readonly GnosisSafeTransactionStack[]): never {
	const error = new Error('Review the partially signed SAFE proposals before importing them for optimistic simulation.')
	requiredReviews.set(error, stacks)
	throw error
}

export function createRequiredImportedSafeProposalReview(error: unknown, data: InterceptorSimulationExport) {
	const stacks = error instanceof Error ? requiredReviews.get(error) : undefined
	if (stacks === undefined) return undefined
	const token = generate256BitRandomBigInt().toString(16)
	pendingReview = { token, payload: serializePayload(data), expiresAt: Date.now() + REVIEW_LIFETIME_MS, proposalHashes: new Set(stacks.flatMap((stack) => stack.transactions.map((transaction) => transaction.safeTxHash))) }
	return { token, stacks }
}

export function consumeImportedSafeProposalReview(data: InterceptorSimulationExport, token: string | undefined): ImportedSafeProposalReviewApproval | undefined {
	if (token === undefined) return undefined
	const review = pendingReview
	if (review === undefined || review.expiresAt <= Date.now() || review.token !== token || review.payload !== serializePayload(data)) throw new Error('The SAFE import review expired or the stack changed. Import again to review the current proposals.')
	pendingReview = undefined
	return { [reviewApproval]: true, proposalHashes: review.proposalHashes }
}
