import * as assert from 'assert'
import { afterAll, describe, test } from 'bun:test'
import { assertActiveAddressSelectionAllowed } from '../../app/ts/utils/activeAddressSelection.js'
import type { PendingAccessRequest } from '../../app/ts/types/accessRequest.js'
import type { AddressBookEntries } from '../../app/ts/types/addressBookTypes.js'
import { installBrowserMock } from '../harness/browserMock.js'

// The access page and dialog modules still import background.ts, whose module setup needs the extension globals, so install them before loading those modules. The imported background graph captures these globals, so keep one file-lifetime install and restore it after this isolated suite.
const moduleBrowserMock = installBrowserMock({ extensionId: 'test-extension' })
afterAll(moduleBrowserMock.restore)
const { getSelectedPendingAccessRequest } = await import('../../app/ts/components/pages/InterceptorAccess.js')
const { filterAccessDialogAddressesForChain } = await import('../../app/ts/background/windows/interceptorAccess.js')

function createPendingAccessRequest(accessRequestId: string, signerAccount: bigint): PendingAccessRequest {
	return {
		website: {
			websiteOrigin: `https://${ accessRequestId }.example`,
			icon: undefined,
			title: `Website ${ accessRequestId }`,
		},
		requestAccessToAddress: undefined,
		originalRequestAccessToAddress: undefined,
		associatedAddresses: [],
		signerAccounts: [signerAccount],
		signerName: 'MetaMask',
		simulationMode: false,
		popupOrTabId: {
			id: 1,
			type: 'popup',
		},
		socket: {
			tabId: 1,
			connectionName: 1n,
		},
		request: undefined,
		activeAddress: undefined,
		accessRequestId,
	}
}

describe('InterceptorAccess modal request selection', () => {
	test('uses the accessRequestId-selected request instead of always using the first request', () => {
		const firstRequest = createPendingAccessRequest('first-request', 0x1000000000000000000000000000000000000001n)
		const secondRequest = createPendingAccessRequest('second-request', 0x2000000000000000000000000000000000000002n)

		const selectedRequest = getSelectedPendingAccessRequest([firstRequest, secondRequest], secondRequest.accessRequestId)

		assert.equal(selectedRequest, secondRequest)
	})

	test('falls back to the first request when no accessRequestId is selected', () => {
		const firstRequest = createPendingAccessRequest('first-request', 0x1000000000000000000000000000000000000001n)
		const secondRequest = createPendingAccessRequest('second-request', 0x2000000000000000000000000000000000000002n)

		const selectedRequest = getSelectedPendingAccessRequest([firstRequest, secondRequest], undefined)

		assert.equal(selectedRequest, firstRequest)
	})

	test('returns undefined when the selected request is no longer pending', () => {
		const firstRequest = createPendingAccessRequest('first-request', 0x1000000000000000000000000000000000000001n)

		const selectedRequest = getSelectedPendingAccessRequest([firstRequest], 'missing-request')

		assert.equal(selectedRequest, undefined)
	})

	test('filters wrong-chain Safes and rejects stale direct selections', () => {
		const currentChainSafeAddress = 0x3000000000000000000000000000000000000003n
		const wrongChainSafeAddress = 0x4000000000000000000000000000000000000004n
		const contactAddress = 0x5000000000000000000000000000000000000005n
		const entries: AddressBookEntries = [{
			type: 'safe',
			name: 'Current-chain Gnosis Safe',
			address: currentChainSafeAddress,
			chainId: 1n,
			entrySource: 'User',
			useAsActiveAddress: true,
		}, {
			type: 'safe',
			name: 'Wrong-chain Gnosis Safe',
			address: wrongChainSafeAddress,
			chainId: 2n,
			entrySource: 'User',
			useAsActiveAddress: true,
		}, {
			type: 'contact',
			name: 'Contact',
			address: contactAddress,
			entrySource: 'User',
			useAsActiveAddress: true,
			askForAddressAccess: true,
		}]

		assert.deepEqual(
			filterAccessDialogAddressesForChain(entries, 1n).map(({ address }) => address),
			[currentChainSafeAddress, contactAddress],
		)
		assert.doesNotThrow(() => assertActiveAddressSelectionAllowed(currentChainSafeAddress, entries, true, 1n, []))
		assert.doesNotThrow(() => assertActiveAddressSelectionAllowed(contactAddress, entries, true, 1n, []))
		assert.throws(
			() => assertActiveAddressSelectionAllowed(wrongChainSafeAddress, entries, true, 1n, []),
			/configured for another chain/u,
		)
	})
})
