import { ErrorWithData } from '../../app/ts/utils/errors.js'
import * as assert from 'assert'
import { test } from 'bun:test'
import { consumeImportedSafeProposalReview, createRequiredImportedSafeProposalReview, requireImportedSafeProposalReview } from '../../app/ts/background/importedSafeProposalReview.js'
import type { InterceptorSimulationExport } from '../../app/ts/types/visualizer-types.js'
import { createGnosisSafeTx } from '../../app/ts/gnosisSafe/gnosisSafeCore.js'
import { getGnosisSafeTxHash } from '../../app/ts/utils/eip712.js'

const data: InterceptorSimulationExport = {
	name: 'Interceptor Simulation Export', version: '1.0.0',
	eth_simulateV1: { method: 'eth_simulateV1', params: [{ blockStateCalls: [], traceTransfers: true, validation: true }, 'latest'] },
	interceptorSimulateStack: { operations: [] },
}
const safeTx = createGnosisSafeTx(1n, 1n, { to: 2n, value: 0n, input: new Uint8Array() }, 0n)
const stacks = [{ chainId: 1n, safeAddress: 1n, safeVersion: '1.4.1', baseNonce: 0n, threshold: 2n, transactions: [{ safeTx, safeTxHash: BigInt(getGnosisSafeTxHash(safeTx)), created: new Date('2026-07-28T00:00:00.000Z'), websiteOrigin: 'https://example.com', transactionIdentifier: 1n, signatures: [] }] }]

function prepareReview() {
	try {
		requireImportedSafeProposalReview(stacks)
	} catch (error) {
		const review = createRequiredImportedSafeProposalReview(error, data)
		if (review === undefined) throw new Error('Missing review challenge')
		return review
	}
}

test('review approvals expire, are superseded, and cannot be synthesized from an unrelated error', () => {
	assert.equal(createRequiredImportedSafeProposalReview(new Error('unrelated'), data), undefined)
	const first = prepareReview()
	const replacement = prepareReview()
	assert.throws(() => consumeImportedSafeProposalReview(data, first.token), /expired or the stack changed/u)
	const originalNow = Date.now
	try {
		Date.now = () => originalNow() + 6 * 60 * 1000
		assert.throws(() => consumeImportedSafeProposalReview(data, replacement.token), /expired or the stack changed/u)
	} finally {
		Date.now = originalNow
	}
	const current = prepareReview()
	assert.ok(consumeImportedSafeProposalReview(data, current.token)?.proposalHashes.has(BigInt(getGnosisSafeTxHash(safeTx))))
	assert.throws(() => consumeImportedSafeProposalReview(data, current.token), /expired or the stack changed/u)
})


test('review-required errors carry checked proposal data across error wrappers and serialization', () => {
	try {
		requireImportedSafeProposalReview(stacks)
	} catch (error) {
		assert.ok(error instanceof ErrorWithData)
		const wrapped = new ErrorWithData('Storage update could not finish', JSON.parse(JSON.stringify(error.data)))
		const review = createRequiredImportedSafeProposalReview(wrapped, data)
		assert.deepEqual(review?.stacks, stacks)
		assert.equal(createRequiredImportedSafeProposalReview(new ErrorWithData('Unrelated failure', { kind: 'other', stacks: [] }), data), undefined)
		assert.equal(createRequiredImportedSafeProposalReview(new ErrorWithData('Malformed review', { kind: 'imported-safe-proposal-review-required', stacks: 'invalid' }), data), undefined)
	}
})
