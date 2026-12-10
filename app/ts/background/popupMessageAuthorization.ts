import type { PopupReplyOption } from '../types/interceptor-reply-messages.js'
import { getHtmlFile } from './backgroundUtils.js'
import { getPopupMessageSenderRequirement } from '../types/popupMessageProtocol.js'
import type { PopupMessage } from '../types/interceptor-messages.js'

// Authenticate a top-level packaged page using browser-managed sender metadata. JSON and provider messages cannot supply this identity.
export function getPackagedPageOwner(sender: browser.runtime.MessageSender | undefined, extensionId: string, expectedPageUrl: string) {
	if (sender?.id !== extensionId || sender.url === undefined || (sender.frameId !== undefined && sender.frameId !== 0)) return undefined
	const pageUrl = sender.url.split(/[?#]/u, 1)[0]
	if (pageUrl !== expectedPageUrl) return undefined
	const documentId = 'documentId' in sender && typeof sender.documentId === 'string' ? sender.documentId : undefined
	// Firefox may omit document/tab identity for extension pages; the unguessable review token still owns each independent request.
	return documentId === undefined ? `${ sender.tab?.id ?? 'extension-page' }:${ sender.frameId ?? 0 }:${ sender.url }` : `document:${ documentId }`
}

// The protocol owns per-method policy; routing applies this same gate without knowing individual methods.
export function authorizePopupMessage(method: PopupMessage['method'], sender: browser.runtime.MessageSender | undefined) {
	const requirement = getPopupMessageSenderRequirement(method)
	if (requirement === undefined) return { authorized: true as const, callerIdentity: undefined }
	const callerIdentity = getPackagedPageOwner(sender, browser.runtime.id, browser.runtime.getURL(getHtmlFile(requirement.page)))
	return callerIdentity === undefined ? { authorized: false as const, reply: createAuthorizationRejection(method) } : { authorized: true as const, callerIdentity }
}

// Reply construction belongs to authorization, rather than protocol/page metadata or generic routing.
function createAuthorizationRejection(method: PopupMessage['method']): PopupReplyOption {
	switch (method) {
		case 'popup_importSimulationStack': return { type: 'ImportSimulationStackReply', ok: false, message: 'Import stacks from the extension stack page.' }
		default: throw new Error(`Missing authorization rejection for ${ method }`)
	}
}
