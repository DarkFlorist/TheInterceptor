import { hasOwnKey } from '../utils/typescript.js'
import type { PopupReplyOption } from '../types/interceptor-reply-messages.js'
import { getHtmlFile, isTopFrameSender } from './backgroundUtils.js'
import { getPopupMessageSenderRequirement, type RestrictedPopupMessageMethod } from '../types/popupMessageProtocol.js'
import type { PopupMessage } from '../types/interceptor-messages.js'

// Authenticate a top-level packaged page using browser-managed sender metadata. JSON and provider messages cannot supply this identity.
export function getPackagedPageOwner(sender: browser.runtime.MessageSender | undefined, extensionId: string, expectedPageUrl: string) {
	if (sender?.id !== extensionId || sender.url === undefined || !isTopFrameSender(sender)) return undefined
	const pageUrl = sender.url.split(/[?#]/u, 1)[0]
	if (pageUrl !== expectedPageUrl) return undefined
	const documentId = 'documentId' in sender && typeof sender.documentId === 'string' ? sender.documentId : undefined
	// Firefox may omit document/tab identity. Canonical page identity survives fragment navigation; the unguessable token still owns each independent request.
	return documentId === undefined ? `${ sender.tab?.id ?? 'extension-page' }:${ sender.frameId ?? 0 }:${ pageUrl }` : `document:${ documentId }`
}

// The protocol owns per-method policy; routing applies this same gate without knowing individual methods.
export function authorizePopupMessage(method: PopupMessage['method'], sender: browser.runtime.MessageSender | undefined) {
	const requirement = getPopupMessageSenderRequirement(method)
	if (requirement === undefined) return { authorized: true as const, callerIdentity: undefined }
	const callerIdentity = getPackagedPageOwner(sender, browser.runtime.id, browser.runtime.getURL(getHtmlFile(requirement.page)))
	return callerIdentity === undefined ? { authorized: false as const, reply: createAuthorizationRejection(method) } : { authorized: true as const, callerIdentity }
}

// The mapped contract makes a new restricted method fail typecheck until authorization supplies its reply.
const authorizationRejections = {
	popup_safeExecution: () => ({ method: 'popup_safeExecution', state: 'error', message: 'Execute proposals from the extension stack page.' } as const),
	popup_importSimulationStack: () => ({ type: 'ImportSimulationStackReply', state: 'error', message: 'Import stacks from the extension stack page.' } as const),
} satisfies Record<RestrictedPopupMessageMethod, () => PopupReplyOption>

function createAuthorizationRejection(method: PopupMessage['method']): PopupReplyOption {
	if (hasOwnKey(authorizationRejections, method)) return authorizationRejections[method]()
	throw new Error(`Authorization rejection requested for unrestricted method ${ method }`)
}
