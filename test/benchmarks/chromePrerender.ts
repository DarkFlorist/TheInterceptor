import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { settleWithin } from '../harness/async.js'
import { isRecord } from '../harness/assertions.js'
import { connectTarget, createTargetPage, launchChromeSession, waitForInterceptorExtensionServiceWorker, waitForRegisteredContentScripts } from './chromeHarness.js'

// Checks in Chrome that a page the browser prerenders stays unconnected until the user opens it, and that its queued request is then answered. Chrome does not prerender from a tab with a debugger attached, so the pages run the check themselves and report to the local server.
const openerPath = '/opener'
const prerenderedPath = '/prerendered'
const prerenderedPageLoadedPath = '/prerendered-page-loaded'
const untilPrerenderedPageLoadedPath = '/until-prerendered-page-loaded'
const resultPath = '/result'
// The opener's requests start after the prerendered page sent its own, so these answered round trips give the background ample time to answer a hidden page that is connected.
const openerRoundTrips = 20

const openerHtml = `<!doctype html><html><head><script type="speculationrules">${ JSON.stringify({ prerender: [{ source: 'list', urls: [prerenderedPath], eagerness: 'immediate' }] }) }</script></head><body><script>(async () => {
	await fetch('${ untilPrerenderedPageLoadedPath }');
	for (let roundTrip = 0; roundTrip < ${ openerRoundTrips }; roundTrip += 1) await window.ethereum.request({ method: 'eth_chainId' });
	location.href = '${ prerenderedPath }';
})()</script></body></html>`
const prerenderedHtml = `<!doctype html><html><body>Prerendered page<script>(async () => {
	const startedPrerendered = document.prerendering === true;
	const answer = window.ethereum.request({ method: 'eth_chainId' });
	await fetch('${ prerenderedPageLoadedPath }');
	const chainId = await answer;
	await fetch('${ resultPath }', { method: 'POST', body: JSON.stringify({ startedPrerendered, chainId, answeredWhilePrerendering: document.prerendering === true }) });
})()</script></body></html>`

async function startPageServer() {
	const prerenderedPageLoaded = Promise.withResolvers<void>()
	const result = Promise.withResolvers<unknown>()
	const server = createServer(async (request, response) => {
		if (request.url === prerenderedPageLoadedPath) prerenderedPageLoaded.resolve()
		if (request.url === untilPrerenderedPageLoadedPath) await prerenderedPageLoaded.promise
		if (request.url === resultPath) result.resolve(JSON.parse(await text(request)))
		const html = request.url === openerPath ? openerHtml : request.url === prerenderedPath ? prerenderedHtml : undefined
		response.writeHead(html === undefined ? 204 : 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
		response.end(html)
	})
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => resolve())
	})
	const address = server.address()
	if (address === null || typeof address === 'string') throw new Error('Could not start the prerender page server')
	return {
		baseUrl: `http://127.0.0.1:${ address.port }`,
		prerenderedPageLoaded: prerenderedPageLoaded.promise,
		result: result.promise,
		close: () => {
			server.close()
			server.closeAllConnections()
		},
	}
}

async function main() {
	const pageServer = await startPageServer()
	try {
		const chrome = await launchChromeSession()
		try {
			const worker = await waitForInterceptorExtensionServiceWorker(chrome.browserDebugPort)
			const workerConnection = await connectTarget(chrome.browserDebugPort, worker.id)
			try { await waitForRegisteredContentScripts(workerConnection, ['inpage', 'inpage2']) } finally { workerConnection.close() }
			await createTargetPage(chrome.browserConnection, `${ pageServer.baseUrl }${ openerPath }`)
			await settleWithin(pageServer.prerenderedPageLoaded, 30_000, 'Chrome did not prerender the page')
			const result = await settleWithin(pageServer.result, 30_000, 'The prerendered page did not get an answer after it was opened')
			if (!isRecord(result) || result.startedPrerendered !== true) throw new Error('Chrome opened the page without prerendering it, so the check proved nothing')
			if (result.answeredWhilePrerendering !== false) throw new Error('The Interceptor answered a page that was still prerendered and hidden')
			if (typeof result.chainId !== 'string') throw new Error(`The opened page got an invalid chain ID: ${ String(result.chainId) }`)
			console.warn('Interceptor Chrome prerender check passed.')
		} finally { await chrome.close() }
	} finally { pageServer.close() }
}

main().catch((error: unknown) => {
	console.error(error)
	process.exit(1)
})
