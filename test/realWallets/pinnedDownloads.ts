import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BrowserEngine } from '../benchmarks/browserTypes.js'

type PinnedArchive = { readonly url: string, readonly sha256: string }

const metamaskRelease = (file: string) => `https://github.com/MetaMask/metamask-extension/releases/download/v13.61.1/${ file }`
const ambireRelease = (file: string) => `https://github.com/AmbireTech/extension/releases/download/v7.3.2/${ file }`
const anvilPackage = (architecture: string) => `https://registry.npmjs.org/@foundry-rs/anvil-linux-${ architecture }/-/anvil-linux-${ architecture }-1.5.1.tgz`

// Everything the suite downloads. test/realWallets/README.md explains how to update an entry.
const PINNED_ARCHIVES = {
	metamaskChrome: { url: metamaskRelease('metamask-chrome-13.61.1.zip'), sha256: '8ca334c5d086f2b269c7f7f820b90ce631282d1074780127b0a06c673f3b3d1c' },
	metamaskFirefox: { url: metamaskRelease('metamask-firefox-13.61.1.zip'), sha256: '515c7d164609094daad9ca78c634b3a735ff0dccb4db5a2ce0e4df1fe8e0a22a' },
	ambireChrome: { url: ambireRelease('ambire-extension-v7.3.2-webkit.zip'), sha256: '365e8626febaadec737e8fef2f9a33597e3a957128ee98048f7d58bd12bde35b' },
	ambireFirefox: { url: ambireRelease('ambire-extension-v7.3.2-gecko.zip'), sha256: '1c6fb8feaec631d381415c05240e053d2294c3e80c601cc2d7cfa3ac9aef9031' },
	anvilX64: { url: anvilPackage('amd64'), sha256: 'eee352fe2b65be543e17706931b694b1190a6e5b8664e6cf65eec72fb052b644' },
	anvilArm64: { url: anvilPackage('arm64'), sha256: 'f95f01b3f618a542cdb3e8aa94ce5fc360bc94fbd917bf6e7d468c8c9c5eb8ad' },
} as const satisfies Record<string, PinnedArchive>

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const getCacheDirectory = () => path.resolve(process.env.REAL_WALLET_CACHE_DIR ?? path.join(REPO_ROOT, 'node_modules/.cache/real-wallets'))

async function exists(file: string) {
	try { await access(file); return true } catch (error: unknown) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
		throw error
	}
}

async function runCommand(command: readonly string[], cwd: string) {
	const exitCode = await Bun.spawn({ cmd: [...command], cwd, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }).exited
	if (exitCode !== 0) throw new Error(`Command failed with exit code ${ exitCode }: ${ command.join(' ') }`)
}

export function assertChecksum(contents: Uint8Array, { url, sha256 }: PinnedArchive) {
	const actual = createHash('sha256').update(contents).digest('hex')
	if (actual !== sha256) throw new Error(`${ url } has SHA-256 ${ actual }, but ${ sha256 } is pinned`)
}

// Returns the extracted archive, downloading it on first use. It is moved into the cache in one step, so an interrupted download is never mistaken for a finished one.
async function getPinnedArchive(archive: PinnedArchive) {
	const cacheDirectory = getCacheDirectory()
	const directory = path.join(cacheDirectory, archive.sha256)
	if (await exists(directory)) return directory
	await mkdir(cacheDirectory, { recursive: true })
	const temporaryDirectory = await mkdtemp(path.join(cacheDirectory, 'preparing-'))
	try {
		const response = await fetch(archive.url)
		if (!response.ok) throw new Error(`Could not download ${ archive.url }: ${ response.status } ${ response.statusText }`)
		const contents = new Uint8Array(await response.arrayBuffer())
		assertChecksum(contents, archive)
		const file = path.join(temporaryDirectory, 'archive')
		const extracted = path.join(temporaryDirectory, 'extracted')
		await Bun.write(file, contents)
		await mkdir(extracted)
		await runCommand(archive.url.endsWith('.zip') ? ['unzip', '-q', file, '-d', extracted] : ['tar', '-xzf', file, '-C', extracted], temporaryDirectory)
		await rename(extracted, directory)
	} finally { await rm(temporaryDirectory, { recursive: true, force: true }) }
	return directory
}

export async function getAnvilBinary() {
	if (process.env.ANVIL_BIN !== undefined) return process.env.ANVIL_BIN
	if (process.platform !== 'linux' || (process.arch !== 'x64' && process.arch !== 'arm64')) throw new Error('The suite pins anvil for Linux only. Set ANVIL_BIN to an anvil executable.')
	return path.join(await getPinnedArchive(process.arch === 'x64' ? PINNED_ARCHIVES.anvilX64 : PINNED_ARCHIVES.anvilArm64), 'package/bin/anvil')
}

export const getMetamaskDirectory = async (browser: BrowserEngine) => await getPinnedArchive(browser === 'chrome' ? PINNED_ARCHIVES.metamaskChrome : PINNED_ARCHIVES.metamaskFirefox)
export const getAmbireDirectory = async (browser: BrowserEngine) => await getPinnedArchive(browser === 'chrome' ? PINNED_ARCHIVES.ambireChrome : PINNED_ARCHIVES.ambireFirefox)
