import * as assert from 'node:assert'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, test } from 'bun:test'
import { waitForDevToolsActivePort } from '../benchmarks/chromeHarness.js'

async function withProfileDirectory(run: (profileDirectory: string, portFile: string) => Promise<void>) {
	const profileDirectory = await mkdtemp(path.join(os.tmpdir(), 'interceptor-chrome-harness-test-'))
	try { await run(profileDirectory, path.join(profileDirectory, 'DevToolsActivePort')) } finally { await rm(profileDirectory, { recursive: true, force: true }) }
}

describe('Chrome debugging port file', () => {
	test('waits for the complete port line instead of reading an empty or partial file', async () => {
		await withProfileDirectory(async (profileDirectory, portFile) => {
			await assert.rejects(waitForDevToolsActivePort(profileDirectory, 50), /Timed out .* DevToolsActivePort/u)
			for (const unfinishedContents of ['', '451']) {
				await writeFile(portFile, unfinishedContents)
				await assert.rejects(waitForDevToolsActivePort(profileDirectory, 50), /Timed out .* DevToolsActivePort/u)
			}
			const port = waitForDevToolsActivePort(profileDirectory, 5_000)
			await writeFile(portFile, '45123\n/devtools/browser/test')
			assert.equal(await port, 45123)
		})
	})

	test('rejects a port that is not a positive integer', async () => {
		await withProfileDirectory(async (profileDirectory, portFile) => {
			await writeFile(portFile, '0\n/devtools/browser/test')
			await assert.rejects(waitForDevToolsActivePort(profileDirectory, 1_000), /invalid remote debugging port: 0/u)
		})
	})
})
