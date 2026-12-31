import * as funtypes from 'funtypes'
import { EthereumAddress } from './wire-types.js'

// What the extension remembers about a website, independent of how the website was opened.
export type StoredWebsite = funtypes.Static<typeof StoredWebsite>
export const StoredWebsite = funtypes.ReadonlyObject({
	websiteOrigin: funtypes.String,
	icon: funtypes.Union(funtypes.String, funtypes.Undefined),
	title: funtypes.Union(funtypes.String, funtypes.Undefined),
})

export type EmbeddingPage = funtypes.Static<typeof EmbeddingPage>
export const EmbeddingPage = funtypes.ReadonlyObject({
	// Address of the page the tab shows. Undefined when the browser does not reveal it or it has none.
	topPageAddress: funtypes.Union(funtypes.String, funtypes.Undefined),
})

// The website of one request. `embeddedIn` is set only when the website ran inside an iframe of another site; it describes the request, not the website, so it is never kept in website access settings.
export type Website = funtypes.Static<typeof Website>
export const Website = funtypes.Intersect(
	StoredWebsite,
	funtypes.ReadonlyPartial({ embeddedIn: EmbeddingPage }),
)

// Removes what describes only the request. Everything else is kept, so a field added to `StoredWebsite` is stored without a change here.
export function toStoredWebsite({ embeddedIn: _embeddedIn, ...storedWebsite }: Website): StoredWebsite {
	return storedWebsite
}

export type WebsiteAddressAccess = funtypes.Static<typeof WebsiteAddressAccess>
export const WebsiteAddressAccess = funtypes.ReadonlyObject({
	address: EthereumAddress,
	access: funtypes.Boolean,
}).asReadonly()

export type WebsiteAccess = funtypes.Static<typeof WebsiteAccess>
export const WebsiteAccess = funtypes.Intersect(
	funtypes.ReadonlyObject({
		website: StoredWebsite,
		addressAccess: funtypes.Union(funtypes.ReadonlyArray(WebsiteAddressAccess), funtypes.Undefined),
	}),
	funtypes.ReadonlyPartial({
		access: funtypes.Boolean,
		interceptorDisabled: funtypes.Boolean,
		declarativeNetRequestBlockMode: funtypes.Union(funtypes.Literal('block-all'), funtypes.Literal('disabled'))
	})
)

export type WebsiteAccessArray = funtypes.Static<typeof WebsiteAccessArray>
export const WebsiteAccessArray = funtypes.ReadonlyArray(WebsiteAccess)

export type PopupOrTabId = funtypes.Static<typeof PopupOrTabId>
export const PopupOrTabId = funtypes.ReadonlyObject({
	id: funtypes.Number,
	type: funtypes.Union(funtypes.Literal('tab'), funtypes.Literal('popup'))
})
