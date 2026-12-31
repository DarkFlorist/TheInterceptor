// Expressions that the browser checks run inside a page to see which providers it has.

// Must be the page's first script.
export const recordFirstPageScript = 'window.injectionObservations = { providerAtFirstPageScript: window.ethereum?.isInterceptor === true }'

// Every provider in the page answers an EIP-6963 request once, so the answers count the providers.
export const countProviders = `(() => { let providerCount = 0; const count = (event) => { if (event.detail.provider.isInterceptor === true) providerCount += 1 }; window.addEventListener('eip6963:announceProvider', count); window.dispatchEvent(new Event('eip6963:requestProvider')); window.removeEventListener('eip6963:announceProvider', count); return providerCount })()`

// The reply crosses the content script bridge, so it also shows that the page has a working bridge.
export const requestChainId = 'Promise.race([Promise.resolve(window.ethereum?.request({ method: \'eth_chainId\' })), new Promise((resolve) => setTimeout(() => resolve(\'no reply\'), 10000))])'
