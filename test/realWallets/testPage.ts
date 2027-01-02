import { waitForBrowserCondition } from '../benchmarks/browserHarness.js'
import type { BrowserPage } from '../benchmarks/browserTypes.js'
import { USER_INTERFACE_TIMEOUT_MS } from './pageControls.js'

type ProviderAtFirstScript = 'interceptor' | 'another provider' | 'nothing'
type RequestOutcome = { readonly status: 'pending' } | { readonly status: 'fulfilled', readonly result: unknown } | { readonly status: 'rejected', readonly code: unknown, readonly message: string }

// The page behaves like a website: its first script notes which provider it can see, and later requests go through window.ethereum. The announced wallets are only used to prepare a wallet before the test.
const firstPageScript = `
	const describeProvider = () => window.ethereum === undefined ? 'nothing' : window.ethereum.isInterceptor === true ? 'interceptor' : 'another provider';
	window.providerAtFirstScript = describeProvider();
	window.describeProvider = describeProvider;
	window.announcedWallets = {};
	addEventListener('eip6963:announceProvider', ({ detail }) => { window.announcedWallets[detail.info.rdns] = detail.provider });
	dispatchEvent(new Event('eip6963:requestProvider'));
	window.requests = {};
	window.startRequest = (id, provider, request) => {
		window.requests[id] = { status: 'pending' };
		provider.request(request).then(
			(result) => { window.requests[id] = { status: 'fulfilled', result } },
			(error) => { window.requests[id] = { status: 'rejected', code: error?.code, message: String(error?.message ?? error) } },
		);
	};
`
const pageHtml = `<!doctype html><html><head><meta charset="utf-8"><script>${ firstPageScript }</script><title>Real wallet test page</title></head><body>Real wallet test page</body></html>`

export function startTestPageServer() {
	// Browsers resolve every name under localhost to this machine. Each server uses its own name because Ambire tells websites apart by host name and ignores the port.
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(pageHtml, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }) })
	return {
		websiteUrl: `http://website-${ server.port }.localhost:${ server.port }/`,
		walletPreparationUrl: `http://localhost:${ server.port }/`,
		stop: async () => { await server.stop(true) },
	}
}

export const readProviderAtFirstScript = async (page: BrowserPage) => await page.evaluate<ProviderAtFirstScript>('window.providerAtFirstScript')

export async function waitForInterceptorProvider(page: BrowserPage) {
	await waitForBrowserCondition(async () => await page.evaluate<boolean>(`window.describeProvider() === 'interceptor'`), 'the Interceptor provider on the test page', USER_INTERFACE_TIMEOUT_MS)
}

export type PageRequest = { readonly settled: () => Promise<boolean>, readonly outcome: () => Promise<Exclude<RequestOutcome, { status: 'pending' }>> }

// Starts a request without waiting for it, because approving it happens in other windows. A request is sent exactly once.
export async function startRequest(page: BrowserPage, method: string, params: readonly unknown[] = [], announcedWallet?: string): Promise<PageRequest> {
	const id = crypto.randomUUID()
	const provider = announcedWallet === undefined ? 'window.ethereum' : `window.announcedWallets[${ JSON.stringify(announcedWallet) }]`
	await waitForBrowserCondition(async () => await page.evaluate<boolean>(`${ provider } !== undefined`), `${ provider } on the test page`, USER_INTERFACE_TIMEOUT_MS)
	await page.evaluate(`window.startRequest(${ JSON.stringify(id) }, ${ provider }, ${ JSON.stringify({ method, params }) })`)
	const read = async () => {
		const outcome = await page.evaluate<RequestOutcome>(`window.requests[${ JSON.stringify(id) }]`)
		if (outcome === undefined) throw new Error(`The page lost its ${ method } request`)
		return outcome
	}
	return {
		settled: async () => (await read()).status !== 'pending',
		outcome: async () => {
			await waitForBrowserCondition(async () => (await read()).status !== 'pending', `the page's ${ method } request to settle`, USER_INTERFACE_TIMEOUT_MS)
			const outcome = await read()
			if (outcome.status === 'pending') throw new Error(`${ method } became pending again`)
			return outcome
		},
	}
}
