import { approveBrowserConfirmation } from './confirmationDriver.js'
import * as assert from 'node:assert/strict'
import { launchBrowserSession, selectedBrowser, waitForBrowserCondition, waitForExtensionPage, approveBrowserRequest } from './browserHarness.js'
import type { BrowserPage } from './browserHarness.js'
import { createSigningWalletScript } from '../fixtures/signingWallet.js'
import { createBrowserSimulationRpc } from '../fixtures/browserSimulationRpc.js'

const address = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045'
const transactionHash = '0x1111111111111111111111111111111111111111111111111111111111111111'
const rpc = createBrowserSimulationRpc({ safeAddress: 2n, singletonAddress: 3n, ownerAddress: BigInt(address) })
// The page's first script collects EIP-6963 announcements the way a dapp does. In compatibility mode the page connects and signs through the MetaMask it was offered.
const announcementCollector = `globalThis.announcements=[];addEventListener('eip6963:announceProvider',({detail})=>announcements.push(detail));dispatchEvent(new Event('eip6963:requestProvider'));`
const announcementsPath = '/announcements'
const announcementsHtml = `<!doctype html><html><body>Wallet announcements fixture<script>${ announcementCollector }</script></body></html>`
const createSigningHtml = (metamaskCompatibilityMode: boolean) => `<!doctype html><html><body>Shared wallet signing fixture<script>
${ announcementCollector }
globalThis.testState={phase:'waiting'};
(async()=>{while(window.ethereum?.isInterceptor!==true)await new Promise(resolve=>setTimeout(resolve,20));globalThis.chosenProvider=${ metamaskCompatibilityMode ? `announcements.find(({info})=>info.rdns==='io.metamask')?.provider` : 'ethereum' };testState.phase='requesting-access';testState.accounts=await chosenProvider.request({method:'eth_requestAccounts'});testState.phase='access-granted'})().catch(error=>{testState.phase='error';testState.error=String(error)});
</script></body></html>`
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
	if (request.method !== 'POST') return new Response(new URL(request.url).pathname === announcementsPath ? announcementsHtml : createSigningHtml(new URL(request.url).searchParams.has('metamaskCompatibilityMode')), { headers: { 'Content-Type': 'text/html' } })
	const value: unknown = await request.json()
	if (typeof value !== 'object' || value === null || !('id' in value) || typeof value.id !== 'number' || !('method' in value) || typeof value.method !== 'string') throw new Error('Invalid wallet fixture RPC request')
	return Response.json({ jsonrpc: '2.0', id: value.id, result: await rpc.handleRpcRequest({ id: value.id, method: value.method, params: 'params' in value && Array.isArray(value.params) ? value.params : undefined }) })
} })


async function requestTransaction(page: BrowserPage) {
	await page.evaluate(`(() => {
		globalThis.signingResult={status:'pending'};
		chosenProvider.request({method:'eth_sendTransaction',params:[{from:'${ address }',to:'${ address }',value:'0x0',data:'0x'}]}).then(result=>{globalThis.signingResult={status:'fulfilled',result}},error=>{globalThis.signingResult={status:'rejected',code:error.code,message:String(error)}});
	})()`)
}


type SigningDiagnostics = {
	readonly signingResult: { readonly status: 'pending' | 'fulfilled' | 'rejected', readonly result?: string, readonly code?: number, readonly message?: string }
	readonly selectedSignerRequests: readonly string[]
	readonly aggregateSignerRequests: readonly string[]
}

async function waitForSigningOutcome(page: BrowserPage, expected: 'fulfilled' | 'rejected') {
	let diagnostics: SigningDiagnostics | undefined
	try {
		await waitForBrowserCondition(async () => {
			diagnostics = await page.evaluate<SigningDiagnostics>('({signingResult:globalThis.signingResult,selectedSignerRequests:globalThis.__fakeSignerRequests,aggregateSignerRequests:globalThis.__aggregateSignerRequests})')
			return diagnostics.signingResult.status === 'fulfilled' || diagnostics.signingResult.status === 'rejected'
		}, 'wallet signing terminal outcome')
	} catch (error: unknown) {
		throw new Error(`Wallet signing did not settle. Last observed state: ${ JSON.stringify(diagnostics) }`, { cause: error })
	}
	assert.equal(diagnostics?.signingResult.status, expected, `Unexpected wallet signing outcome: ${ JSON.stringify(diagnostics) }`)
	return diagnostics
}

type MetaMaskAnnouncements = { readonly uuids: readonly string[], readonly allFromInterceptor: boolean }

async function readMetaMaskAnnouncements(page: BrowserPage) {
	const announcements = await page.evaluate<MetaMaskAnnouncements>(`(() => {
		for (let request = 0; request < 3; request++) dispatchEvent(new Event('eip6963:requestProvider'));
		const metaMasks = announcements.filter(({ info }) => info.rdns === 'io.metamask');
		return { uuids: [...new Set(metaMasks.map(({ info }) => info.uuid))], allFromInterceptor: metaMasks.every(({ provider }) => provider.isInterceptor === true) };
	})()`)
	if (announcements === undefined) throw new Error('The page did not report its wallet announcements')
	return announcements
}

async function checkWalletSigning(metamaskCompatibilityMode: boolean) {
	const session = await launchBrowserSession(selectedBrowser())
	try {
		// Fixtures must be set up before any page opens, so the script itself leaves the announcements page without a wallet.
		await session.addPreloadScript(`if (location.pathname !== '${ announcementsPath }') ${ createSigningWalletScript(address, transactionHash) }`)
		const settings = await session.openExtensionPage('html/popup.html')
		try {
			await settings.evaluate(`(async()=>{await browser.storage.local.set({simulationMode:false});await browser.runtime.sendMessage({method:'popup_changeActiveRpc',data:${ JSON.stringify({ name: 'Local wallet RPC', chainId: '0x1', httpsRpc: server.url.href + 'rpc', currencyName: 'Ether', currencyTicker: 'ETH', primary: true, minimized: true }) }})})()`)
			if (metamaskCompatibilityMode) await settings.evaluate(`(async()=>{await browser.runtime.sendMessage({method:'popup_ChangeSettings',data:{metamaskCompatibilityMode:true}})})()`)
		} finally { await settings.close() }
		if (metamaskCompatibilityMode) {
			// The scripts are registered again after the setting is stored, so load the page until it reflects the change.
			await waitForBrowserCondition(async () => {
				const page = await session.openPage(new URL(announcementsPath, server.url).href)
				try {
					const { uuids, allFromInterceptor } = await readMetaMaskAnnouncements(page)
					return uuids.length === 1 && allFromInterceptor
				} finally { await page.close() }
			}, 'the Interceptor announced as MetaMask on a page without MetaMask')
		}
		const page = await session.openPage(metamaskCompatibilityMode ? `${ server.url.href }?metamaskCompatibilityMode` : server.url.href)
		await waitForBrowserCondition(async () => await page.evaluate(`testState.phase === 'requesting-access'`), 'wallet access request')
		const accessPopup = await waitForExtensionPage(session, 'interceptorAccess')
		const accessSelector = 'nav.popup-button-row button.is-primary:not(.is-danger)'
		await waitForBrowserCondition(async () => await accessPopup.evaluate(`document.querySelector(${ JSON.stringify(accessSelector) })?.disabled === false`), 'enabled wallet access button')
		// Reproduce the observed popup update at the driver boundary without machine-dependent message timing: the old two-call helper reads false, then its later click is ignored by the real disabled HTML button.
		assert.equal(await accessPopup.evaluate(`(() => {
			const button = document.querySelector(${ JSON.stringify(accessSelector) });
			const disabled = Object.getOwnPropertyDescriptor(HTMLButtonElement.prototype, 'disabled');
			if (!(button instanceof HTMLButtonElement) || !disabled?.get || !disabled.set) return false;
			let armed = true;
			Object.defineProperty(button, 'disabled', { configurable: true, get() {
				const value = disabled.get.call(button);
				if (!value && armed) {
					armed = false;
					queueMicrotask(() => {
						disabled.set.call(button, true);
						setTimeout(() => { delete button.disabled; disabled.set.call(button, false) }, 300);
					});
				}
				return value;
			}, set(value) { disabled.set.call(button, value) } });
			return true;
		})()`), true, 'Arm the actual popup disabled-click regression')
		await approveBrowserRequest(session, accessPopup, accessSelector)
		await waitForBrowserCondition(async () => await page.evaluate(`testState.phase === 'access-granted'`), 'wallet access approval')
		if (metamaskCompatibilityMode) {
			const { uuids, allFromInterceptor } = await readMetaMaskAnnouncements(page)
			assert.equal(uuids.length, 1, 'A page must see one MetaMask when MetaMask is installed')
			assert.equal(allFromInterceptor, true, 'The Interceptor must replace the announcement of the MetaMask that signs')
		}
		await requestTransaction(page)
		const confirmation = await waitForExtensionPage(session, 'confirmTransaction')
		await approveBrowserConfirmation(session, confirmation, 'nav.popup-button-row button.dialog-action-button.is-primary:not(.is-danger)')
		await waitForSigningOutcome(page, 'fulfilled')
		assert.equal(await page.evaluate('signingResult.result'), transactionHash)
		assert.equal(await page.evaluate(`__aggregateSignerRequests.includes('eth_sendTransaction')`), false, 'Signing must use the selected EIP-6963 wallet')
		await waitForBrowserCondition(async () => !(await session.pages()).some(({ id }) => id === confirmation.id), 'completed confirmation close')
		await requestTransaction(page)
		await (await waitForExtensionPage(session, 'confirmTransaction')).close()
		await waitForSigningOutcome(page, 'rejected')
		assert.equal(await page.evaluate('signingResult.code'), 4001)
		console.warn(`${ session.browser } wallet signing and closed-popup rejection passed${ metamaskCompatibilityMode ? ' through the announced MetaMask in compatibility mode' : '' }`)
	} finally { await session.close() }
}

try {
	await checkWalletSigning(false)
	await checkWalletSigning(true)
} finally { server.stop(true) }
