import type { StoredWebsite, Website } from '../../types/websiteAccessTypes.js'
import { sanitizeStoredWebsiteIcon } from '../../utils/websiteIcons.js'

const NEUTRAL_WEBSITE_ICON = '../img/question-mark-sign.svg'

// Iframes made from inline or sandboxed content, and local files, have no web address of their own.
export const getWebsiteAddressText = ({ websiteOrigin }: StoredWebsite) => websiteOrigin === '' ? 'A page without a web address' : websiteOrigin

export const getWebsiteIcon = ({ icon, embeddedIn }: Website) => sanitizeStoredWebsiteIcon(icon) ?? (embeddedIn === undefined ? undefined : NEUTRAL_WEBSITE_ICON)

// A sandboxed iframe can have the address of the page around it. Naming that address twice would not tell the two apart.
const hasAddressOfTopPage = ({ websiteOrigin, embeddedIn }: Website) => websiteOrigin !== '' && websiteOrigin === embeddedIn?.topPageAddress

export function getEmbeddedInText(website: Website) {
	if (website.embeddedIn === undefined) return undefined
	if (hasAddressOfTopPage(website)) return 'A frame inside the page, not the page itself'
	return `Embedded in ${ website.embeddedIn.topPageAddress ?? 'another page' }`
}

// Tells an embedded site apart from the site around it. Renders nothing for a main page.
export function EmbeddedWebsiteNotice({ website }: { website: Website }) {
	if (website.embeddedIn === undefined) return <></>
	if (hasAddressOfTopPage(website)) return <p class = 'embedded-website-notice'>This request comes from a frame inside <b>{ website.websiteOrigin }</b>, not from the page itself.</p>
	return <p class = 'embedded-website-notice'>
		This request comes from { website.websiteOrigin === '' ? 'a page without a web address' : <b>{ website.websiteOrigin }</b> }, which is embedded in { website.embeddedIn.topPageAddress === undefined ? 'another page' : <b>{ website.embeddedIn.topPageAddress }</b> }.
	</p>
}
