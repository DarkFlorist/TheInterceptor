import { spawn } from 'node:child_process'
import { MULTICALL3 } from '../../app/ts/utils/constants.js'
import { addressString } from '../../app/ts/utils/bigint.js'
import { multicall3ByteCode } from '../fixtures/multicall3ByteCode.js'
import { isRecord } from '../harness/assertions.js'

// Foundry's published development phrase. Its keys are public, so it must only ever hold fake funds on the local chain.
export const TEST_RECOVERY_PHRASE = 'test test test test test test test test test test test junk'
// The phrase's first account.
export const TEST_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
export const TEST_ACCOUNT = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266'
export const RECIPIENT = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8'
// The identifiers are not assigned to a public network, so a transaction signed for these chains is invalid everywhere else. Websites start on the main network; the other one is for tests that change networks.
export type LocalNetwork = { readonly chainId: number, readonly name: string }
export const MAIN_NETWORK: LocalNetwork = { chainId: 7_357_001, name: 'Interceptor Main Test Chain' }
export const OTHER_NETWORK: LocalNetwork = { chainId: 7_357_002, name: 'Interceptor Other Test Chain' }

export type LocalChain = Awaited<ReturnType<typeof startLocalChain>>

export async function startLocalChain(anvilBinary: string, network: LocalNetwork) {
	// Blocks arrive on a timer because the Interceptor and the wallets treat a chain without new blocks as unreachable.
	const anvil = spawn(anvilBinary, ['--block-time', '5', '--host', '127.0.0.1', '--port', '0', '--chain-id', String(network.chainId), '--mnemonic', TEST_RECOVERY_PHRASE], { stdio: ['ignore', 'pipe', 'pipe'] })
	const stop = () => { anvil.kill('SIGKILL') }
	let output = ''
	const listening = Promise.withResolvers<string>()
	const readOutput = (chunk: Buffer) => {
		output = `${ output }${ chunk.toString('utf8') }`.slice(-8_192)
		const address = /Listening on (127\.0\.0\.1:\d+)/.exec(output)?.[1]
		if (address !== undefined) listening.resolve(`http://${ address }`)
	}
	anvil.stdout.on('data', readOutput)
	anvil.stderr.on('data', readOutput)
	anvil.once('error', listening.reject)
	anvil.once('exit', (code) => listening.reject(new Error(`anvil exited with code ${ String(code) }:\n${ output }`)))
	const rpcUrl = await listening.promise.catch((error: unknown) => { stop(); throw error })

	const request = async (method: string, params: readonly unknown[] = []) => {
		const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
		const reply: unknown = await response.json()
		if (!isRecord(reply) || reply.error !== undefined) throw new Error(`Local chain ${ method } failed: ${ JSON.stringify(reply) }`)
		return reply.result
	}
	const readQuantity = async (method: string, params: readonly unknown[]) => {
		const value = await request(method, params)
		if (typeof value !== 'string') throw new Error(`Local chain ${ method } returned ${ JSON.stringify(value) }`)
		return BigInt(value)
	}
	try { await request('anvil_setCode', [addressString(MULTICALL3), multicall3ByteCode]) } catch (error: unknown) { stop(); throw error }
	const poll = async <T>(read: () => Promise<T | undefined>, description: string) => {
		const deadline = Date.now() + 30_000
		while (Date.now() < deadline) {
			const value = await read()
			if (value !== undefined) return value
			await new Promise((resolve) => setTimeout(resolve, 200))
		}
		throw new Error(`Timed out waiting for ${ description } on the local chain`)
	}
	return {
		network,
		rpcUrl,
		waitForReceipt: async (transactionHash: unknown) => await poll(async () => await request('eth_getTransactionReceipt', [transactionHash]) ?? undefined, `the receipt of ${ String(transactionHash) }`),
		waitForNextBlock: async () => {
			const current = await readQuantity('eth_blockNumber', [])
			await poll(async () => await readQuantity('eth_blockNumber', []) > current || undefined, 'the next block')
		},
		getBalance: async (address: string) => await readQuantity('eth_getBalance', [address, 'latest']),
		getTransactionCount: async (address: string) => await readQuantity('eth_getTransactionCount', [address, 'latest']),
		stop,
	}
}
