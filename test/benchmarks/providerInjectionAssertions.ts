export type InjectionObservations = { readonly providerAtFirstPageScript: boolean }
export type ProviderInjectionResult = { readonly providerArrived: boolean | undefined, readonly observations: InjectionObservations | undefined }

// Both browsers register their scripts at document_start, so the provider must exist before the page's first script. The one exception is an MV2 page whose CSP blocks inline scripts: there the provider loads from its extension URL, which the page can outrun.
export function getProviderInjectionFailure({ providerArrived, observations }: ProviderInjectionResult, mayArriveAfterFirstPageScript: boolean) {
	if (providerArrived !== true) return 'the provider never arrived'
	if (observations === undefined) return 'the page did not record its observations'
	if (!observations.providerAtFirstPageScript && !mayArriveAfterFirstPageScript) return 'the page\'s first script ran before the provider'
	return undefined
}
