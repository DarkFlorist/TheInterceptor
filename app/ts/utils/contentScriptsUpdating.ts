import { getHostWithPort } from './requests.js'
import { createWorkflowStepsError, reportUnexpectedError } from './errors.js'
import { getManifestV2IsolatedWorldInjections, getPageWorldScriptPaths } from './contentScriptInjectionArtifacts.js'
import type { ContentScriptRegistrationConfiguration } from './contentScriptInjectionConfiguration.js'

const injectableSitesWildcard = ['file://*/*', 'http://*/*', 'https://*/*']
const asRootRelativePaths = (paths: readonly string[]) => paths.map((scriptPath) => `/${ scriptPath }`)
const haveSameScriptFiles = (first: readonly string[] | undefined, second: readonly string[] | undefined) => {
	if (first === undefined || second === undefined) return first === second
	return first.length === second.length && first.every((scriptPath, index) => scriptPath === second[index])
}

// A match pattern without a port matches every port of its host, while one with a port compares it with the URL's effective port, so naming the default port too keeps the pattern to that one origin. Chrome rejects a port after the * scheme, so each pattern names its scheme.
function getExactOriginMatchPattern(url: URL) {
	const defaultPort = url.protocol === 'https:' ? '443' : '80'
	return `${ url.protocol }//${ url.hostname }:${ url.port === '' ? defaultPort : url.port }/*`
}

// Website access, including a disabled Interceptor, is stored per getHostWithPort origin and compared as an exact string, as the MV2 injection also does. A disabled site is excluded on exactly the URLs with that origin: excluding its subdomains or other ports too would leave pages that the popup and the access policy treat as enabled without the Interceptor provider (#1701).
function getManifestV3ExcludeMatchesForOrigin(origin: string) {
	if (origin === '') return ['file:///*']
	try {
		const hasExplicitScheme = origin.includes('://')
		const url = new URL(hasExplicitScheme ? origin : `http://${ origin }`)
		if (url.protocol === 'file:') return url.hostname === '' ? ['file:///*'] : []
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return []
		if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') return []
		if (url.hostname === '') return []
		// URL parsing keeps a * in a hostname, also one decoded from %2A, but a match pattern reads a leading *. as every subdomain and rejects a * anywhere else, which fails the whole registration, so no pattern can name such a host exactly.
		if (url.hostname.includes('*')) return []
		if (hasExplicitScheme) return [getExactOriginMatchPattern(url)]
		// Keep each scheme whose URLs getHostWithPort maps back to this origin. It leaves out a scheme's default port, so for example a stored port 80 only comes from an https URL.
		return ['http:', 'https:']
			.map((scheme) => new URL(`${ scheme }//${ origin }/`))
			.filter((schemeUrl) => getHostWithPort(schemeUrl.href) === origin)
			.map(getExactOriginMatchPattern)
	} catch {
		return []
	}
}

export function getManifestV3ExcludeMatches(origins: readonly string[]) {
	const patterns = new Set<string>()
	for (const origin of origins) {
		for (const pattern of getManifestV3ExcludeMatchesForOrigin(origin)) patterns.add(pattern)
	}
	return [...patterns]
}

export const updateContentScriptInjectionStrategyManifestV3 = async ({ injectionSites: { interceptorDisabledSites }, pageWorldProvider: { metamaskCompatibilityMode } }: ContentScriptRegistrationConfiguration) => {
	const excludeMatches = getManifestV3ExcludeMatches(interceptorDisabledSites)
	type RegisteredContentScript = Parameters<typeof browser.scripting.registerContentScripts>[0][0]
	let previousRegisteredContentScripts: RegisteredContentScript[] | undefined
	let registrationMutationStarted = false
	try {
		// The browser polyfill types do not expose Chrome's MAIN world or matchOriginAsFallback options.
		type FixedContentScript = RegisteredContentScript & { world?: 'MAIN' | 'ISOLATED', matchOriginAsFallback: boolean }
		const contentScripts: FixedContentScript[] = [{
			id: 'inpage2',
			allFrames: true,
			matches: injectableSitesWildcard,
			excludeMatches,
			js: ['/vendor/webextension-polyfill/dist/browser-polyfill.js', '/inpage/js/listenContentScript.js', '/inpage/js/listenContentScriptBootstrap.js'],
			runAt: 'document_start',
			matchOriginAsFallback: true
		}, {
			id: 'inpage',
			allFrames: true,
			matches: injectableSitesWildcard,
			excludeMatches,
			js: asRootRelativePaths(getPageWorldScriptPaths(metamaskCompatibilityMode)),
			runAt: 'document_start',
			world: 'MAIN',
			matchOriginAsFallback: true
		}]
		const registeredContentScripts = await browser.scripting.getRegisteredContentScripts()
		previousRegisteredContentScripts = registeredContentScripts
		const registeredContentScriptsById = new Map(registeredContentScripts.map((registration) => [registration.id, registration]))
		const desiredContentScriptIds = new Set(contentScripts.map(({ id }) => id))
		const replacementContentScripts = contentScripts.filter(({ id, js }) => {
			const registered = registeredContentScriptsById.get(id)
			return registered !== undefined && !haveSameScriptFiles(registered.js, js)
		})
		const replacementContentScriptIds = new Set(replacementContentScripts.map(({ id }) => id))
		const missingContentScripts = contentScripts.filter(({ id }) => !registeredContentScriptsById.has(id) || replacementContentScriptIds.has(id))
		const existingContentScripts = contentScripts.filter(({ id }) => registeredContentScriptsById.has(id) && !replacementContentScriptIds.has(id))
		const obsoleteContentScriptIds = registeredContentScripts.map(({ id }) => id).filter((id) => !desiredContentScriptIds.has(id))
		if (replacementContentScriptIds.size > 0) {
			registrationMutationStarted = true
			await browser.scripting.unregisterContentScripts({ ids: [...replacementContentScriptIds] })
		}
		if (missingContentScripts.length > 0) {
			registrationMutationStarted = true
			await browser.scripting.registerContentScripts(missingContentScripts)
		}
		if (existingContentScripts.length > 0) {
			registrationMutationStarted = true
			await browser.scripting.updateContentScripts(existingContentScripts)
		}
		if (obsoleteContentScriptIds.length > 0) {
			registrationMutationStarted = true
			await browser.scripting.unregisterContentScripts({ ids: obsoleteContentScriptIds })
		}
		return true
	} catch (error: unknown) {
		if (registrationMutationStarted && previousRegisteredContentScripts !== undefined) {
			try {
				const currentRegisteredContentScripts = await browser.scripting.getRegisteredContentScripts()
				const currentRegisteredContentScriptIds = currentRegisteredContentScripts.map(({ id }) => id)
				if (currentRegisteredContentScriptIds.length > 0) await browser.scripting.unregisterContentScripts({ ids: currentRegisteredContentScriptIds })
				if (previousRegisteredContentScripts.length > 0) await browser.scripting.registerContentScripts(previousRegisteredContentScripts)
			} catch (rollbackError) {
				throw createWorkflowStepsError([{ code: 'content_script_registration_failed', error }, { code: 'content_script_registration_rollback_failed', error: rollbackError }])
			}
		}
		// The caller reports the failure with the code of its own context, so it is only thrown here.
		throw error
	}
}

// Firefox ignores ports in match patterns and compares globs with the whole URL, credentials included, so neither can exclude exactly one stored origin. Each registration therefore carries a check that compares the document's host and port with the disabled origins as getHostWithPort writes them. A frame without an address of its own, such as about:blank, srcdoc or blob:, belongs to the site that created it, whose origin it runs with. A tab that shows about:blank or data: without a site behind it is left out as well. Firefox matches those too, while Chrome does not.
const getExcludedDocumentCheckExpression = (interceptorDisabledSites: readonly string[]) => `(() => {
const site = location.host || (/^https?:\\/\\/(.+)$/.exec(self.origin) ?? ['', ''])[1];
return ${ JSON.stringify(interceptorDisabledSites) }.includes(site) || (site === '' && self === top && location.protocol !== 'file:');
})()`

// A sandboxed frame without an address of its own has an origin that does not name the site that created it, so the check above cannot tell. Firefox compares globs with that site's bare origin for such a frame, port included, so naming it excludes exactly those frames. For a document with an address the same glob only matches the front page of the disabled site.
export const getManifestV2ExcludeGlobs = (interceptorDisabledSites: readonly string[]) => interceptorDisabledSites
	.filter((origin) => origin !== '' && !/[*?/]/.test(origin))
	.flatMap((origin) => [`http://${ origin }/`, `https://${ origin }/`])

// Runs before document_start.ts. The second mark tells it that the provider has its own MAIN-world registration, so it starts only the bridge.
export const getManifestV2BridgeCheckCode = (interceptorDisabledSites: readonly string[], providerHasOwnRegistration: boolean) => `globalThis[Symbol.for('TheInterceptor.disabledForDocument')] = ${ getExcludedDocumentCheckExpression(interceptorDisabledSites) }; globalThis[Symbol.for('TheInterceptor.providerHasOwnRegistration')] = ${ providerHasOwnRegistration }`

// The provider for one MAIN-world registration, wrapped in its document check. Two registrations can match a document while a change replaces one with the other, so the first one that starts a provider marks the document and any other does nothing. The mark is on the document, because a browser can keep the window object for the next document. The checks wrap the provider here instead of being part of inpage.ts, because a page that runs before a provider loaded any other way could set the mark itself.
export const getManifestV2ProviderCode = (interceptorDisabledSites: readonly string[], providerSource: string) => `{
const providerStarted = Symbol.for('TheInterceptor.providerStarted')
if (!${ getExcludedDocumentCheckExpression(interceptorDisabledSites) } && document[providerStarted] !== true) {
Object.defineProperty(document, providerStarted, { value: true });
${ providerSource }
}
}`

async function readExtensionFile(path: string) {
	const response = await fetch(browser.runtime.getURL(path))
	if (!response.ok) throw new Error(`Could not read the extension file ${ path }: ${ response.status }`)
	return await response.text()
}

// Firefox 128 added the world and matchOriginAsFallback options to contentScripts.register together with this enum. Firefox 127 has none of them and rejects the options. Asking for the enum decides this the same way every time, while trying a registration could mistake any other failure for a missing feature.
function hasFirefox128ContentScriptOptions() {
	const extensionTypes: unknown = Reflect.get(browser, 'extensionTypes')
	if (typeof extensionTypes !== 'object' || extensionTypes === null) return false
	const executionWorld: unknown = Reflect.get(extensionTypes, 'ExecutionWorld')
	return typeof executionWorld === 'object' && executionWorld !== null && Reflect.get(executionWorld, 'MAIN') === 'MAIN'
}

// The browser types do not know the options that Firefox added in 128.
type ManifestV2ContentScriptOptions = browser.contentScripts.RegisteredContentScriptOptions & { readonly world?: 'MAIN', readonly matchOriginAsFallback?: boolean }

async function registerManifestV2ContentScript(js: browser.extensionTypes.ExtensionFileOrCode[], interceptorDisabledSites: readonly string[], supportsFirefox128Options: boolean, world?: 'MAIN') {
	const excludeGlobs = getManifestV2ExcludeGlobs(interceptorDisabledSites)
	const options: ManifestV2ContentScriptOptions = {
		matches: injectableSitesWildcard,
		...excludeGlobs.length === 0 ? {} : { excludeGlobs },
		js,
		runAt: 'document_start',
		allFrames: true,
		// Covers the frames without an address of their own, as on Chrome. Before 128, Firefox only offers this for about:blank and srcdoc frames that are not sandboxed.
		...supportsFirefox128Options ? { matchOriginAsFallback: true } : { matchAboutBlank: true },
		...world === undefined ? {} : { world },
	}
	return await browser.contentScripts.register(options)
}

// The provider is registered on its own only where Firefox supports the MAIN world. Elsewhere the bridge's document_start.ts adds it to the page.
type ManifestV2Registrations = {
	readonly bridge: browser.contentScripts.RegisteredContentScript
	readonly provider: browser.contentScripts.RegisteredContentScript | undefined
}

async function registerManifestV2ContentScripts({ injectionSites: { interceptorDisabledSites }, pageWorldProvider: { metamaskCompatibilityMode } }: ContentScriptRegistrationConfiguration): Promise<ManifestV2Registrations> {
	const providerHasOwnRegistration = hasFirefox128ContentScriptOptions()
	const bridgeScripts = [{ code: getManifestV2BridgeCheckCode(interceptorDisabledSites, providerHasOwnRegistration) }, ...asRootRelativePaths(getManifestV2IsolatedWorldInjections(metamaskCompatibilityMode).map(({ file }) => file)).map((file) => ({ file }))]
	if (!providerHasOwnRegistration) return { bridge: await registerManifestV2ContentScript(bridgeScripts, interceptorDisabledSites, providerHasOwnRegistration), provider: undefined }
	// Read before registering anything, so a failure here leaves nothing to undo.
	const providerSources = await Promise.all(asRootRelativePaths(getPageWorldScriptPaths(metamaskCompatibilityMode)).map(readExtensionFile))
	const providerCode = getManifestV2ProviderCode(interceptorDisabledSites, providerSources.join('\n'))
	// The bridge comes first, so no page can get a provider whose requests nobody answers.
	const bridge = await registerManifestV2ContentScript(bridgeScripts, interceptorDisabledSites, providerHasOwnRegistration)
	try {
		return { bridge, provider: await registerManifestV2ContentScript([{ code: providerCode }], interceptorDisabledSites, providerHasOwnRegistration, 'MAIN') }
	} catch (error: unknown) {
		try {
			await bridge.unregister()
		} catch (rollbackError: unknown) {
			throw createWorkflowStepsError([{ code: 'content_script_registration_failed', error }, { code: 'content_script_registration_rollback_failed', error: rollbackError }])
		}
		throw error
	}
}

async function unregisterReplacedManifestV2ContentScript(registration: browser.contentScripts.RegisteredContentScript | undefined) {
	try {
		await registration?.unregister()
	} catch (error: unknown) {
		// Firefox drops a registration before the steps of unregister that can fail, and its object cannot be used again, so the replacement is in force either way.
		await reportUnexpectedError(error, { code: 'content_script_unregistration_failed' })
	}
}

// Firefox drops a contentScripts.register registration with the background page, and only the returned object can remove it. The caller serializes the updates that replace it. Like MV3's, a registration only reaches pages that load after it. A page opened before the background has registered, or left open across an extension update, gets the provider on its next load: injecting into open pages could add a second provider beside one from the previous extension instance.
let currentManifestV2Registrations: ManifestV2Registrations | undefined

export const updateContentScriptInjectionStrategyManifestV2 = async (configuration: ContentScriptRegistrationConfiguration) => {
	const previousRegistrations = currentManifestV2Registrations
	// Firefox cannot swap registrations atomically, so the replacements are added first: removing first would let pages load without the provider. A page that loads in between runs both, and the bridge and the provider each start if either allows it, once. A page of a site that is just being disabled is then in the same state as one that loaded a moment before the change: it has the provider until it reloads, and the background already refuses its requests.
	currentManifestV2Registrations = await registerManifestV2ContentScripts(configuration)
	// The provider goes before the bridge it needs.
	await unregisterReplacedManifestV2ContentScript(previousRegistrations?.provider)
	await unregisterReplacedManifestV2ContentScript(previousRegistrations?.bridge)
}
