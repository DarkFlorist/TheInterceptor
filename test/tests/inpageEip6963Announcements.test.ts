import * as assert from 'node:assert'
import { describe, test } from 'bun:test'
import { waitFor } from '../harness/async.js'
import { readProperty } from '../harness/assertions.js'
import { createFakeWindow, type FakePageWindow, getPageProvider, waitOneEventLoopTurn, withFakeInpageWindow } from './inpageSignerBridgeHarness.js'

const createMetaMaskInfo = (uuid: string) => ({ uuid, name: 'MetaMask', icon: 'data:image/svg+xml,<svg/>', rdns: 'io.metamask' })

// Records every wallet announcement that a dapp listening on the page receives, in order.
function recordDappAnnouncements(fakeWindow: FakePageWindow) {
	const announcements: unknown[] = []
	fakeWindow.addEventListener('eip6963:announceProvider', (event) => announcements.push(event.detail))
	const withRdns = (rdns: string) => announcements.filter((announcement) => readProperty(readProperty(announcement, 'info'), 'rdns') === rdns)
	return {
		all: announcements,
		getMetaMaskAnnouncements: () => withRdns('io.metamask'),
		getInterceptorAnnouncements: () => withRdns('dark.florist'),
	}
}

function announceProvider(fakeWindow: FakePageWindow, detail: { readonly info: unknown, readonly provider: unknown }) {
	fakeWindow.dispatchEvent({ type: 'eip6963:announceProvider', detail })
}

// Makes Brave the injected wallet, so MetaMask is known to the page only through its announcements.
function injectBraveSigner(fakeWindow: FakePageWindow) {
	const braveSigner = {
		isBraveWallet: true,
		isConnected: () => true,
		request: async ({ method }: { readonly method: string }) => method === 'eth_chainId' ? '0x1' : [],
		on: () => braveSigner,
		removeListener: () => braveSigner,
	}
	fakeWindow.ethereum = braveSigner
}

function createUnselectedMetaMaskProvider() {
	const provider = { request: async () => undefined, on: () => provider }
	return provider
}

describe('inpage EIP-6963 announcements in MetaMask compatibility mode', () => {
	test('replaces selected MetaMask EIP-6963 announcements with the Interceptor provider in compatibility mode', async () => {
		const metaMaskInfo = createMetaMaskInfo('77777777-7777-4777-8777-777777777777')
		const { fakeWindow, fakeSigner: announcedMetaMaskProvider, signerRequests } = createFakeWindow({ metamaskCompatibilityMode: true })
		injectBraveSigner(fakeWindow)
		const { getMetaMaskAnnouncements, getInterceptorAnnouncements } = recordDappAnnouncements(fakeWindow)
		fakeWindow.addEventListener('eip6963:requestProvider', () => announceProvider(fakeWindow, { info: metaMaskInfo, provider: announcedMetaMaskProvider }))

		await withFakeInpageWindow(fakeWindow, 'replace-eip6963-metamask-announcement', async () => {
			const interceptorProvider = getPageProvider(fakeWindow)
			assert.equal(interceptorProvider.isInterceptor, true)
			await waitFor(() => interceptorProvider.isMetaMask === true)
			assert.notStrictEqual(interceptorProvider.object, announcedMetaMaskProvider)
			// The announcement that let the Interceptor discover MetaMask arrived before compatibility mode was known, so it stays as it was.
			const discoveryAnnouncements = getMetaMaskAnnouncements()
			assert.deepEqual(discoveryAnnouncements, [{ info: metaMaskInfo, provider: announcedMetaMaskProvider }])
			assert.strictEqual(readProperty(discoveryAnnouncements[0], 'provider'), announcedMetaMaskProvider)
			assert.equal(getInterceptorAnnouncements().length > 0, true)
			assert.equal(getInterceptorAnnouncements().every((announcement) => readProperty(announcement, 'provider') === interceptorProvider.object), true)

			const interceptorAnnouncementCountBeforeRequest = getInterceptorAnnouncements().length
			fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })
			const announcementsAfterRequest = getMetaMaskAnnouncements()
			assert.equal(announcementsAfterRequest.length, 2)
			assert.deepEqual(readProperty(announcementsAfterRequest[1], 'info'), metaMaskInfo)
			assert.strictEqual(readProperty(announcementsAfterRequest[1], 'provider'), interceptorProvider.object)
			assert.equal(getInterceptorAnnouncements().length, interceptorAnnouncementCountBeforeRequest + 1)
			await waitFor(() => signerRequests.includes('eth_chainId'))

			const lateMetaMaskInfo = createMetaMaskInfo('99999999-9999-4999-8999-999999999999')
			const lateMetaMaskProvider = createUnselectedMetaMaskProvider()
			announceProvider(fakeWindow, { info: lateMetaMaskInfo, provider: lateMetaMaskProvider })
			const lateAnnouncement = getMetaMaskAnnouncements().at(-1)
			assert.deepEqual(readProperty(lateAnnouncement, 'info'), lateMetaMaskInfo)
			assert.strictEqual(readProperty(lateAnnouncement, 'provider'), lateMetaMaskProvider)
		})
	})

	test('does not replace or select a page-supplied MetaMask announcement outside controlled signer discovery', async () => {
		const pageProviderRequests: string[] = []
		const { fakeWindow, signerRequests } = createFakeWindow({ metamaskCompatibilityMode: true })
		const dappAnnouncements = recordDappAnnouncements(fakeWindow)
		const pageProvider = {
			isMetaMask: true,
			isConnected: () => true,
			request: async ({ method }: { readonly method: string }) => {
				pageProviderRequests.push(method)
				return method === 'eth_chainId' ? '0x1' : []
			},
			on: () => pageProvider,
			removeListener: () => pageProvider,
		}
		const pageAnnouncement = { info: createMetaMaskInfo('99999999-9999-4999-8999-999999999995'), provider: pageProvider }

		await withFakeInpageWindow(fakeWindow, 'ignore-page-supplied-metamask-announcement', async () => {
			// The signer chain request follows the background's compatibility-mode reply, so replacement is active from here on.
			await waitFor(() => signerRequests.includes('eth_chainId'))
			announceProvider(fakeWindow, pageAnnouncement)
			await waitOneEventLoopTurn()

			assert.strictEqual(dappAnnouncements.all.at(-1), pageAnnouncement)
			assert.deepEqual(pageProviderRequests, [])
		})
	})

	test('announces the Interceptor in compatibility mode when no MetaMask wallet is present', async () => {
		const { fakeWindow } = createFakeWindow({ metamaskCompatibilityMode: true })
		Reflect.deleteProperty(fakeWindow, 'ethereum')
		const { getInterceptorAnnouncements } = recordDappAnnouncements(fakeWindow)

		await withFakeInpageWindow(fakeWindow, 'compatibility-mode-without-metamask', async () => {
			const interceptorProvider = getPageProvider(fakeWindow)
			const initialAnnouncements = getInterceptorAnnouncements()
			assert.equal(initialAnnouncements.length > 0, true)
			assert.equal(initialAnnouncements.every((announcement) => readProperty(announcement, 'provider') === interceptorProvider.object), true)

			fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })
			assert.equal(getInterceptorAnnouncements().length, initialAnnouncements.length + 1)
		})
	})

	test('ignores a page-supplied compatibility flag and leaves MetaMask announcements unchanged outside compatibility mode', async () => {
		const metaMaskInfo = createMetaMaskInfo('88888888-8888-4888-8888-888888888888')
		const { fakeWindow, fakeSigner: announcedMetaMaskProvider, signerRequests } = createFakeWindow({ metamaskCompatibilityMode: false })
		injectBraveSigner(fakeWindow)
		Reflect.set(fakeWindow, Symbol.for('TheInterceptor.metamaskCompatibilityMode'), true)
		const { getMetaMaskAnnouncements } = recordDappAnnouncements(fakeWindow)
		fakeWindow.addEventListener('eip6963:requestProvider', () => announceProvider(fakeWindow, { info: metaMaskInfo, provider: announcedMetaMaskProvider }))

		await withFakeInpageWindow(fakeWindow, 'preserve-eip6963-metamask-announcement', async () => {
			await waitFor(() => signerRequests.includes('eth_chainId'))
			const lateMetaMaskInfo = createMetaMaskInfo('99999999-9999-4999-8999-999999999998')
			const lateMetaMaskProvider = createUnselectedMetaMaskProvider()
			announceProvider(fakeWindow, { info: lateMetaMaskInfo, provider: lateMetaMaskProvider })
			const metaMaskAnnouncements = getMetaMaskAnnouncements()
			assert.deepEqual(metaMaskAnnouncements.map((announcement) => readProperty(announcement, 'info')), [metaMaskInfo, lateMetaMaskInfo])
			assert.strictEqual(readProperty(metaMaskAnnouncements[0], 'provider'), announcedMetaMaskProvider)
			assert.strictEqual(readProperty(metaMaskAnnouncements[1], 'provider'), lateMetaMaskProvider)
		})
	})

	for (const enabledAfterPageLoad of [true, false]) {
		test(`${ enabledAfterPageLoad ? 'starts' : 'stops' } replacing MetaMask announcements when the background ${ enabledAfterPageLoad ? 'enables' : 'disables' } compatibility mode after page load`, async () => {
			const metaMaskInfo = createMetaMaskInfo('99999999-9999-4999-8999-999999999997')
			let metamaskCompatibilityMode = !enabledAfterPageLoad
			const { fakeWindow, fakeSigner: announcedMetaMaskProvider, signerRequests, sendBackgroundMessage } = createFakeWindow({
				handleRequest: (request, reply) => {
					if (request.method !== 'connected_to_signer') return false
					reply({ interceptorApproved: true, requestId: request.requestId, type: 'result', method: request.method, result: { metamaskCompatibilityMode } })
					return true
				},
			})
			// The Interceptor patches an injected wallet in place, so an injected MetaMask would be the Interceptor provider itself and could not show a replacement.
			injectBraveSigner(fakeWindow)
			const { getMetaMaskAnnouncements } = recordDappAnnouncements(fakeWindow)
			fakeWindow.addEventListener('eip6963:requestProvider', () => announceProvider(fakeWindow, { info: metaMaskInfo, provider: announcedMetaMaskProvider }))
			const requestAnnouncedProvider = () => {
				fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })
				return readProperty(getMetaMaskAnnouncements().at(-1), 'provider')
			}
			// inpage.ts asks the signer for its chain right after it applies the compatibility mode of a connected_to_signer reply.
			const getAppliedModeCount = () => signerRequests.filter((method) => method === 'eth_chainId').length

			await withFakeInpageWindow(fakeWindow, 'change-live-eip6963-compatibility-mode', async () => {
				const interceptorProvider = getPageProvider(fakeWindow).object
				assert.notStrictEqual(interceptorProvider, announcedMetaMaskProvider)
				await waitFor(() => getAppliedModeCount() === 1)
				assert.strictEqual(requestAnnouncedProvider(), enabledAfterPageLoad ? announcedMetaMaskProvider : interceptorProvider)

				metamaskCompatibilityMode = enabledAfterPageLoad
				sendBackgroundMessage({ interceptorApproved: true, type: 'result', method: 'request_signer_connection_status', result: [] })
				await waitFor(() => getAppliedModeCount() === 2)
				assert.strictEqual(requestAnnouncedProvider(), enabledAfterPageLoad ? interceptorProvider : announcedMetaMaskProvider)
			})
		})
	}
})
