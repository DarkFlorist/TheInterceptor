import type { EmbeddingPage, Website } from '../types/websiteAccessTypes.js'
import { getHostWithPort, isMissingBrowserTargetError, parseUrl } from '../utils/requests.js'
import { reportUnexpectedError } from '../utils/errors.js'
import { isTopFrameSender } from './backgroundUtils.js'
import { retrieveWebsiteDetails } from './iconHandler.js'

// The browser polyfill types do not include these fields. Chrome sets all of them.
type MessageSender = browser.runtime.MessageSender & { readonly origin?: string, readonly documentId?: string, readonly documentLifecycle?: string }

// The polyfill types also lack `documentIds`.
type DocumentScripting = { executeScript(injection: { target: { tabId: number, documentIds: readonly string[] }, func: () => void, injectImmediately: boolean }): Promise<readonly { readonly result?: unknown }[]> }

const isWebUrl = (url: URL) => url.protocol === 'http:' || url.protocol === 'https:'

// An `about:blank` or `about:srcdoc` iframe runs with the origin of the page that created it, so that origin is its address. Sandboxed frames without a web URL have the opaque origin 'null' and keep their own address-less URL.
export function getFrameIdentityUrl(sender: MessageSender & { readonly url: string }) {
	if (isTopFrameSender(sender) || isWebUrl(new URL(sender.url))) return sender.url
	// Firefox before 126 does not tell the origin. The URL of a blob: frame still contains it.
	const origin = parseUrl(sender.origin ?? new URL(sender.url).origin)
	return origin !== undefined && isWebUrl(origin) ? origin.href : sender.url
}

function getTopPageAddress(topPageUrl: string | undefined) {
	const url = parseUrl(topPageUrl)
	if (url === undefined) return undefined
	if (isWebUrl(url)) return getHostWithPort(url.href)
	if (url.protocol === 'file:' || url.host !== '') return `${ url.protocol }//${ url.host }`
	return undefined
}

const getEmbeddingPage = (sender: MessageSender, topPageUrl: string | undefined): EmbeddingPage | undefined => {
	// A sandboxed frame has the origin 'null' even when it was loaded from the site around it, because that site chose not to trust it.
	const frameOrigin = parseUrl(sender.origin === undefined ? sender.url : sender.origin)?.origin
	const isSameSiteAsTopPage = frameOrigin !== undefined && frameOrigin !== 'null' && frameOrigin === parseUrl(topPageUrl)?.origin
	return isSameSiteAsTopPage ? undefined : { topPageAddress: getTopPageAddress(topPageUrl) }
}

// Chrome's answers when the document is already gone, or belongs to a page that extensions may not read.
function isUnavailableDocumentError(error: unknown) {
	if (isMissingBrowserTargetError(error)) return true
	return error instanceof Error && ['No document with id', 'No frame with id', 'Frame with ID', 'Cannot access'].some((start) => error.message.startsWith(start))
}

// Chrome gives the main page a frame ID other than 0 while it is prerendered, and the tab still shows another page. The document itself then tells which pages it is embedded in.
async function getEmbeddingPageOfPrerenderedDocument(sender: MessageSender, tabId: number, documentId: string): Promise<EmbeddingPage | undefined> {
	const readAncestorOrigins = async () => {
		try {
			const scripting: DocumentScripting = browser.scripting
			const [result] = await scripting.executeScript({ target: { tabId, documentIds: [documentId] }, injectImmediately: true, func: () => Array.from(globalThis.location.ancestorOrigins) })
			return result?.result
		} catch (error: unknown) {
			// The site can still ask for access, so an unknown failure is reported and the request is described as embedded, which is the cautious answer.
			if (!isUnavailableDocumentError(error)) await reportUnexpectedError(error, { source: 'requesting_website' })
			return undefined
		}
	}
	const ancestorOrigins = await readAncestorOrigins()
	if (!Array.isArray(ancestorOrigins)) return { topPageAddress: undefined }
	if (ancestorOrigins.length === 0) return undefined
	const topPageOrigin: unknown = ancestorOrigins[ancestorOrigins.length - 1]
	return getEmbeddingPage(sender, typeof topPageOrigin === 'string' ? topPageOrigin : undefined)
}

async function findEmbeddingPage(sender: MessageSender): Promise<EmbeddingPage | undefined> {
	if (isTopFrameSender(sender)) return undefined
	const tabId = sender.tab?.id
	if (sender.documentLifecycle === 'prerender' && sender.documentId !== undefined && tabId !== undefined) {
		return await getEmbeddingPageOfPrerenderedDocument(sender, tabId, sender.documentId)
	}
	return getEmbeddingPage(sender, sender.tab?.url)
}

// The browser only knows the title and icon of the page a tab shows, so a site embedded in another site has neither.
export async function getRequestingWebsite(port: browser.runtime.Port, tabId: number, websiteOrigin: string): Promise<Website> {
	const embeddedIn = port.sender === undefined ? undefined : await findEmbeddingPage(port.sender)
	if (embeddedIn !== undefined) return { websiteOrigin, icon: undefined, title: undefined, embeddedIn }
	return { websiteOrigin, ...await retrieveWebsiteDetails(tabId, websiteOrigin) }
}
