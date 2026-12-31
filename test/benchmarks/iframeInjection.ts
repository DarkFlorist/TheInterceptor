import { approveBrowserRequest, launchBrowserSession, selectedBrowser, waitForBrowserCondition, waitForExtensionPage, type BrowserPage, type BrowserSession } from './browserHarness.js'
import { canInjectIntoSandboxedAndDataFrames, getProviderInjectionFailure, type ProviderInjectionResult } from './providerInjectionAssertions.js'
import { countProviders, recordFirstPageScript, requestChainId } from './providerObservations.js'
import { setInterceptorDisabled } from './siteSetting.js'
import { createBrowserSimulationRpc } from '../fixtures/browserSimulationRpc.js'

// Checks in either browser that every kind of iframe gets one working provider before its first script, that each site in a page follows its own setting, and that one request from an iframe opens one popup.
const ACCOUNT = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045'
const APPROVE_SELECTOR = 'nav.popup-button-row button.is-primary:not(.is-danger)'
// Long enough for a duplicate request to open its own popup or join the queue.
const DUPLICATE_REQUEST_WAIT_MS = 1_500
const rpc = createBrowserSimulationRpc({ safeAddress: 2n, singletonAddress: 3n, ownerAddress: BigInt(ACCOUNT) })

type Site = 'trusted' | 'embedded'
// `blank` cannot have a script of its own, so the page around it adds one after creating it. `replaced-blank` shows about:blank first and then loads a page of the same site, which Firefox treats specially.
const frames: readonly { readonly name: string, readonly site: Site, readonly needsSandboxedOrDataInjection?: true }[] = [
	{ name: 'same-site', site: 'trusted' },
	{ name: 'other-site', site: 'embedded' },
	{ name: 'nested-in-other-site', site: 'trusted' },
	{ name: 'srcdoc', site: 'trusted' },
	{ name: 'blob', site: 'trusted' },
	{ name: 'blank', site: 'trusted' },
	{ name: 'replaced-blank', site: 'trusted' },
	{ name: 'sandboxed', site: 'trusted', needsSandboxedOrDataInjection: true },
	{ name: 'sandboxed-srcdoc', site: 'trusted', needsSandboxedOrDataInjection: true },
	{ name: 'data', site: 'trusted', needsSandboxedOrDataInjection: true },
]

// Reports what the frame saw to the main page, and sends the requests that the main page asks for.
const frameScript = (name: string) => `${ recordFirstPageScript };
(async () => {
	await new Promise((resolve) => setTimeout(resolve, 500));
	const providerArrived = window.ethereum?.isInterceptor === true;
	const providerCount = ${ countProviders };
	const chainId = providerArrived ? await ${ requestChainId } : undefined;
	top.postMessage({ report: ${ JSON.stringify(name) }, result: { providerArrived, chainId, observations: { ...window.injectionObservations, providerCount } } }, '*');
})();
addEventListener('message', async ({ data }) => {
	if (data?.request === undefined) return;
	const reply = await ethereum.request(data.request).then((result) => ({ result }), (error) => ({ error: error.message }));
	top.postMessage({ replyFrom: ${ JSON.stringify(name) }, reply }, '*');
});`
const page = (body: string) => `<!doctype html><html><head></head><body>${ body }</body></html>`
const framePage = (name: string) => `<!doctype html><html><head><script>${ frameScript(name) }</script></head><body>${ name }</body></html>`
const attribute = (html: string) => html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
const scriptString = (text: string) => JSON.stringify(text).replaceAll('</', '<\\/')

function mainPage(embeddedSite: string) {
	return page(`<script>
window.reports = {};
window.replies = [];
addEventListener('message', ({ data }) => {
	if (data?.report !== undefined) window.reports[data.report] = data.result;
	if (data?.replyFrom !== undefined) window.replies.push(data);
});
</script>
<iframe name="same-site" src="/frame?name=same-site"></iframe>
<iframe name="other-site" src="${ embeddedSite }/frame?name=other-site"></iframe>
<iframe src="${ embeddedSite }/embeds-trusted"></iframe>
<iframe srcdoc="${ attribute(framePage('srcdoc')) }"></iframe>
<iframe sandbox="allow-scripts" src="/frame?name=sandboxed"></iframe>
<iframe sandbox="allow-scripts" srcdoc="${ attribute(framePage('sandboxed-srcdoc')) }"></iframe>
<iframe src="data:text/html,${ encodeURIComponent(framePage('data')) }"></iframe>
<script>
const addFrame = (src) => { const iframe = document.createElement('iframe'); if (src !== undefined) iframe.src = src; document.body.append(iframe); return iframe };
addFrame(URL.createObjectURL(new Blob([${ scriptString(framePage('blob')) }], { type: 'text/html' })));
addFrame().src = '/frame?name=replaced-blank';
const blank = addFrame();
addEventListener('load', () => { const script = blank.contentDocument.createElement('script'); script.textContent = ${ scriptString(frameScript('blank')) }; blank.contentDocument.body.append(script) });
</script>`)
}

function startServer() {
	return Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
		const url = new URL(request.url)
		if (request.method === 'POST') {
			const value: unknown = await request.json()
			if (typeof value !== 'object' || value === null || !('id' in value) || typeof value.id !== 'number' || !('method' in value) || typeof value.method !== 'string') throw new Error('Invalid RPC request')
			return Response.json({ jsonrpc: '2.0', id: value.id, result: await rpc.handleRpcRequest({ id: value.id, method: value.method, params: 'params' in value && Array.isArray(value.params) ? value.params : [] }) })
		}
		const siteUrl = (site: Site) => `http://${ site }.localhost:${ url.port }`
		const html = (() => {
			switch (url.pathname) {
				case '/': return mainPage(siteUrl('embedded'))
				case '/embeds-trusted': return page(`<iframe src="${ siteUrl('trusted') }/frame?name=nested-in-other-site"></iframe>`)
				case '/frame': return framePage(url.searchParams.get('name') ?? '')
				case '/embeds-other-port': return page(`<iframe src="http://embedded.localhost:${ url.searchParams.get('port') }/frame?name=other-port"></iframe><script>window.reports = {}; addEventListener('message', ({ data }) => { window.reports[data.report] = data.result })</script>`)
				default: return undefined
			}
		})()
		if (html === undefined) return new Response(undefined, { status: 404 })
		return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })
	} })
}

const failures: string[] = []
const server = startServer()
const otherPortServer = startServer()
const siteUrl = (site: Site) => `http://${ site }.localhost:${ server.port }`

async function readReports(mainPage: BrowserPage, expectedCount: number) {
	let reports: Record<string, ProviderInjectionResult> = {}
	await waitForBrowserCondition(async () => {
		reports = await mainPage.evaluate<Record<string, ProviderInjectionResult>>('window.reports') ?? {}
		return Object.keys(reports).length === expectedCount
	}, 'a report from every iframe')
	return reports
}

async function checkFrames(session: BrowserSession, label: string, disabledSite: Site | undefined) {
	const mainPage = await session.openPage(`${ siteUrl('trusted') }/`)
	const reports = await readReports(mainPage, frames.length)
	for (const { name, site, needsSandboxedOrDataInjection } of frames) {
		const report = reports[name]
		if (report === undefined) throw new Error(`Missing the report of ${ name }`)
		const expectsProvider = site !== disabledSite && (needsSandboxedOrDataInjection !== true || canInjectIntoSandboxedAndDataFrames(session.browser, session.browserVersion))
		if (expectsProvider) {
			const failure = getProviderInjectionFailure(report, false)
			if (failure !== undefined) failures.push(`${ label }, ${ name }: ${ failure }`)
		}
		else if (report.providerArrived !== false) failures.push(`${ label }, ${ name }: got a provider`)
	}
	await mainPage.close()
}

async function setSiteDisabled(session: BrowserSession, extensionPage: BrowserPage, site: Site, interceptorDisabled: boolean) {
	const { host } = new URL(siteUrl(site))
	await setInterceptorDisabled(extensionPage, host, interceptorDisabled)
	await waitForBrowserCondition(async () => {
		const page = await session.openPage(`${ siteUrl(site) }/frame?name=setting`)
		// A page that is being reloaded has no observations yet.
		try { return await page.evaluate<boolean>('window.injectionObservations?.providerAtFirstPageScript') === !interceptorDisabled } finally { await page.close() }
	}, `the provider ${ interceptorDisabled ? 'missing from' : 'back on' } ${ host }`)
}

async function checkSiteSettings(session: BrowserSession, extensionPage: BrowserPage) {
	for (const site of ['trusted', 'embedded'] as const) {
		await setSiteDisabled(session, extensionPage, site, true)
		await checkFrames(session, `with ${ site } disabled`, site)
		if (site === 'embedded') {
			const page = await session.openPage(`${ siteUrl('trusted') }/embeds-other-port?port=${ otherPortServer.port }`)
			const failure = getProviderInjectionFailure((await readReports(page, 1))['other-port'] ?? { providerArrived: undefined, observations: undefined, chainId: undefined }, false)
			if (failure !== undefined) failures.push(`with embedded disabled, the same host on another port: ${ failure }`)
			await page.close()
		}
		await setSiteDisabled(session, extensionPage, site, false)
	}
}

async function checkPopups(session: BrowserSession, extensionPage: BrowserPage) {
	const mainPage = await session.openPage(`${ siteUrl('trusted') }/`)
	await readReports(mainPage, frames.length)
	const sendRequest = async (frameName: string, request: { readonly method: string, readonly params?: readonly unknown[] }) => await mainPage.evaluate(`frames[${ JSON.stringify(frameName) }].postMessage(${ JSON.stringify({ request }) }, '*')`)
	const countPopups = async (name: string) => (await session.pages()).filter(({ url }) => url.includes(name)).length
	const countReplies = async () => await mainPage.evaluate<number>('window.replies.length') ?? 0
	const expectPending = async (label: string, popupName: string, storageKey: string, expectedCount: number) => {
		const countPending = async () => await extensionPage.evaluate<number>(`browser.storage.local.get('${ storageKey }').then((stored) => stored['${ storageKey }']?.length ?? 0)`)
		await waitForBrowserCondition(async () => (await countPending() ?? 0) >= expectedCount && await countPopups(popupName) > 0, `the popup of ${ label }`)
		await new Promise((resolve) => setTimeout(resolve, DUPLICATE_REQUEST_WAIT_MS))
		const [pendingCount, popupCount] = [await countPending(), await countPopups(popupName)]
		if (pendingCount !== expectedCount || popupCount !== 1) failures.push(`${ label }: ${ popupCount } popups with ${ pendingCount } requests instead of one popup with ${ expectedCount }`)
		return await waitForExtensionPage(session, popupName)
	}
	const accountRequest = { method: 'eth_requestAccounts' }

	await sendRequest('other-site', accountRequest)
	const access = await expectPending('one access request', 'interceptorAccess', 'pendingInterceptorAccessRequests', 1)
	await approveBrowserRequest(session, access, APPROVE_SELECTOR)
	await waitForBrowserCondition(async () => await countReplies() === 1 && await countPopups('interceptorAccess') === 0, 'the approved access request')

	await sendRequest('other-site', { method: 'personal_sign', params: ['0x68656c6c6f', ACCOUNT] })
	const signature = await expectPending('one signature request', 'confirmTransaction', 'pendingTransactionsAndMessages', 1)
	await signature.close()
	await waitForBrowserCondition(async () => await countReplies() === 2, 'the closed signature request')

	// The iframe of the site that already has access is answered without a popup, so only the other site waits in the one popup.
	await sendRequest('same-site', accountRequest)
	await sendRequest('other-site', accountRequest)
	const secondAccess = await expectPending('requests from two iframes', 'interceptorAccess', 'pendingInterceptorAccessRequests', 1)
	await approveBrowserRequest(session, secondAccess, APPROVE_SELECTOR)
	await waitForBrowserCondition(async () => await countReplies() === 4, 'the requests from two iframes')
	await new Promise((resolve) => setTimeout(resolve, DUPLICATE_REQUEST_WAIT_MS))
	const replies = await mainPage.evaluate<{ readonly replyFrom: string, readonly reply: { readonly result?: unknown, readonly error?: string } }[]>('window.replies') ?? []
	const answers = replies.map(({ replyFrom, reply }) => `${ replyFrom }: ${ reply.error === undefined ? 'approved' : 'rejected' }`)
	const expectedAnswers = ['other-site: approved', 'other-site: rejected']
	if (JSON.stringify(answers.slice(0, 2)) !== JSON.stringify(expectedAnswers) || JSON.stringify(answers.slice(2).sort()) !== JSON.stringify(['other-site: approved', 'same-site: approved'])) failures.push(`the iframes got other answers than expected: ${ JSON.stringify(replies) }`)
	if (await countPopups('interceptorAccess') !== 0) failures.push('an access popup opened again after every request was answered')
	await mainPage.close()
}

let browserVersion = ''
try {
	const session = await launchBrowserSession(selectedBrowser())
	browserVersion = session.browserVersion
	try {
		const extensionPage = await session.openExtensionPage('html/settingsView.html')
		await extensionPage.evaluate(`(async () => { await browser.runtime.sendMessage({ method: 'popup_changeActiveRpc', data: ${ JSON.stringify({ name: 'Local RPC', chainId: '0x1', httpsRpc: `http://127.0.0.1:${ server.port }/rpc`, currencyName: 'Ether', currencyTicker: 'ETH', primary: true, minimized: true }) } }) })()`)
		// The background registers the scripts during startup, and an open page does not get them afterwards.
		await waitForBrowserCondition(async () => {
			const page = await session.openPage(`${ siteUrl('trusted') }/frame?name=warmup`)
			try { return await page.evaluate<boolean>('window.injectionObservations.providerAtFirstPageScript') } finally { await page.close() }
		}, 'the provider in a test page')
		for (let load = 0; load < 3; load += 1) await checkFrames(session, `load ${ load }`, undefined)
		await checkPopups(session, extensionPage)
		await checkSiteSettings(session, extensionPage)
	} finally { await session.close() }
} finally { await Promise.all([server.stop(true), otherPortServer.stop(true)]) }
console.warn(JSON.stringify({ ok: failures.length === 0, browserVersion: `${ selectedBrowser() }: ${ browserVersion }`, failures }, undefined, 2))
if (failures.length > 0) throw new Error(`The iframe injection check found ${ failures.length } failures.`)
console.warn('Interceptor shared iframe injection check passed.')
