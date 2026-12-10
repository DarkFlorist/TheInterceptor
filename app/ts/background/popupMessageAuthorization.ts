// Only packaged stack pages can use the import channel. JSON files and provider/content-script messages are data, never privileged UI commands or human-consent evidence.
export function getImportedSafeReviewOwner(sender: browser.runtime.MessageSender | undefined, extensionId: string, expectedStackPageUrl: string) {
	if (sender?.id !== extensionId || sender.url === undefined || (sender.frameId !== undefined && sender.frameId !== 0)) return undefined
	const pageUrl = sender.url.split(/[?#]/u, 1)[0]
	if (pageUrl !== expectedStackPageUrl) return undefined
	const documentId = 'documentId' in sender && typeof sender.documentId === 'string' ? sender.documentId : undefined
	// Firefox may omit document/tab identity for extension pages; the unguessable review token still owns each independent request.
	return documentId === undefined ? `${ sender.tab?.id ?? 'extension-page' }:${ sender.frameId ?? 0 }:${ sender.url }` : `document:${ documentId }`
}

