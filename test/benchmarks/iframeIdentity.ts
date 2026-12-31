import { mkdir, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { approveBrowserRequest, launchBrowserSession, selectedBrowser, waitForBrowserCondition, waitForExtensionPage, type BrowserPage } from './browserHarness.js'
import { canInjectIntoSandboxedAndDataFrames } from './providerInjectionAssertions.js'
import { createBrowserSimulationRpc } from '../fixtures/browserSimulationRpc.js'

// Checks in either browser that every request popup names the site that made the request, not the site around it. Set IFRAME_IDENTITY_SCREENSHOT_DIR to save a picture of each popup.
const ACCOUNT = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045'
const APPROVE_ACCESS_SELECTOR = 'nav.popup-button-row button.is-primary:not(.is-danger)'
const TRUSTED_TITLE = 'Trusted Portal'
const EMBEDDED_TITLE = 'Embedded Dapp'
const screenshotDirectory = globalThis.process.env.IFRAME_IDENTITY_SCREENSHOT_DIR

const TOKEN = '0x0000000000000000000000000000000000000003'
const TOTAL_SUPPLY_CALL = '0x18160ddd'
// The singleton address is the only one besides the Gnosis Safe that has code, so it also serves as the token.
const rpc = createBrowserSimulationRpc({ safeAddress: 2n, singletonAddress: BigInt(TOKEN), ownerAddress: BigInt(ACCOUNT), extraCallResults: [[TOTAL_SUPPLY_CALL, `0x${ '1'.padStart(64, '0') }`]] })

const pageHtml = (title: string, body: string) => `<!doctype html><html><head><title>${ title }</title><link rel="icon" href="/favicon.svg"></head><body>${ body }<script>
addEventListener('message', ({ data }) => {
	if (data?.requestError !== undefined) globalThis.requestError = data.requestError;
	const iframe = document.querySelector('iframe');
	if (typeof data?.method !== 'string') return;
	if (iframe !== null) { iframe.contentWindow.postMessage(data, '*'); return }
	ethereum.request(data).then(() => undefined, (error) => parent.postMessage({ requestError: error?.message ?? String(error) }, '*'));
});
</script></body></html>`

const favicon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="#2ecc71"/></svg>'

function startServer() {
	let prerenderedPageLoaded = false
	return Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
		const url = new URL(request.url)
		if (request.method === 'POST') {
			const value: unknown = await request.json()
			if (typeof value !== 'object' || value === null || !('id' in value) || typeof value.id !== 'number' || !('method' in value) || typeof value.method !== 'string') throw new Error('Invalid RPC request')
			return Response.json({ jsonrpc: '2.0', id: value.id, result: await rpc.handleRpcRequest({ id: value.id, method: value.method, params: 'params' in value && Array.isArray(value.params) ? value.params : [] }) })
		}
		if (url.pathname === '/favicon.svg') return new Response(favicon, { headers: { 'Content-Type': 'image/svg+xml' } })
		if (url.pathname === '/prerender-loaded') prerenderedPageLoaded = true
		if (url.pathname === '/is-prerender-loaded') return Response.json(prerenderedPageLoaded)
		const iframe = (name: string, pathname = '/') => `<iframe src="http://${ name }.localhost:${ url.port }${ pathname }"></iframe>`
		const page = (() => {
			switch (url.pathname) {
				case '/embeds-dapp': return pageHtml(TRUSTED_TITLE, iframe('dapp'))
				case '/embeds-nested': return pageHtml(TRUSTED_TITLE, iframe('middle', '/embeds-dapp'))
				case '/embeds-sandbox': return pageHtml(TRUSTED_TITLE, `<iframe sandbox="allow-scripts" srcdoc="${ pageHtml('Inline', '').replaceAll('"', '&quot;') }"></iframe>`)
				case '/prerenders': return pageHtml(TRUSTED_TITLE, '<script type="speculationrules">{"prerender":[{"urls":["/prerendered"],"eagerness":"immediate"}]}</script><a href="/prerendered">open</a><script>const openWhenPrerendered = async () => { if (await (await fetch("/is-prerender-loaded")).json()) document.querySelector("a").click(); else setTimeout(openWhenPrerendered, 100) }; openWhenPrerendered()</script>')
				case '/prerendered': return pageHtml(TRUSTED_TITLE, '<script>addEventListener("load", () => { if (document.prerendering) fetch("/prerender-loaded") })</script>')
				default: return pageHtml(url.hostname.startsWith('dapp') ? EMBEDDED_TITLE : TRUSTED_TITLE, '')
			}
		})()
		return new Response(page, { headers: { 'Content-Type': 'text/html' } })
	} })
}

const readText = async (page: BrowserPage) => (await page.evaluate<string>('document.body.innerText') ?? '').replace(/\s+/gu, ' ')

const failures: string[] = []
const check = (condition: boolean, message: string) => { if (!condition) failures.push(message) }

const server = startServer()
try {
	const session = await launchBrowserSession(selectedBrowser())
	try {
		const siteUrl = (name: string, pathname: string) => `http://${ name }.localhost:${ server.port }${ pathname }`
		const address = (name: string) => `${ name }.localhost:${ server.port }`
		const settings = await session.openExtensionPage('html/settingsView.html')
		await settings.evaluate(`(async () => { await browser.runtime.sendMessage({ method: 'popup_changeActiveRpc', data: ${ JSON.stringify({ name: 'Local RPC', chainId: '0x1', httpsRpc: `http://127.0.0.1:${ server.port }/rpc`, currencyName: 'Ether', currencyTicker: 'ETH', primary: true, minimized: true }) } }) })()`)
		if (screenshotDirectory !== undefined) await session.setViewport(600, 800)

		// The page forwards the request to its innermost iframe, or sends it itself when it has none.
		const requestAndReadPopup = async (page: BrowserPage, popupName: string, name: string, request: { readonly method: string, readonly params?: readonly unknown[] }) => {
			await waitForBrowserCondition(async () => {
				await page.evaluate(`postMessage(${ JSON.stringify(request) }, '*')`)
				await new Promise((resolve) => setTimeout(resolve, 500))
				return (await session.pages()).some(({ url }) => url.includes(popupName))
			}, `${ name } popup`).catch(async (error: unknown) => { throw new Error(`The ${ name } popup did not open. The request failed with: ${ await page.evaluate('globalThis.requestError') }`, { cause: error }) })
			const popup = await waitForExtensionPage(session, popupName)
			await waitForBrowserCondition(async () => await popup.evaluate(`document.querySelector('main button') !== null`), `${ name } popup content`)
			await popup.evaluate('new Promise((resolve) => setTimeout(resolve, 1000))')
			if (screenshotDirectory !== undefined) {
				await mkdir(screenshotDirectory, { recursive: true })
				await writeFile(path.join(screenshotDirectory, `${ name }.png`), Buffer.from(await popup.captureScreenshot(), 'base64'))
			}
			return { popup, text: await readText(popup) }
		}
		const checkEmbeddedPopup = (name: string, text: string, requester = address('dapp')) => {
			check(text.includes(requester), `${ name }: the address of the requesting site is missing: ${ text }`)
			check(text.toLowerCase().includes(`embedded in ${ address('trusted') }`), `${ name }: the site around it is missing: ${ text }`)
			check(!text.includes(TRUSTED_TITLE), `${ name }: shows the title of the site around it: ${ text }`)
		}
		const readStoredWebsites = async () => await settings.evaluate<Record<string, { readonly title?: string, readonly icon?: string, readonly embeddedIn?: unknown }>>(`(async () => Object.fromEntries(((await browser.storage.local.get('websiteAccess')).websiteAccess ?? []).map(({ website }) => [website.websiteOrigin, website])))()`) ?? {}
		const readTabStates = async () => await settings.evaluate<readonly { readonly origin?: string, readonly iconReason?: string }[]>(`(async () => Object.entries(await browser.storage.local.get(null)).filter(([key]) => key.startsWith('tabState_')).map(([_key, state]) => ({ origin: state.website?.websiteOrigin, iconReason: state.tabIconDetails?.iconReason })))()`) ?? []
		const accountRequest = { method: 'eth_requestAccounts' }

		const nestedPage = await session.openPage(siteUrl('trusted', '/embeds-nested'))
		const nested = await requestAndReadPopup(nestedPage, 'interceptorAccess', 'access-nested', accountRequest)
		checkEmbeddedPopup('nested access', nested.text)
		await nested.popup.close()
		await nestedPage.close()

		if (canInjectIntoSandboxedAndDataFrames(session.browser, session.browserVersion)) {
			const sandboxPage = await session.openPage(siteUrl('trusted', '/embeds-sandbox'))
			const sandbox = await requestAndReadPopup(sandboxPage, 'interceptorAccess', 'access-sandbox', accountRequest)
			checkEmbeddedPopup('sandboxed access', sandbox.text, 'A page without a web address')
			await sandbox.popup.close()
			await sandboxPage.close()
		}

		const page = await session.openPage(siteUrl('trusted', '/embeds-dapp'))
		const access = await requestAndReadPopup(page, 'interceptorAccess', 'access', accountRequest)
		checkEmbeddedPopup('access', access.text)
		await approveBrowserRequest(session, access.popup, APPROVE_ACCESS_SELECTOR)
		await waitForBrowserCondition(async () => (await readStoredWebsites())[address('dapp')] !== undefined, 'stored website access')
		const storedDapp = (await readStoredWebsites())[address('dapp')]
		check(storedDapp?.title === undefined && storedDapp?.icon === undefined && storedDapp?.embeddedIn === undefined, `stored website access has details of the page around it: ${ JSON.stringify(storedDapp) }`)
		const tabStates = await readTabStates()
		check(tabStates.some(({ origin }) => origin === address('trusted')), `the tab is not described by its main page: ${ JSON.stringify(tabStates) }`)
		check(!tabStates.some(({ origin, iconReason }) => origin === address('dapp') || iconReason?.includes(address('dapp')) === true), `an iframe describes the tab: ${ JSON.stringify(tabStates) }`)

		const requests = [
			['transaction', 'confirmTransaction', { method: 'eth_sendTransaction', params: [{ from: ACCOUNT, to: ACCOUNT, value: '0x0', data: '0x' }] }],
			['signature', 'confirmTransaction', { method: 'personal_sign', params: ['0x68656c6c6f', ACCOUNT] }],
			['chain-change', 'changeChain', { method: 'wallet_switchEthereumChain', params: [{ chainId: '0xaa36a7' }] }],
			['add-token', 'watchAsset', { method: 'wallet_watchAsset', params: { type: 'ERC20', options: { address: TOKEN, symbol: 'DAI', decimals: 18 } } }],
		] as const
		for (const [name, popupName, request] of requests) {
			const { popup, text } = await requestAndReadPopup(page, popupName, name, request)
			checkEmbeddedPopup(name, text)
			await popup.close()
		}
		await page.close()

		// The main page is still described by its own title, also when Chrome prerendered it.
		const checkMainPage = async (mainPage: BrowserPage, name: string) => {
			const { popup, text } = await requestAndReadPopup(mainPage, 'interceptorAccess', name, accountRequest)
			check(text.includes(address('trusted')) && text.includes(TRUSTED_TITLE) && !text.toLowerCase().includes('embedded in'), `${ name }: is not described as a main page: ${ text }`)
			await popup.close()
		}
		const mainPage = await session.openPage(siteUrl('trusted', '/'))
		await checkMainPage(mainPage, 'access-main-page')

		// Firefox does not prerender pages.
		if (session.browser === 'chrome') {
			// Chrome does not prerender in a tab with a debugger attached, so this tab is opened by a page and activates the prerendered page itself. The Interceptor learns from this event which page a tab shows.
			await settings.evaluate('(() => { globalThis.loadedUrls = []; browser.tabs.onUpdated.addListener((_tabId, { status }, tab) => { if (status === "complete") globalThis.loadedUrls.push(tab.url) }) })()')
			await mainPage.evaluate(`void open('/prerenders', '_blank', 'noopener')`)
			// The page reports itself loaded only while it is prerendered, and is opened after that. Debugging it earlier would cancel the prerendering.
			await waitForBrowserCondition(async () => await settings.evaluate<boolean>('globalThis.loadedUrls.some((url) => url.endsWith("/prerendered"))') === true, 'the prerendered page to be shown and reported as loaded in its tab')
			const prerenderedPage = await waitForExtensionPage(session, '/prerendered')
			check((await prerenderedPage.evaluate<number>(`performance.getEntriesByType('navigation')[0].activationStart`) ?? 0) > 0, 'the page was not prerendered')
			await checkMainPage(prerenderedPage, 'access-prerendered-main-page')
		}
	} finally { await session.close() }
} finally { await server.stop(true) }
console.warn(JSON.stringify({ ok: failures.length === 0, failures }, undefined, 2))
if (failures.length > 0) throw new Error(`The iframe identity check found ${ failures.length } failures.`)
console.warn('Interceptor shared iframe identity check passed.')
