import { InterceptorSimulationExport } from '../types/visualizer-types.js'
import type { GnosisSafeTransactionStacks } from '../types/gnosisSafeTypes.js'
import { generate256BitRandomBigInt } from '../utils/bigint.js'
import { keccak256 } from '../utils/ethereumPrimitives.js'

const REVIEW_LIFETIME_MS = 5 * 60 * 1000
const MAX_PENDING_REVIEWS = 64
const reviewApproval = Symbol('reviewed imported SAFE proposals')
export type ImportedSafeProposalReviewApproval = { readonly [reviewApproval]: true, readonly proposalHashes: ReadonlySet<bigint> }


type PendingReview = { readonly owner: string, readonly payloadHash: string, readonly expiresAt: number, readonly proposalHashes: ReadonlySet<bigint> }
// This module is the single ephemeral SAFE-import consent owner; tokens intentionally never persist or travel with proposal storage. Unlike durable terminal replies, losing a review on worker restart must fail closed and require fresh consent. Independent bounded records prevent open pages from overwriting each other; reset/contract changes are revalidated against the current draft on confirmation.
const pendingReviews = new Map<string, PendingReview>()
const payloadHash = (data: InterceptorSimulationExport) => keccak256(new TextEncoder().encode(JSON.stringify(InterceptorSimulationExport.serialize(data))))
function pruneExpiredReviews() {
	for (const [token, review] of pendingReviews) if (review.expiresAt <= Date.now()) pendingReviews.delete(token)
}

export function createImportedSafeProposalReview(data: InterceptorSimulationExport, stacks: GnosisSafeTransactionStacks, owner: string | undefined) {
	if (owner === undefined) throw new Error('Review SAFE imports from the extension stack page.')
	pruneExpiredReviews()
	if (pendingReviews.size >= MAX_PENDING_REVIEWS) throw new Error('Too many pending SAFE import reviews. Complete a review or wait five minutes before retrying.')
	const token = generate256BitRandomBigInt().toString(16)
	pendingReviews.set(token, { owner, payloadHash: payloadHash(data), expiresAt: Date.now() + REVIEW_LIFETIME_MS, proposalHashes: new Set(stacks.flatMap((stack) => stack.transactions.map((transaction) => transaction.safeTxHash))) })
	return { token, stacks }
}

export function consumeImportedSafeProposalReview(data: InterceptorSimulationExport, token: string | undefined, owner: string | undefined): ImportedSafeProposalReviewApproval | undefined {
	if (token === undefined) return undefined
	pruneExpiredReviews()
	const review = pendingReviews.get(token)
	if (review === undefined || owner === undefined || review.owner !== owner || review.payloadHash !== payloadHash(data)) throw new Error('The SAFE import review expired, belongs to another page, or the stack changed. Import again to review the current proposals.')
	pendingReviews.delete(token)
	return { [reviewApproval]: true, proposalHashes: review.proposalHashes }
}
