import { InterceptorSimulationExport } from '../types/visualizer-types.js'
import type { GnosisSafeTransactionStacks } from '../types/gnosisSafeTypes.js'
import { generate256BitRandomBigInt } from '../utils/bigint.js'
import { keccak256 } from '../utils/ethereumPrimitives.js'

const REVIEW_LIFETIME_MS = 5 * 60 * 1000
const MAX_PENDING_REVIEWS = 64
const reviewApproval = Symbol('reviewed imported SAFE proposals')
export type ImportedSafeProposalReviewApproval = { readonly [reviewApproval]: true, readonly proposalHashes: ReadonlySet<bigint> }

// Only packaged stack pages can use the import channel. JSON files and provider/content-script messages are data, never privileged UI commands or human-consent evidence.
export function getImportedSafeReviewOwner(sender: browser.runtime.MessageSender | undefined, extensionId: string, extensionRoot: string) {
	if (sender?.id !== extensionId || sender.url === undefined || (sender.frameId !== undefined && sender.frameId !== 0)) return undefined
	const pageUrl = sender.url.split(/[?#]/u, 1)[0]
	if (![`${ extensionRoot }html/simulationStack.html`, `${ extensionRoot }html3/simulationStackV3.html`].includes(pageUrl ?? '')) return undefined
	const documentId = 'documentId' in sender && typeof sender.documentId === 'string' ? sender.documentId : undefined
	// Firefox may omit document/tab identity for extension pages; the unguessable review token still owns each independent request.
	return documentId === undefined ? `${ sender.tab?.id ?? 'extension-page' }:${ sender.frameId ?? 0 }:${ sender.url }` : `document:${ documentId }`
}

type PendingReview = { readonly owner: string, readonly payloadHash: string, readonly expiresAt: number, readonly proposalHashes: ReadonlySet<bigint> }
// Independent, bounded records prevent one open stack page from overwriting another's consent. Worker restart safely requires a fresh review.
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
