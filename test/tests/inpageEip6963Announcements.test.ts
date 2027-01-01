import * as assert from 'node:assert'
import { describe, test } from 'bun:test'
import { waitFor } from '../harness/async.js'
import { readProperty } from '../harness/assertions.js'
import { createFakeWindow, type FakePageWindow, getPageProvider, runCompatibilityModeProvider, waitOneEventLoopTurn, withFakeInpageWindow } from './inpageSignerBridgeHarness.js'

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

// Injects Coinbase Wallet, which stays the signer when MetaMask announces itself.
function injectCoinbaseWallet(fakeWindow: FakePageWindow) {
	const coinbaseWallet = {
		isCoinbaseWallet: true,
		isConnected: () => true,
		request: async ({ method }: { readonly method: string }) => method === 'eth_chainId' ? '0x1' : [],
		on: () => coinbaseWallet,
		removeListener: () => coinbaseWallet,
	}
	fakeWindow.ethereum = coinbaseWallet
	fakeWindow.dispatchEvent({ type: 'ethereum#initialized' })
}

// Starts MetaMask in the order the real extension uses: announce, answer later requests, then take over window.ethereum.
function installMetaMask(fakeWindow: FakePageWindow, provider: unknown, { injectsWindowEthereum }: { readonly injectsWindowEthereum: boolean }) {
	const info = createMetaMaskInfo('77777777-7777-4777-8777-777777777771')
	const announce = () => announceProvider(fakeWindow, { info, provider })
	announce()
	fakeWindow.addEventListener('eip6963:requestProvider', announce)
	if (!injectsWindowEthereum) return info
	fakeWindow.ethereum = provider
	fakeWindow.dispatchEvent({ type: 'ethereum#initialized' })
	return info
}

const readInfoProperty = (announcement: unknown, property: string) => readProperty(readProperty(announcement, 'info'), property)
const getUuids = (announcements: readonly unknown[]) => [...new Set(announcements.map((announcement) => readInfoProperty(announcement, 'uuid')))]
const isInterceptorAnnouncement = (announcement: unknown) => readProperty(readProperty(announcement, 'provider'), 'isInterceptor') === true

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
			assert.deepEqual(readProperty(announcementsAfterRequest[1], 'info'), { ...metaMaskInfo, icon: readInfoProperty(getInterceptorAnnouncements()[0], 'icon') })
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

	test('also announces the Interceptor as MetaMask when no MetaMask wallet is present', async () => {
		const { fakeWindow } = createFakeWindow()
		Reflect.deleteProperty(fakeWindow, 'ethereum')
		const { all, getMetaMaskAnnouncements, getInterceptorAnnouncements } = recordDappAnnouncements(fakeWindow)
		await runCompatibilityModeProvider(fakeWindow)
		const provider = getPageProvider(fakeWindow).object
		for (let request = 0; request < 3; request++) {
			const announcementCount = all.length
			fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })
			assert.deepEqual(all.slice(announcementCount).map((announcement) => readInfoProperty(announcement, 'rdns')), ['dark.florist', 'io.metamask'])
		}
		assert.equal(all.every((announcement) => readProperty(announcement, 'provider') === provider), true)
		const metaMaskUuids = getUuids(getMetaMaskAnnouncements())
		assert.equal(metaMaskUuids.length, 1)
		assert.equal(getUuids(getInterceptorAnnouncements()).includes(metaMaskUuids[0]), false)
		for (const announcement of getMetaMaskAnnouncements()) {
			assert.equal(readInfoProperty(announcement, 'name'), 'MetaMask')
			assert.equal(readInfoProperty(announcement, 'icon'), readInfoProperty(getInterceptorAnnouncements()[0], 'icon'))
		}
	})

	test('announces the Interceptor as MetaMask next to another wallet when MetaMask is not installed', async () => {
		const { fakeWindow } = createFakeWindow()
		injectCoinbaseWallet(fakeWindow)
		const { getMetaMaskAnnouncements } = recordDappAnnouncements(fakeWindow)
		await runCompatibilityModeProvider(fakeWindow)
		fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })
		assert.equal(getMetaMaskAnnouncements().length > 0, true)
		assert.equal(getMetaMaskAnnouncements().every(isInterceptorAnnouncement), true)
		assert.equal(getUuids(getMetaMaskAnnouncements()).length, 1)
	})

	for (const installationOrder of ['before the Interceptor', 'after the Interceptor', 'after the page asked for wallets']) {
		for (const injectsWindowEthereum of [true, false]) {
			test(`announces one MetaMask when MetaMask starts ${ installationOrder } and ${ injectsWindowEthereum ? 'takes over' : 'leaves' } window.ethereum`, async () => {
				const { fakeWindow, fakeSigner, signerRequests, interceptorErrorPayloads } = createFakeWindow()
				Reflect.deleteProperty(fakeWindow, 'ethereum')
				if (installationOrder === 'before the Interceptor') installMetaMask(fakeWindow, fakeSigner, { injectsWindowEthereum })
				const { getMetaMaskAnnouncements } = recordDappAnnouncements(fakeWindow)
				await runCompatibilityModeProvider(fakeWindow)
				if (installationOrder === 'after the page asked for wallets') fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })
				if (installationOrder !== 'before the Interceptor') installMetaMask(fakeWindow, fakeSigner, { injectsWindowEthereum })
				for (let request = 0; request < 3; request++) fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })

				assert.equal(getMetaMaskAnnouncements().length > 3, true)
				assert.equal(getUuids(getMetaMaskAnnouncements()).length, 1)
				assert.equal(getMetaMaskAnnouncements().every(isInterceptorAnnouncement), true)
				// The MetaMask that the Interceptor stands in for is the wallet that signs.
				await waitFor(() => signerRequests.includes('eth_chainId'))
				assert.deepEqual(interceptorErrorPayloads, [])
			})
		}
	}

	for (const metaMaskStartsFirst of [true, false]) {
		test(`leaves the real MetaMask as the only MetaMask when another wallet is the signer and MetaMask starts ${ metaMaskStartsFirst ? 'before' : 'after' } the Interceptor`, async () => {
			const { fakeWindow, fakeSigner: metaMaskProvider, signerRequests } = createFakeWindow()
			Reflect.deleteProperty(fakeWindow, 'ethereum')
			if (metaMaskStartsFirst) {
				injectCoinbaseWallet(fakeWindow)
				installMetaMask(fakeWindow, metaMaskProvider, { injectsWindowEthereum: false })
				await runCompatibilityModeProvider(fakeWindow)
			} else {
				await runCompatibilityModeProvider(fakeWindow)
				injectCoinbaseWallet(fakeWindow)
				installMetaMask(fakeWindow, metaMaskProvider, { injectsWindowEthereum: false })
			}
			// Extensions start before the page's own scripts, so the page listens only now.
			const { getMetaMaskAnnouncements, getInterceptorAnnouncements } = recordDappAnnouncements(fakeWindow)
			for (let request = 0; request < 3; request++) fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })

			assert.equal(getInterceptorAnnouncements().length, 3)
			assert.equal(getMetaMaskAnnouncements().length, 3)
			assert.equal(getUuids(getMetaMaskAnnouncements()).length, 1)
			assert.equal(getMetaMaskAnnouncements().every((announcement) => readProperty(announcement, 'provider') === metaMaskProvider), true)
			assert.equal(Reflect.has(metaMaskProvider, 'isInterceptor'), false)
			assert.deepEqual(signerRequests, [])
		})
	}

	// An announcement cannot be withdrawn, so this page knows two MetaMasks. Hiding the real one would leave only an entry that signs with the other wallet.
	test('keeps the real MetaMask reachable when it starts after the page already knows the Interceptor as MetaMask and another wallet is the signer', async () => {
		const { fakeWindow, fakeSigner: metaMaskProvider } = createFakeWindow()
		injectCoinbaseWallet(fakeWindow)
		const { getMetaMaskAnnouncements } = recordDappAnnouncements(fakeWindow)
		await runCompatibilityModeProvider(fakeWindow)
		const metaMaskInfo = installMetaMask(fakeWindow, metaMaskProvider, { injectsWindowEthereum: false })
		const announcementCount = getMetaMaskAnnouncements().length
		fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })

		assert.deepEqual(getMetaMaskAnnouncements().slice(announcementCount), [{ info: metaMaskInfo, provider: metaMaskProvider }])
		assert.strictEqual(readProperty(getMetaMaskAnnouncements().at(-1), 'provider'), metaMaskProvider)
	})

	test('never announces a MetaMask outside compatibility mode', async () => {
		const { fakeWindow, sendBackgroundMessage } = createFakeWindow({ metamaskCompatibilityMode: false })
		Reflect.deleteProperty(fakeWindow, 'ethereum')
		const { getMetaMaskAnnouncements, getInterceptorAnnouncements } = recordDappAnnouncements(fakeWindow)
		await withFakeInpageWindow(fakeWindow, 'compatibility-mode-off-without-metamask', async () => {
			await waitOneEventLoopTurn()
			sendBackgroundMessage({ interceptorApproved: true, type: 'result', method: 'request_signer_connection_status', result: [] })
			await waitOneEventLoopTurn()
			fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })
			assert.equal(getInterceptorAnnouncements().length > 0, true)
			assert.deepEqual(getMetaMaskAnnouncements(), [])
		})
	})

	test('announces the Interceptor as MetaMask to an open page once compatibility mode becomes known', async () => {
		let metamaskCompatibilityMode = false
		const { fakeWindow, sendBackgroundMessage } = createFakeWindow({
			handleRequest: (request, reply) => {
				if (request.method !== 'connected_to_signer') return false
				reply({ interceptorApproved: true, requestId: request.requestId, type: 'result', method: request.method, result: { metamaskCompatibilityMode } })
				return true
			},
		})
		Reflect.deleteProperty(fakeWindow, 'ethereum')
		const { getMetaMaskAnnouncements } = recordDappAnnouncements(fakeWindow)
		await withFakeInpageWindow(fakeWindow, 'late-compatibility-mode-without-metamask', async () => {
			await waitOneEventLoopTurn()
			fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })
			assert.deepEqual(getMetaMaskAnnouncements(), [])

			metamaskCompatibilityMode = true
			sendBackgroundMessage({ interceptorApproved: true, type: 'result', method: 'request_signer_connection_status', result: [] })
			await waitFor(() => getMetaMaskAnnouncements().length === 1)
			fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })
			assert.equal(getMetaMaskAnnouncements().length, 2)
			assert.equal(getMetaMaskAnnouncements().every(isInterceptorAnnouncement), true)
			assert.equal(getUuids(getMetaMaskAnnouncements()).length, 1)
		})
	})

	test('does not add a MetaMask when compatibility mode becomes known on a page that already knows a MetaMask the Interceptor does not use', async () => {
		const { fakeWindow, fakeSigner: metaMaskProvider, interceptorErrorPayloads } = createFakeWindow()
		injectCoinbaseWallet(fakeWindow)
		const { getMetaMaskAnnouncements } = recordDappAnnouncements(fakeWindow)
		installMetaMask(fakeWindow, metaMaskProvider, { injectsWindowEthereum: false })
		await withFakeInpageWindow(fakeWindow, 'late-compatibility-mode-with-unselected-metamask', async () => {
			await waitFor(() => getPageProvider(fakeWindow).isMetaMask === true)
			fakeWindow.dispatchEvent({ type: 'eip6963:requestProvider' })
			assert.equal(getMetaMaskAnnouncements().every((announcement) => readProperty(announcement, 'provider') === metaMaskProvider), true)
			assert.deepEqual(interceptorErrorPayloads, [])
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
				assert.deepEqual(getUuids(getMetaMaskAnnouncements()), [metaMaskInfo.uuid])
			})
		})
	}
})
