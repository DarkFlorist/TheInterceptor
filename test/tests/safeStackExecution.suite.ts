import { RpcNetwork } from '../../app/ts/types/rpc.js'
import { test, expect } from 'bun:test'
import { requestSafeStackExecution, completeSafeStackExecution } from '../../app/ts/background/safeStackExecution.js'
import { addressString, createGnosisSafeAddressBookEntry, activeAddress, createGnosisSafeStackFixture, createGnosisSafeStackTransactionFixture, EIP712Message, fakeRpcNetwork, fakeGnosisSafeContract, gnosisSafeTestOwnerAccount, gnosisSafeTestOwnerAddress, gnosisSafeTxToTypedDataJson, modules, simulator, createWebsitePort } from './confirmTransactionTestHarness.js'
import { SafeExecutionCompletion, SafeExecutionReply } from '../../app/ts/types/safeStackExecution.js'
import type { WebsiteTabConnections } from '../../app/ts/types/user-interface-types.js'

async function signedExecutionFixture() {
	await browser.storage.local.set({ simulationMode: false, activeRpcNetwork: RpcNetwork.serialize(fakeRpcNetwork) })
	fakeGnosisSafeContract.owners = [gnosisSafeTestOwnerAddress]
	fakeGnosisSafeContract.threshold = 1n
	const unsigned = createGnosisSafeStackTransactionFixture()
	const signature = await gnosisSafeTestOwnerAccount.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(unsigned.safeTx)))
	const transaction = { ...unsigned, signatures: [{ signer: gnosisSafeTestOwnerAddress, signature }] }
	fakeGnosisSafeContract.transactionHash = transaction.safeTxHash
	const stack = { ...createGnosisSafeStackFixture([transaction]), threshold: 1n }
	await modules.updateSafeTransactionStacks(() => [stack])
	return { transaction, stack, target: { chainId: fakeRpcNetwork.chainId, safeAddress: activeAddress, safeTxHash: transaction.safeTxHash } }
}

test('stack execution enforces live nonce, signatures, contract threshold and chain before any wallet request', async () => {
	const { stack, transaction, target } = await signedExecutionFixture()
	const connections: WebsiteTabConnections = new Map()
	expect(await requestSafeStackExecution(simulator.ethereum, connections, target)).toEqual({ method: 'popup_safeExecution', state: 'ready', wallets: [] })
	await modules.updateSafeTransactionStacks(() => [{ ...stack, transactions: [{ ...transaction, signatures: [] }] }])
	const unsigned = await requestSafeStackExecution(simulator.ethereum, connections, target)
	expect(unsigned.state).toBe('error')
	if (unsigned.state === 'error') expect(unsigned.message).toContain('Collect 1 owner signature')
	await modules.updateSafeTransactionStacks(() => [stack])
	fakeGnosisSafeContract.nonce = 1n
	const obsolete = await requestSafeStackExecution(simulator.ethereum, connections, target)
	expect(obsolete.state).toBe('error')
	fakeGnosisSafeContract.nonce = 0n
	await browser.storage.local.set({ simulationMode: true })
	const simulation = await requestSafeStackExecution(simulator.ethereum, connections, target)
	expect(simulation.state).toBe('error')
	const wrongChain = await requestSafeStackExecution(simulator.ethereum, connections, { ...target, chainId: target.chainId + 1n })
	expect(wrongChain.state).toBe('error')
})

test('execution completion is bound to the exact attempt and signer connection; submitted status survives another request', async () => {
	const { target } = await signedExecutionFixture()
	const executionId = 'completion-test'
	const identity = { tabId: 1, connectionName: 23n, ownerGeneration: 3, signerProviderGeneration: 4 }
	const key = `safeExecution_${ target.chainId }_${ target.safeAddress }_${ target.safeTxHash }`
	await browser.storage.local.set({ [key]: { ...identity, connectionName: '0x17', executionId, status: { state: 'pending' } } })
	const socket = { tabId: 1, connectionName: 23n }
	const token = { socket, port: createWebsitePort(socket, 0, []), ownerGeneration: 3, signerProviderGeneration: 4 }
	const reply = { success: true as const, reply: '0x' + 'ab'.repeat(32), signerProviderGeneration: 4, forwardRequest: { type: 'forwardToSigner' as const, replyWithSignersReply: true as const, method: 'interceptor_safeExecution', requestId: 0, params: SafeExecutionCompletion.serialize({ executionId, target }) } }
	await completeSafeStackExecution({ ...token, ownerGeneration: 2 }, reply)
	expect((await requestSafeStackExecution(simulator.ethereum, new Map(), target)).state).toBe('pending')
	await completeSafeStackExecution(token, { ...reply, forwardRequest: { ...reply.forwardRequest, params: SafeExecutionCompletion.serialize({ executionId: 'old-attempt', target }) } })
	expect((await requestSafeStackExecution(simulator.ethereum, new Map(), target)).state).toBe('pending')
	await completeSafeStackExecution(token, reply)
	const submitted = await requestSafeStackExecution(simulator.ethereum, new Map(), target)
	expect(SafeExecutionReply.serialize(submitted)).toEqual({ method: 'popup_safeExecution', state: 'submitted', transactionHash: '0x' + 'ab'.repeat(32) })
	// An interrupted or dropped attempt needs explicit recovery, and still revalidates the live SAFE nonce.
	fakeGnosisSafeContract.nonce = 1n
	expect((await requestSafeStackExecution(simulator.ethereum, new Map(), target, undefined, true)).state).toBe('error')
})

for (const change of ['account', 'connection', 'provider']) test(`stack execution rejects ${ change } changes between wallet selection and submission`, async () => {
	const { target } = await signedExecutionFixture()
	const otherOwner = 0x3333333333333333333333333333333333333333n
	fakeGnosisSafeContract.owners = [gnosisSafeTestOwnerAddress, otherOwner]
	await modules.updateUserAddressBookEntries(() => [createGnosisSafeAddressBookEntry({ safeVersion: '1.4.1', safeSignerAddresses: [gnosisSafeTestOwnerAddress, otherOwner] })])
	await browser.storage.local.set({ activeSigningSafeAddress: addressString(activeAddress), signingAddressPreferences: [gnosisSafeTestOwnerAddress, otherOwner].map(signerAddress => ({ signerAddress: addressString(signerAddress), selection: 'safe', safeAddress: addressString(activeAddress), chainId: '0x' + target.chainId.toString(16) })) })
	await modules.updateTabState(1, previous => ({ ...previous, signerConnected: true, signerName: 'MetaMask', signerAccounts: [gnosisSafeTestOwnerAddress], activeSigningAddress: gnosisSafeTestOwnerAddress, signerChain: target.chainId, website: { websiteOrigin: 'https://example.com' } }))
	const posted: unknown[] = []
	const socket = { tabId: 1, connectionName: 23n }
	const port = createWebsitePort(socket, 0, posted)
	const connection = { port, socket, websiteOrigin: 'https://example.com', approved: true, wantsToConnect: true }
	const signerStateOwner = { connectionName: 23n, confirmed: true, generation: 3, providerGeneration: 4 }
	const connections: WebsiteTabConnections = new Map([[1, { signerStateOwner, connections: { [modules.websiteSocketToString(socket)]: connection } }]])
	const ready = await requestSafeStackExecution(simulator.ethereum, connections, target)
	if (ready.state !== 'ready' || ready.wallets[0] === undefined) throw new Error(`Expected a prepared wallet, received ${ JSON.stringify(SafeExecutionReply.serialize(ready)) }`)
	const selected = ready.wallets[0]
	expect(selected.address).toBe(gnosisSafeTestOwnerAddress)
	if (change === 'account') {
		await modules.updateTabState(1, previous => ({ ...previous, signerAccounts: [otherOwner], activeSigningAddress: otherOwner }))
	} else if (change === 'provider') {
		connections.set(1, { signerStateOwner: { ...signerStateOwner, providerGeneration: 5 }, connections: { [modules.websiteSocketToString(socket)]: connection } })
	} else {
		const replacementSocket = { tabId: 1, connectionName: 24n }
		const replacement = { ...connection, socket: replacementSocket, port: createWebsitePort(replacementSocket, 0, posted) }
		connections.set(1, { signerStateOwner: { ...signerStateOwner, connectionName: 24n, generation: 4 }, connections: { [modules.websiteSocketToString(replacementSocket)]: replacement } })
	}
	const rejected = await requestSafeStackExecution(simulator.ethereum, connections, target, selected)
	expect(rejected.state).toBe('error')
	if (rejected.state === 'error') expect(rejected.message).toContain('selected wallet account or connection changed')
	expect(posted).toEqual([])
	const refreshed = await requestSafeStackExecution(simulator.ethereum, connections, target)
	expect(refreshed.state).toBe('ready')
	if (refreshed.state === 'ready') {
		expect(refreshed.wallets[0]).toBeDefined()
		expect(refreshed.wallets[0]?.address).toBe(change === 'account' ? otherOwner : gnosisSafeTestOwnerAddress)
		expect(refreshed.wallets[0]).not.toEqual(selected)
	}
})
