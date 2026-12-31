export type InjectionObservations = { readonly providerAtFirstPageScript: boolean, readonly providerCount: number }
export type ProviderInjectionResult = { readonly providerArrived: boolean | undefined, readonly observations: InjectionObservations | undefined, readonly chainId: string | undefined }

const isFirefoxBefore128 = (browser: string, browserVersion: string) => browser === 'firefox' && Number.parseInt(browserVersion, 10) < 128

// Firefox before 128 runs no extension's content scripts in sandboxed iframes and data: iframes, so no other wallet is there either.
export const canInjectIntoSandboxedAndDataFrames = (browser: string, browserVersion: string) => !isFirefoxBefore128(browser, browserVersion)

// Firefox before 128 cannot register the provider as a MAIN-world content script. On a page whose CSP blocks inline scripts it loads the provider from its extension URL, which the page can outrun.
export function canPageOutrunProvider(browser: string, browserVersion: string, pageCspBlocksInlineScripts: boolean) {
	return isFirefoxBefore128(browser, browserVersion) && pageCspBlocksInlineScripts
}

export function getProviderInjectionFailure({ providerArrived, observations, chainId }: ProviderInjectionResult, mayArriveAfterFirstPageScript: boolean) {
	if (providerArrived !== true) return 'the provider never arrived'
	if (observations === undefined) return 'the page did not record its observations'
	if (!observations.providerAtFirstPageScript && !mayArriveAfterFirstPageScript) return 'the page\'s first script ran before the provider'
	if (observations.providerCount !== 1) return `the page announced ${ observations.providerCount } providers instead of one`
	if (chainId !== '0x1') return `the provider answered eth_chainId with ${ chainId }`
	return undefined
}
