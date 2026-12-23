import { authorizePopupMessage, getPackagedPageOwner } from '../../app/ts/background/popupMessageAuthorization.js'
import { getExtensionPagePath } from '../../app/ts/utils/extensionPages.js'
import * as assert from 'assert'
import { test } from 'bun:test'
import { consumeImportedSafeProposalReview, createImportedSafeProposalReview } from '../../app/ts/background/importedSafeProposalReview.js'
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

test('concurrent import pages and requests retain independent, owner-bound, single-use reviews', () => {
	const first = createImportedSafeProposalReview(data, stacks, 'page-a')
	const second = createImportedSafeProposalReview(data, stacks, 'page-b')
	const third = createImportedSafeProposalReview(data, stacks, 'page-a')
	assert.throws(() => consumeImportedSafeProposalReview(data, first.token, 'page-b'), /another page/u)
	for (const [review, owner] of [[first, 'page-a'], [second, 'page-b'], [third, 'page-a']] as const) {
		assert.ok(consumeImportedSafeProposalReview(data, review.token, owner)?.proposalHashes.has(BigInt(getGnosisSafeTxHash(safeTx))))
		assert.throws(() => consumeImportedSafeProposalReview(data, review.token, owner), /expired/u)
	}
})

test('review approval requires an authenticated page, exact payload and unexpired confirmation', () => {
	assert.throws(() => createImportedSafeProposalReview(data, stacks, undefined), /extension stack page/u)
	const current = createImportedSafeProposalReview(data, stacks, 'page')
	assert.throws(() => consumeImportedSafeProposalReview({ ...data, interceptorSimulateStack: { operations: [{ type: 'TimeManipulation', blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 1n, deltaUnit: 'Seconds' } }] } }, current.token, 'page'), /stack changed/u)
	assert.ok(consumeImportedSafeProposalReview(data, current.token, 'page'))
	const expired = createImportedSafeProposalReview(data, stacks, 'page')
	const originalNow = Date.now
	try {
		Date.now = () => originalNow() + 6 * 60 * 1000
		assert.throws(() => consumeImportedSafeProposalReview(data, expired.token, 'page'), /expired/u)
	} finally { Date.now = originalNow }
	assert.throws(() => consumeImportedSafeProposalReview(data, expired.token, 'page'), /expired/u)
})

test('review capacity rejects new requests without evicting an existing page review', () => {
	const cleanupNow = Date.now
	try {
		Date.now = () => cleanupNow() + 6 * 60 * 1000
		assert.throws(() => consumeImportedSafeProposalReview(data, 'prune-previous-tests', 'page'), /expired/u)
	} finally { Date.now = cleanupNow }
	const reviews = Array.from({ length: 64 }, () => createImportedSafeProposalReview(data, stacks, 'page'))
	assert.throws(() => createImportedSafeProposalReview(data, stacks, 'other-page'), /Too many pending/u)
	const first = reviews[0]
	if (first === undefined) throw new Error('Missing review fixture')
	assert.ok(consumeImportedSafeProposalReview(data, first.token, 'page'))
	assert.ok(createImportedSafeProposalReview(data, stacks, 'other-page'))
	const originalNow = Date.now
	try {
		Date.now = () => originalNow() + 6 * 60 * 1000
		assert.throws(() => consumeImportedSafeProposalReview(data, 'prune-expired', 'page'), /expired/u)
	} finally { Date.now = originalNow }
})

test('only packaged extension stack documents own privileged import reviews', () => {
	const root = 'chrome-extension://extension/'
	const expected = new URL(getExtensionPagePath('simulationStack', 3), root).href
	const sender = { id: 'extension', url: expected, frameId: 0 }
	const chromeDocument = { ...sender, documentId: 'document-a' }
	assert.equal(getPackagedPageOwner(chromeDocument, 'extension', expected), 'document:document-a')
	assert.ok(getPackagedPageOwner(sender, 'extension', expected))
	const firefoxPage = new URL(getExtensionPagePath('simulationStack', 2), 'moz-extension://extension/').href
	assert.ok(getPackagedPageOwner({ id: 'extension', url: firefoxPage }, 'extension', firefoxPage))
	for (const untrusted of [undefined, { ...sender, id: 'another-extension' }, { ...sender, url: 'https://example.com/html3/simulationStackV3.html' }, { ...sender, url: `${ root }inpage/js/inpage.js` }, { ...sender, frameId: 1 }, { ...sender, url: 'invalid' }]) assert.equal(getPackagedPageOwner(untrusted, 'extension', expected), undefined)
})


test('protocol sender requirements drive a generic authorization gate on both manifests', () => {
	const previousBrowser = Reflect.get(globalThis, 'browser')
	try {
		for (const manifestVersion of [2, 3]) {
			const root = manifestVersion === 2 ? 'moz-extension://extension/' : 'chrome-extension://extension/'
			Reflect.set(globalThis, 'browser', { runtime: { id: 'extension', getManifest: () => ({ manifest_version: manifestVersion }), getURL: (path: string) => new URL(path, root).href } })
			const sender = { id: 'extension', url: new URL(getExtensionPagePath('simulationStack', manifestVersion), root).href, frameId: 0, documentId: 'stack-document' }
			assert.deepEqual(authorizePopupMessage('popup_importSimulationStack', sender), { authorized: true, callerIdentity: 'document:stack-document' })
			const denied = authorizePopupMessage('popup_importSimulationStack', { ...sender, url: new URL(getExtensionPagePath('popup', manifestVersion), root).href })
			assert.equal(denied.authorized, false)
			if (denied.authorized) throw new Error('Expected privileged import rejection')
			assert.deepEqual(denied.reply, { type: 'ImportSimulationStackReply', state: 'error', message: 'Import stacks from the extension stack page.' })
			assert.deepEqual(authorizePopupMessage('popup_requestSettings', undefined), { authorized: true, callerIdentity: undefined })
		}
	} finally {
		if (previousBrowser === undefined) Reflect.deleteProperty(globalThis, 'browser')
		else Reflect.set(globalThis, 'browser', previousBrowser)
	}
})


test('Firefox review consent survives fragment navigation without weakening document or page checks', () => {
	const root = 'moz-extension://extension/'
	const page = new URL(getExtensionPagePath('simulationStack', 2), root).href
	const otherPage = new URL(getExtensionPagePath('settingsView', 2), root).href
	const before = getPackagedPageOwner({ id: 'extension', url: `${ page }#proposal-7`, frameId: 0 }, 'extension', page)
	const after = getPackagedPageOwner({ id: 'extension', url: page, frameId: 0 }, 'extension', page)
	assert.ok(before)
	assert.equal(after, before)
	const review = createImportedSafeProposalReview(data, stacks, before)
	assert.ok(consumeImportedSafeProposalReview(data, review.token, after))
	assert.equal(getPackagedPageOwner({ id: 'extension', url: `${ otherPage }#proposal-7`, frameId: 0 }, 'extension', page), undefined)
	const documentSender = { id: 'extension', url: page, frameId: 0, documentId: 'document-a' }
	const firstDocument = getPackagedPageOwner(documentSender, 'extension', page)
	const replacementSender = { ...documentSender, documentId: 'document-b' }
	const nextDocument = getPackagedPageOwner(replacementSender, 'extension', page)
	assert.notEqual(firstDocument, nextDocument)
})
