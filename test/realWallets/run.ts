import { mkdir, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchBrowserSession, selectedBrowser } from '../benchmarks/browserHarness.js'
import { withBrowserCommandTimeout } from '../benchmarks/browserCommandTimeout.js'
import type { BrowserSession } from '../benchmarks/browserTypes.js'
import { ambire } from './ambire.js'
import { setUpInterceptor } from './interceptor.js'
import { MAIN_NETWORK, OTHER_NETWORK, startLocalChain } from './localChain.js'
import { metamask } from './metamask.js'
import { closePage } from './pageControls.js'
import { getAmbireDirectory, getAnvilBinary, getMetamaskDirectory } from './pinnedDownloads.js'
import { classifyScenario, errorText, type ScenarioResult } from './scenarioResult.js'
import { type ScenarioContext, scenarios } from './scenarios.js'
import { startTestPageServer } from './testPage.js'
import { addLocalChainsToWallet } from './walletDriver.js'

const wallets = {
	metamask: { driver: metamask, getDirectory: getMetamaskDirectory },
	ambire: { driver: ambire, getDirectory: getAmbireDirectory },
} as const

const installOrders = { 'wallet-first': 'before-interceptor', 'interceptor-first': 'after-interceptor' } as const
type InstallOrder = keyof typeof installOrders

const readArgument = (name: string) => process.argv.find((argument) => argument.startsWith(`--${ name }=`))?.slice(`--${ name }=`.length)
const isKeyOf = <T extends object>(value: string | undefined, record: T): value is Extract<keyof T, string> => value !== undefined && Object.hasOwn(record, value)

// The shared Chrome launcher reuses the profile these variables name. A used profile would carry over wallets, permissions and the installation order.
if (process.env.CHROME_USER_DATA_DIR !== undefined || process.env.INTERCEPTOR_CHROME_PROFILE_DIR !== undefined) throw new Error('Real wallet tests need a fresh browser profile. Unset CHROME_USER_DATA_DIR and INTERCEPTOR_CHROME_PROFILE_DIR.')
const browser = selectedBrowser()
const walletName = readArgument('wallet')
if (!isKeyOf(walletName, wallets)) throw new Error(`Select --wallet=${ Object.keys(wallets).join(' or --wallet=') }`)
const wallet = wallets[walletName]
const requestedOrder = readArgument('order')
if (requestedOrder !== undefined && !isKeyOf(requestedOrder, installOrders)) throw new Error(`Select --order=${ Object.keys(installOrders).join(' or --order=') }`)
const orders: readonly InstallOrder[] = requestedOrder === undefined ? ['wallet-first', 'interceptor-first'] : [requestedOrder]
const requestedScenarios = readArgument('scenario')?.split(',')
const walletScenarios = scenarios.filter(({ requires }) => requires === undefined || wallet.driver[requires] !== undefined)
if (requestedScenarios?.some((id) => !walletScenarios.some((scenario) => scenario.id === id))) throw new Error(`Unknown scenario for ${ walletName }. Available: ${ walletScenarios.map(({ id }) => id).join(', ') }`)
const selectedScenarios = walletScenarios.filter(({ id }) => requestedScenarios === undefined || requestedScenarios.includes(id))

const outputDirectory = path.resolve(process.env.REAL_WALLET_OUTPUT_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'output'), `${ browser }-${ walletName }`)

// Saves what every open page showed at the moment of a failure.
async function saveDiagnostics(session: BrowserSession, name: string, error: unknown) {
	const directory = path.join(outputDirectory, name)
	await mkdir(directory, { recursive: true })
	const report = [error instanceof Error ? error.stack ?? error.message : String(error)]
	for (const [index, page] of (await session.pages()).entries()) {
		// A page can close or refuse a screenshot while it is being recorded. The report says so and the other pages are still saved.
		const text = await page.evaluateIsolated<string>('document.body?.innerText ?? ""', 10_000).catch((failure: unknown) => `Could not read the page: ${ errorText(failure) }`)
		// A background tab may never paint, so select it first and stop waiting after a while.
		const screenshot = await withBrowserCommandTimeout(page.activate().then(page.captureScreenshot), 'Screenshot', 10_000).then(async (data) => {
			await writeFile(path.join(directory, `${ index }.png`), Buffer.from(data, 'base64'))
			return `${ index }.png`
		}).catch((failure: unknown) => `none: ${ errorText(failure) }`)
		report.push(`Page ${ index }: ${ page.url }\nScreenshot: ${ screenshot }\n${ text }`)
	}
	await writeFile(path.join(directory, 'report.txt'), report.join('\n\n----\n\n'))
}

type PreparedSession = { readonly context: ScenarioContext, readonly close: () => Promise<void> }

// Starts a fresh browser profile with both extensions, a wallet holding the test account, and new local chains.
async function prepareSession(order: InstallOrder): Promise<PreparedSession> {
	const closers: (() => void | Promise<void>)[] = []
	const close = async () => { for (const closer of closers.splice(0).reverse()) await closer() }
	try {
		const startChain = async (network: typeof MAIN_NETWORK) => {
			const started = await startLocalChain(await getAnvilBinary(), network)
			closers.push(started.stop)
			return started
		}
		const chain = await startChain(MAIN_NETWORK)
		const otherChain = await startChain(OTHER_NETWORK)
		const startWebsite = () => { const website = startTestPageServer(); closers.push(website.stop); return website }
		const { walletPreparationUrl } = startWebsite()
		const session = await launchBrowserSession(browser, undefined, { companionExtensions: [{ directory: await wallet.getDirectory(browser), install: installOrders[order] }], networkAccess: 'loopback-only' })
		closers.push(session.close)
		try {
			await wallet.driver.onboard(session)
			await setUpInterceptor(session, [chain, otherChain], walletPreparationUrl)
			await addLocalChainsToWallet(session, wallet.driver, [otherChain, chain], walletPreparationUrl)
		} catch (error: unknown) { await saveDiagnostics(session, `${ order }-setup`, error); throw error }
		return {
			context: {
				session, wallet: wallet.driver, chain, otherChain,
				openNewWebsite: async () => {
					const page = await session.openPage(startWebsite().websiteUrl)
					await page.activate()
					return page
				},
			},
			close,
		}
	} catch (error: unknown) { await close(); throw error }
}

type NamedResult = ScenarioResult & { readonly order: InstallOrder, readonly scenario: string, readonly seconds: number }

async function runOrder(order: InstallOrder) {
	const results: NamedResult[] = []
	let prepared: PreparedSession | undefined
	try {
		for (const scenario of selectedScenarios) {
			const startedAt = Date.now()
			const run = async (): Promise<{ readonly error?: unknown }> => {
				try {
					prepared ??= await prepareSession(order)
					const openBefore = new Set((await prepared.context.session.pages()).map(({ id }) => id))
					await scenario.run(prepared.context)
					for (const page of await prepared.context.session.pages()) if (!openBefore.has(page.id)) await closePage(prepared.context.session, page)
					return {}
				} catch (error: unknown) {
					if (prepared !== undefined) await saveDiagnostics(prepared.context.session, `${ order }-${ scenario.id }`, error)
					// A failed scenario can leave dialogs behind, so the next one starts from a fresh browser.
					await prepared?.close()
					prepared = undefined
					return { error }
				}
			}
			const result: NamedResult = { order, scenario: scenario.id, seconds: 0, ...classifyScenario(scenario.knownFailures, browser, wallet.driver.name, await run()) }
			const timed = { ...result, seconds: Math.round((Date.now() - startedAt) / 1000) }
			console.warn(`${ browser } ${ walletName } ${ order } ${ timed.scenario }: ${ timed.status } (${ timed.seconds }s)${ timed.detail === undefined ? '' : `\n  ${ timed.detail }` }`)
			results.push(timed)
		}
	} finally { await prepared?.close() }
	return results
}

// Diagnostics of an earlier run must not be mistaken for this one's.
await rm(outputDirectory, { recursive: true, force: true })
const results: NamedResult[] = []
for (const order of orders) results.push(...await runOrder(order))
await mkdir(outputDirectory, { recursive: true })
await writeFile(path.join(outputDirectory, 'results.json'), JSON.stringify(results, undefined, '\t'))
const count = (status: ScenarioResult['status']) => results.filter((result) => result.status === status).length
console.warn(`${ browser } ${ walletName }: ${ count('passed') } passed, ${ count('known-failure') } known failures, ${ count('failed') } failed. Details: ${ outputDirectory }`)
if (count('failed') > 0) process.exit(1)
