import { canPageOutrunProvider, getProviderInjectionFailure, type ProviderInjectionResult } from './providerInjectionAssertions.js'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { launchBrowserSession, selectedBrowser, waitForBrowserCondition, type BrowserSession } from './browserHarness.js'

// Checks in either browser that the provider exists before a page's own scripts run, and that disabling the Interceptor for a site leaves out exactly that host and port.
const firstPageScript = 'window.injectionObservations = { providerAtFirstPageScript: window.ethereum?.isInterceptor === true }'
const firstPageScriptHash = createHash('sha256').update(firstPageScript).digest('base64')
const pageHtml = `<!doctype html><html><head><script>${ firstPageScript }</script></head><body>Interceptor provider injection check</body></html>`
// The strict policy allows only the page's own first script, so the provider cannot rely on inline scripts.
const strictCspPath = '/strict-csp'
const pagePaths = ['/no-csp', strictCspPath]
const strictContentSecurityPolicy = `script-src 'self' 'sha256-${ firstPageScriptHash }'`
const pageLoadsPerPath = 5

// Polls for the provider so a page where it arrives late, or never, is told apart from one where it arrived in time.
const waitForInterceptorProvider = 'new Promise((resolve) => { const startedAt = Date.now(); const poll = () => { if (window.ethereum?.isInterceptor === true) resolve(true); else if (Date.now() - startedAt > 10000) resolve(false); else setTimeout(poll, 50) }; poll() })'

// Every provider in the page answers an EIP-6963 request once, so the answers count the providers.
const countProviders = `(() => { let providerCount = 0; const count = (event) => { if (event.detail.provider.isInterceptor === true) providerCount += 1 }; window.addEventListener('eip6963:announceProvider', count); window.dispatchEvent(new Event('eip6963:requestProvider')); window.removeEventListener('eip6963:announceProvider', count); return providerCount })()`
// The reply crosses the content script bridge, so it also shows that the page has a working bridge.
const requestChainId = 'Promise.race([Promise.resolve(window.ethereum?.request({ method: \'eth_chainId\' })), new Promise((resolve) => setTimeout(() => resolve(\'no reply\'), 10000))])'

type PageResult = ProviderInjectionResult & { readonly path: string, readonly load: number }

async function startPageServer() {
	const server = createServer((request, response) => {
		const path = request.url?.split('?')[0] ?? ''
		if (!pagePaths.includes(path)) {
			response.writeHead(404, { 'Cache-Control': 'no-store' })
			response.end()
			return
		}
		response.writeHead(200, {
			'Content-Type': 'text/html; charset=utf-8',
			'Cache-Control': 'no-store',
			...path === strictCspPath ? { 'Content-Security-Policy': strictContentSecurityPolicy } : {},
		})
		response.end(pageHtml)
	})
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => resolve())
	})
	const address = server.address()
	if (address === null || typeof address === 'string') throw new Error('Could not start the provider injection page server')
	return {
		baseUrl: `http://127.0.0.1:${ address.port }`,
		close: async () => await new Promise<void>((resolve) => server.close(() => resolve())),
	}
}

async function loadHasProvider(session: BrowserSession, url: string) {
	const page = await session.openPage(url)
	try {
		return await page.evaluate<boolean>('window.injectionObservations.providerAtFirstPageScript')
	} finally { await page.close() }
}

// Uses the popup's own message, so storage, script registration and exclusion all run as they do for a user.
async function checkDisabledSite(session: BrowserSession, disabledBaseUrl: string, otherPortBaseUrl: string) {
	const { host } = new URL(disabledBaseUrl)
	const extensionPage = await session.openExtensionPage('html/settingsView.html')
	const setDisabled = async (interceptorDisabled: boolean) => {
		await extensionPage.evaluate(`(async () => { await browser.runtime.sendMessage(${ JSON.stringify({ method: 'popup_setDisableInterceptor', data: { website: { websiteOrigin: host }, interceptorDisabled } }) }) })()`)
		// The scripts are replaced after the setting is stored, so load the page until it reflects the change.
		await waitForBrowserCondition(async () => await loadHasProvider(session, `${ disabledBaseUrl }/no-csp`) === !interceptorDisabled, `the provider ${ interceptorDisabled ? 'missing from' : 'back on' } ${ host }`)
	}
	const failures: string[] = []
	await setDisabled(true)
	if (await loadHasProvider(session, `${ disabledBaseUrl }${ strictCspPath }`)) failures.push('a disabled site got the provider on its page with a strict CSP')
	if (await loadHasProvider(session, `${ disabledBaseUrl.replace('//', '//user:secret@') }/no-csp`)) failures.push('a disabled site got the provider when its URL had credentials')
	for (const path of ['/no-csp', `/no-csp?next=@${ host }/`]) {
		if (!await loadHasProvider(session, `${ otherPortBaseUrl }${ path }`)) failures.push(`disabling ${ host } also removed the provider from ${ otherPortBaseUrl }${ path }`)
	}
	await setDisabled(false)
	await extensionPage.close()
	return failures
}

async function main() {
	const pageServer = await startPageServer()
	const otherPortPageServer = await startPageServer()
	const disabledSiteFailures: string[] = []
	const results: PageResult[] = []
	let browserVersion = ''
	try {
		const session = await launchBrowserSession(selectedBrowser())
		browserVersion = session.browserVersion
		try {
			// The background registers the scripts during startup, and an open page does not get them afterwards, so load new pages until one has the provider before measuring.
			await waitForBrowserCondition(async () => await loadHasProvider(session, `${ pageServer.baseUrl }/no-csp?warmup`) === true, 'the provider in a test page')
			for (const path of pagePaths) {
				for (let load = 0; load < pageLoadsPerPath; load += 1) {
					const page = await session.openPage(`${ pageServer.baseUrl }${ path }?load=${ load }`)
					const providerArrived = await page.evaluate<boolean>(waitForInterceptorProvider)
					const providerCount = await page.evaluate<number>(countProviders)
					const chainId = providerArrived === true ? await page.evaluate<string>(requestChainId) : undefined
					const observations = await page.evaluate<string>('JSON.stringify(window.injectionObservations)')
					results.push({ path, load, providerArrived, chainId, observations: observations === undefined ? undefined : { ...JSON.parse(observations), providerCount } })
					await page.close()
				}
			}
			disabledSiteFailures.push(...await checkDisabledSite(session, pageServer.baseUrl, otherPortPageServer.baseUrl))
		} finally { await session.close() }
	} finally { await Promise.all([pageServer.close(), otherPortPageServer.close()]) }
	const injectionFailures = results.flatMap((result) => {
		const failure = getProviderInjectionFailure(result, canPageOutrunProvider(selectedBrowser(), browserVersion, result.path === strictCspPath))
		return failure === undefined ? [] : [`${ result.path } load ${ result.load }: ${ failure }`]
	})
	const failures = [...injectionFailures, ...disabledSiteFailures]
	console.warn(JSON.stringify({ ok: failures.length === 0, browserVersion: `${ selectedBrowser() }: ${ browserVersion }`, failures, results }, undefined, 2))
	if (failures.length > 0) throw new Error(`The provider injection check found ${ failures.length } failures.`)
	console.warn('Interceptor shared provider injection check passed.')
}

main().catch((error: unknown) => {
	console.error(error)
	process.exit(1)
})
