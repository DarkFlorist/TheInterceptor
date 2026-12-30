import type { InterceptorErrorDiagnostic } from '../types/errorDiagnostics.js'
import type { UnexpectedErrorOccured } from '../types/interceptor-reply-messages.js'
import { Semaphore } from '../utils/semaphore.js'
import { claimStorageKeys } from '../utils/ownedStorage.js'
import { browserStorageLocalGet, browserStorageLocalSafeParseGet } from '../utils/storageUtils.js'

const storage = claimStorageKeys(['interceptorErrorDiagnostics', 'latestUnexpectedError'])

const MAX_INTERCEPTOR_ERROR_DIAGNOSTICS = 50
const interceptorErrorDiagnosticsSemaphore = new Semaphore(1)

export async function getInterceptorErrorDiagnostics(): Promise<readonly InterceptorErrorDiagnostic[]> {
	try {
		return (await browserStorageLocalGet('interceptorErrorDiagnostics'))?.interceptorErrorDiagnostics ?? []
	} catch (error) {
		console.warn('interceptorErrorDiagnostics were corrupt:')
		console.warn(error)
		await storage.remove('interceptorErrorDiagnostics')
		return []
	}
}

export async function appendInterceptorErrorDiagnostic(diagnostic: InterceptorErrorDiagnostic) {
	await interceptorErrorDiagnosticsSemaphore.execute(async () => {
		const diagnostics = await getInterceptorErrorDiagnostics()
		await storage.set({
			interceptorErrorDiagnostics: [...diagnostics, diagnostic].slice(-MAX_INTERCEPTOR_ERROR_DIAGNOSTICS),
		})
	})
}

export async function clearInterceptorErrorDiagnostics() {
	await storage.remove('interceptorErrorDiagnostics')
}

export async function setLatestUnexpectedError(latestUnexpectedError: UnexpectedErrorOccured | undefined) {
	if (latestUnexpectedError === undefined) return await storage.remove('latestUnexpectedError')
	return await storage.set({ latestUnexpectedError })
}

export async function getLatestUnexpectedError(): Promise<UnexpectedErrorOccured | undefined> {
	const { latestUnexpectedError: rawError } = await browser.storage.local.get('latestUnexpectedError')
	const parsedError = await browserStorageLocalSafeParseGet('latestUnexpectedError')
	if (parsedError?.latestUnexpectedError !== undefined) return parsedError.latestUnexpectedError
	if (rawError === undefined) return undefined
	console.warn('latestUnexpectedError was corrupt:')
	console.warn(rawError)
	await storage.remove('latestUnexpectedError')
	return undefined
}
