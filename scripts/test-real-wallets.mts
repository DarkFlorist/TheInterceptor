import { browserTestTargets, readGeneratedManifestVersion, runPackageScript, withRestoredManifest } from './test-browsers.mjs'

const wallets = ['metamask', 'ambire'] as const

function selectedValues<T extends string>(option: string, available: readonly T[]) {
	const requested = process.argv.find((argument) => argument.startsWith(`--${ option }=`))?.slice(option.length + 3)
	const selected = available.filter((value) => requested === undefined || value === requested)
	if (selected.length === 0) throw new Error(`Select --${ option }=${ available.join(` or --${ option }=`) }`)
	return selected
}

// Runs every selected wallet in every selected browser. A failure is reported at the end and never keeps the other combinations from running.
async function main() {
	const browsers = selectedValues('browser', browserTestTargets.map(({ engine }) => engine))
	const selectedWallets = selectedValues('wallet', wallets)
	const forwardedArguments = process.argv.slice(2).filter((argument) => !argument.startsWith('--browser=') && !argument.startsWith('--wallet='))
	const failures: string[] = []
	await withRestoredManifest(async () => {
		// Both builds write to app/, so one browser finishes before the next one is built.
		for (const target of browserTestTargets.filter(({ engine }) => browsers.includes(engine))) {
			if (await runPackageScript(target.build) !== 0 || await readGeneratedManifestVersion() !== target.manifestVersion) {
				failures.push(`${ target.browser } build`)
				continue
			}
			for (const wallet of selectedWallets) {
				if (await runPackageScript('test:real-wallet', [`--browser=${ target.engine }`, `--wallet=${ wallet }`, ...forwardedArguments]) !== 0) failures.push(`${ wallet } in ${ target.browser }`)
			}
		}
	})
	if (failures.length > 0) throw new Error(`Real wallet tests failed: ${ failures.join(', ') }`)
}

await main()
