import * as assert from 'assert'
import { test } from 'bun:test'
import * as ts from 'typescript'
import { getManifestV2DocumentStartScriptPath, getPageWorldScriptPaths } from '../../app/ts/utils/contentScriptInjectionArtifacts.js'
import { getManifestV2BridgeCheckCode, getManifestV2ProviderCode } from '../../app/ts/utils/contentScriptsUpdating.js'
import { metamaskCompatibilityModeAtPageLoadMarker, pageWorldProviderScriptPathMarker, pageWorldProviderSourceMarker } from '../../scripts/content-script-injection-markers.mts'
import { generateInpageArtifacts, inlineDocumentStartPageWorldProvider, inlineMetamaskCompatibilityModeAtPageLoad } from '../../scripts/inline-inpage-document-start.mts'
import { bundlePageWorldProvider } from '../../build/bundler.mts'

const compileClassicScript = async (sourcePath: string) => ts.transpileModule(await Bun.file(new URL(sourcePath, import.meta.url)).text(), {
	compilerOptions: {
		module: ts.ModuleKind.ESNext,
		target: ts.ScriptTarget.ES2022,
	},
}).outputText

// Bundle each compatibility mode's provider with its shared policies exactly as the build does.
const bundleProviderFromSource = async (metamaskCompatibilityMode: boolean) => await bundlePageWorldProvider(new URL('../../app/inpage/ts/inpage.ts', import.meta.url).pathname, metamaskCompatibilityMode)

const generateArtifactsFromSources = async () => {
	const pageWorldProviders = new Map([[false, await bundleProviderFromSource(false)], [true, await bundleProviderFromSource(true)]])
	return generateInpageArtifacts(await compileClassicScript('../../app/inpage/ts/document_start.ts'), (metamaskCompatibilityMode) => {
		const source = pageWorldProviders.get(metamaskCompatibilityMode)
		if (source === undefined) throw new Error('Missing bundled page-world provider')
		return source
	})
}

const getArtifact = (artifacts: Awaited<ReturnType<typeof generateArtifactsFromSources>>, path: string) => {
	const artifact = artifacts.find((candidate) => candidate.path === path)
	if (artifact === undefined) throw new Error(`Missing generated artifact ${ path }`)
	return artifact
}

type FakeScriptElement = {
	src: string
	textContent: string
	readonly attributes: Set<string>
	setAttribute: (name: string, value: string) => void
	hasAttribute: (name: string) => boolean
}

const createFakeScriptElement = (): FakeScriptElement => {
	const attributes = new Set<string>()
	return { src: '', textContent: '', attributes, setAttribute: (name) => { attributes.add(name) }, hasAttribute: (name) => attributes.has(name) }
}

// Runs a generated MV2 document-start script against a fake page. Like a browser, inserting an inline script runs it synchronously in the page world, unless the page CSP blocks inline scripts; an external script is only queued, because a browser loads it asynchronously.
function runDocumentStart(documentStartSource: string, { pageCspBlocksInlineScripts, checkCode }: { readonly pageCspBlocksInlineScripts: boolean, readonly checkCode?: string }) {
	// The provider's Gnosis Safe Apps bridge schedules its request deadlines with the page window's timers.
	const pageWindow = Object.assign(new EventTarget(), { postMessage: () => undefined, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout })
	Reflect.set(pageWindow, 'parent', pageWindow)
	Reflect.set(pageWindow, 'top', pageWindow)
	const pageDocument: { currentScript: FakeScriptElement | undefined } = { currentScript: undefined }
	const insertedScripts: { readonly external: boolean, readonly ranSynchronously: boolean, readonly src: string }[] = []
	const scriptContainer = {
		children: [{}, {}],
		insertBefore: (script: FakeScriptElement) => {
			const runsInline = script.src === '' && !pageCspBlocksInlineScripts
			if (runsInline) {
				pageDocument.currentScript = script
				new Function('window', 'document', script.textContent)(pageWindow, pageDocument)
				pageDocument.currentScript = undefined
			}
			insertedScripts.push({ external: script.src !== '', ranSynchronously: runsInline, src: script.src })
		},
		removeChild: () => undefined,
	}
	const contentScriptGlobal: { interceptorInjected?: boolean, [key: symbol]: unknown } = { [Symbol.for('TheInterceptor.listenContentScript')]: () => undefined }
	const contentScriptDocument = { head: scriptContainer, documentElement: scriptContainer, createElement: createFakeScriptElement }
	const fakeBrowser = { runtime: { lastError: undefined, getURL: (path: string) => `moz-extension://interceptor/${ path }` } }
	const errors: unknown[] = []
	const documentLocation = new URL('https://disabled.test/')
	if (checkCode !== undefined) new Function('globalThis', 'location', checkCode)(contentScriptGlobal, documentLocation)
	new Function('globalThis', 'browser', 'document', 'console', 'location', documentStartSource)(contentScriptGlobal, fakeBrowser, contentScriptDocument, { error: (...args: unknown[]) => errors.push(args) }, documentLocation)
	return { pageWindow, insertedScripts, contentScriptGlobal, errors }
}

const isInterceptorProvider = (value: unknown) => typeof value === 'object' && value !== null && Reflect.get(value, 'isInterceptor') === true

test('page-world compatibility mode is embedded as a build-time boolean', async () => {
	const compiledSource = await compileClassicScript('../../app/inpage/ts/inpage.ts')
	for (const metamaskCompatibilityMode of [false, true]) {
		const generatedPageWorldSource = inlineMetamaskCompatibilityModeAtPageLoad(compiledSource, metamaskCompatibilityMode)
		assert.equal(generatedPageWorldSource.includes(`const metamaskCompatibilityModeAtPageLoad = ${ metamaskCompatibilityMode }`), true)
		assert.equal(generatedPageWorldSource.includes(metamaskCompatibilityModeAtPageLoadMarker), false)
		assert.equal(generatedPageWorldSource.includes('TheInterceptor.metamaskCompatibilityMode'), false)
	}
})

test('MV2 document-start defines window.ethereum synchronously before its bootstrap returns, in both compatibility modes', async () => {
	const artifacts = await generateArtifactsFromSources()
	for (const metamaskCompatibilityMode of [false, true]) {
		const documentStart = getArtifact(artifacts, getManifestV2DocumentStartScriptPath(metamaskCompatibilityMode))
		const { pageWindow, insertedScripts, contentScriptGlobal, errors } = runDocumentStart(documentStart.source, { pageCspBlocksInlineScripts: false })

		assert.equal(isInterceptorProvider(Reflect.get(pageWindow, 'ethereum')), true, 'window.ethereum was not defined when document-start returned')
		assert.deepEqual(insertedScripts, [{ external: false, ranSynchronously: true, src: '' }])
		assert.equal(contentScriptGlobal.interceptorInjected, true)
		assert.deepEqual(errors, [])
		assert.equal(documentStart.source.includes(`metamaskCompatibilityModeAtPageLoad = ${ metamaskCompatibilityMode }`), true)
		assert.equal(documentStart.source.includes(`metamaskCompatibilityModeAtPageLoad = ${ !metamaskCompatibilityMode }`), false)
	}
})

test('MV2 document-start loads the provider from its extension URL when the page CSP blocks the inline provider', async () => {
	const artifacts = await generateArtifactsFromSources()
	for (const metamaskCompatibilityMode of [false, true]) {
		const documentStart = getArtifact(artifacts, getManifestV2DocumentStartScriptPath(metamaskCompatibilityMode))
		const { insertedScripts, contentScriptGlobal } = runDocumentStart(documentStart.source, { pageCspBlocksInlineScripts: true })

		assert.deepEqual(insertedScripts, [
			{ external: false, ranSynchronously: false, src: '' },
			{ external: true, ranSynchronously: false, src: `moz-extension://interceptor/${ getPageWorldScriptPaths(metamaskCompatibilityMode)[0] }` },
		])
		assert.equal(contentScriptGlobal.interceptorInjected, true)
	}
})

test('MV2 document-start injects nothing into a document that its registration marked as disabled', async () => {
	const documentStart = getArtifact(await generateArtifactsFromSources(), getManifestV2DocumentStartScriptPath(false))
	for (const { disabledSites, expectedInjections } of [{ disabledSites: ['disabled.test'], expectedInjections: 0 }, { disabledSites: ['other.test'], expectedInjections: 1 }]) {
		const { insertedScripts, errors } = runDocumentStart(documentStart.source, { pageCspBlocksInlineScripts: false, checkCode: getManifestV2BridgeCheckCode(disabledSites, false) })
		assert.equal(insertedScripts.length, expectedInjections)
		assert.deepEqual(errors, [])
	}
})

test('re-enabling a site injects once into a page that gets both the previous and the replacement registration', async () => {
	const { source } = getArtifact(await generateArtifactsFromSources(), getManifestV2DocumentStartScriptPath(false))
	// Each registration runs its own check followed by the same document-start script, in one content-script world.
	const { insertedScripts, errors } = runDocumentStart(`${ source }\n${ getManifestV2BridgeCheckCode([], false) }\n${ source }\n${ source }`, { pageCspBlocksInlineScripts: false, checkCode: getManifestV2BridgeCheckCode(['disabled.test'], false) })
	assert.equal(insertedScripts.length, 1)
	assert.deepEqual(errors, [])
})

test('MV2 document-start starts only the bridge when the provider has its own registration, whatever the page CSP', async () => {
	const { source } = getArtifact(await generateArtifactsFromSources(), getManifestV2DocumentStartScriptPath(false))
	for (const pageCspBlocksInlineScripts of [false, true]) {
		const { insertedScripts, contentScriptGlobal, errors } = runDocumentStart(source, { pageCspBlocksInlineScripts, checkCode: getManifestV2BridgeCheckCode([], true) })
		assert.deepEqual(insertedScripts, [])
		assert.equal(contentScriptGlobal.interceptorInjected, true)
		assert.deepEqual(errors, [])
	}
})

// Runs the provider's MAIN-world registrations that match one document, in the page world they share.
function runProviderRegistrations(providerSource: string, disabledSitesOfRegistrations: readonly (readonly string[])[]) {
	const pageDocument = {}
	const pageWindow = Object.assign(new EventTarget(), { postMessage: () => undefined, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout })
	Reflect.set(pageWindow, 'parent', pageWindow)
	Reflect.set(pageWindow, 'top', pageWindow)
	let providerCount = 0
	pageWindow.addEventListener('eip6963:announceProvider', () => { providerCount += 1 })
	for (const disabledSites of disabledSitesOfRegistrations) {
		new Function('window', 'document', 'location', getManifestV2ProviderCode(disabledSites, providerSource))(pageWindow, pageDocument, new URL('https://disabled.test/'))
	}
	// Every provider in the page answers a request once.
	providerCount = 0
	pageWindow.dispatchEvent(new Event('eip6963:requestProvider'))
	return { providerCount, marksOnDocument: Reflect.ownKeys(pageDocument).length }
}

test('a document matched by overlapping MAIN-world registrations gets one provider if any of them allows it, and none otherwise', async () => {
	const disabled = ['disabled.test']
	const enabled = ['other.test']
	for (const { registrations, expectedProviders } of [
		{ registrations: [enabled], expectedProviders: 1 },
		{ registrations: [disabled], expectedProviders: 0 },
		{ registrations: [enabled, enabled], expectedProviders: 1 },
		{ registrations: [disabled, enabled], expectedProviders: 1 },
		{ registrations: [enabled, disabled], expectedProviders: 1 },
		{ registrations: [disabled, disabled], expectedProviders: 0 },
	]) {
		for (const metamaskCompatibilityMode of [false, true]) {
			assert.deepEqual(runProviderRegistrations(await bundleProviderFromSource(metamaskCompatibilityMode), registrations), { providerCount: expectedProviders, marksOnDocument: expectedProviders }, JSON.stringify(registrations))
		}
	}
})

test('a page cannot stop a provider that loads after its first script by setting the registration mark itself', async () => {
	const pageDocument = { [Symbol.for('TheInterceptor.providerStarted')]: true, [Symbol.for('TheInterceptor.disabledForDocument')]: true }
	const pageWindow = Object.assign(new EventTarget(), { document: pageDocument, postMessage: () => undefined, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout })
	Reflect.set(pageWindow, 'parent', pageWindow)
	Reflect.set(pageWindow, 'top', pageWindow)
	new Function('window', 'document', await bundleProviderFromSource(false))(pageWindow, pageDocument)
	assert.equal(isInterceptorProvider(Reflect.get(pageWindow, 'ethereum')), true)
})

test('MV2 generated document-start scripts keep no build markers', async () => {
	for (const artifact of await generateArtifactsFromSources()) {
		for (const marker of [pageWorldProviderSourceMarker, pageWorldProviderScriptPathMarker, metamaskCompatibilityModeAtPageLoadMarker]) assert.equal(artifact.source.includes(marker), false, `${ artifact.path } still contains ${ marker }`)
	}
})

test('MV3 page-world provider artifacts are the compatibility-mode providers, unchanged by MV2 inlining', async () => {
	const artifacts = await generateArtifactsFromSources()
	for (const metamaskCompatibilityMode of [false, true]) {
		const providerPath = getPageWorldScriptPaths(metamaskCompatibilityMode)[0]
		if (providerPath === undefined) throw new Error('Missing page-world provider path')
		assert.equal(getArtifact(artifacts, providerPath).source, await bundleProviderFromSource(metamaskCompatibilityMode))
	}
	assert.equal(artifacts.length, 4)
})

test('inlining keeps $ replacement sequences in the provider source literal', async () => {
	const providerSource = 'window.replacementSequences = "$& $1 $$ $\' $`"'
	const inlined = inlineDocumentStartPageWorldProvider(await compileClassicScript('../../app/inpage/ts/document_start.ts'), { source: providerSource, scriptPath: 'inpage/js/inpage.js' })
	assert.equal(inlined.includes(JSON.stringify(providerSource)), true)
})

test('MV2 leaves injection retryable when bootstrap prerequisites are missing', async () => {
	const generatedDocumentStart = getArtifact(await generateArtifactsFromSources(), getManifestV2DocumentStartScriptPath(false)).source
	const fakeGlobalThis: { interceptorInjected?: boolean } = {}
	const errors: unknown[] = []

	new Function('globalThis', 'browser', 'document', 'console', generatedDocumentStart)(fakeGlobalThis, { runtime: { lastError: undefined, getURL: (path: string) => path } }, {}, { error: (...args: unknown[]) => errors.push(args) })

	assert.equal(fakeGlobalThis.interceptorInjected, undefined)
	assert.equal(errors.length, 1)
})
