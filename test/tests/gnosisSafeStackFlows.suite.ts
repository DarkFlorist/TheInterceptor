import * as assert from 'assert'
import { test } from 'bun:test'
import { browserMock, activeAddress, createGnosisSafeStackFixture, createGnosisSafeStackTransactionFixture, createGnosisSafeTx, EIP712Message, fakeRpcNetwork, fakeGnosisSafeContract, getGnosisSafeTxHash, modules, pendingTransaction, recipientAddress, resetFakeGnosisSafeContractState, gnosisSafeTestOwnerAccount, gnosisSafeTestOwnerAddress, gnosisSafeTxToTypedDataJson, signedTransaction, simulator, } from './confirmTransactionTestHarness.js'
import { ensureHex } from '../../app/ts/utils/ethereumBytes.js'
import { GnosisSafeStackExport, type GnosisSafeStackTransaction } from '../../app/ts/types/gnosisSafeTypes.js'

test('Gnosis Safe signature import waits for validation but acknowledges before refreshing simulation', async () => {
	const { createDeferredSignal } = await import('./backgroundEthAccountsTestHarness.js')
	const { waitForBackgroundTasks } = await import('./backgroundTasksTestHarness.js')
	const localTransaction = createGnosisSafeStackTransactionFixture()
	const localStack = createGnosisSafeStackFixture([localTransaction])
	await modules.updateSafeTransactionStacks(() => [localStack])
	const validationStarted = createDeferredSignal()
	const releaseValidation = createDeferredSignal()
	const refreshStarted = createDeferredSignal()
	const releaseRefresh = createDeferredSignal()
	fakeGnosisSafeContract.beforeVersionResponse = async () => { validationStarted.resolve(); await releaseValidation.promise }
	const originalSend = browser.runtime.sendMessage.bind(browser.runtime)
	Object.defineProperty(browser.runtime, 'sendMessage', { configurable: true, value: async (message: { method?: string }) => {
		if (message.method === 'popup_isSimulationVisualizerOpen') { refreshStarted.resolve(); await releaseRefresh.promise }
		return await originalSend(message)
	} })
	let acknowledged = false
	const imported = modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, { data: { name: 'Interceptor Safe Stack', version: '1.0.0', stacks: [localStack] } }).then(reply => { acknowledged = true; return reply })
	let timeout: ReturnType<typeof setTimeout> | undefined
	try {
		await validationStarted.promise
		assert.equal(acknowledged, false, 'Owner/signature validation must finish before success')
		releaseValidation.resolve()
		const reply = await Promise.race([imported, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Gnosis Safe import waited for simulation refresh')), 1000) })])
		assert.equal(reply.ok, true)
		await refreshStarted.promise
		assert.equal((await modules.getGnosisSafeTransactionStacks())[0]?.transactions.length, 1)
	} finally {
		clearTimeout(timeout)
		releaseValidation.resolve()
		releaseRefresh.resolve()
		await imported
		await waitForBackgroundTasks()
		Object.defineProperty(browser.runtime, 'sendMessage', { configurable: true, value: originalSend })
		fakeGnosisSafeContract.beforeVersionResponse = undefined
	}
})

test('extension Gnosis Safe stack import merges owner signatures into proposal and optimistic metadata', async () => {
	const ownerAccount = gnosisSafeTestOwnerAccount
	const ownerAddress = gnosisSafeTestOwnerAddress
	fakeGnosisSafeContract.owners = [ownerAddress]
	const localTransaction = createGnosisSafeStackTransactionFixture()
	const { safeTx, safeTxHash } = localTransaction
	const signature = await ownerAccount.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(safeTx)))
	const recoveryByte = Number.parseInt(signature.slice(-2), 16)
	const nonCanonicalSignature = ensureHex(`${ signature.slice(0, -2) }${ (recoveryByte - 27).toString(16).padStart(2, '0') }`, 'test Gnosis Safe signature')
	const localStack = createGnosisSafeStackFixture([localTransaction])
	await modules.updateSafeTransactionStacks(() => [localStack])
	await modules.updateInterceptorTransactionStack(() => ({
		operations: [{
			type: 'Transaction',
			preSimulationTransaction: {
				...pendingTransaction.transactionToSimulate,
				signedTransaction,
				simulationOptions: { requiredChainId: fakeRpcNetwork.chainId },
				safeTransaction: localTransaction,
			},
		}],
	}))
	await modules.browserStorageLocalSet2({ pendingTransactionsAndMessages: [] })
	const importedStack = {
		...localStack,
		transactions: [{
			...localTransaction,
			signatures: [{ signer: ownerAddress, signature: nonCanonicalSignature }],
		}],
	}

	const reply = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, {
		data: {
			name: 'Interceptor Safe Stack',
			version: '1.0.0',
			stacks: [importedStack],
		},
	})

	assert.deepEqual(reply, { type: 'ImportSafeStackReply', ok: true })
	const storedSignature = (await modules.getGnosisSafeTransactionStacks())[0]?.transactions[0]?.signatures[0]
	assert.equal(storedSignature?.signer, ownerAddress)
	assert.equal(storedSignature?.signature, signature)
	const optimisticOperation = (await modules.getInterceptorTransactionStack()).operations[0]
	assert.equal(optimisticOperation?.type, 'Transaction')
	if (optimisticOperation?.type !== 'Transaction') throw new Error('Missing imported optimistic Gnosis Safe transaction')
	assert.equal(optimisticOperation.preSimulationTransaction.safeTransaction?.signatures[0]?.signer, ownerAddress)
	assert.equal(optimisticOperation.preSimulationTransaction.safeTransaction?.signatures[0]?.signature, signature)
	const exportReply = await modules.requestGnosisSafeStackExport(simulator.ethereum)
	assert.equal(exportReply.ok, true)
	if (!exportReply.ok) throw new Error(exportReply.message)
	assert.equal(exportReply.safeStackJson.includes(`\"signature\": \"${ signature }\"`), true)
	assert.equal(exportReply.safeStackJson.includes(`\"signature\": \"${ nonCanonicalSignature }\"`), false)
})

test('extension Gnosis Safe stack export and import roundtrip leaves the local stack unchanged', async () => {
	fakeGnosisSafeContract.owners = [gnosisSafeTestOwnerAddress]
	const unsignedLocalTransaction = createGnosisSafeStackTransactionFixture()
	const signature = await gnosisSafeTestOwnerAccount.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(unsignedLocalTransaction.safeTx)))
	const localTransaction = {
		...unsignedLocalTransaction,
		signatures: [{ signer: gnosisSafeTestOwnerAddress, signature }],
	}
	await modules.updateSafeTransactionStacks(() => [createGnosisSafeStackFixture([localTransaction])])
	await modules.updateInterceptorTransactionStack(() => ({
		operations: [{
			type: 'Transaction',
			preSimulationTransaction: {
				...pendingTransaction.transactionToSimulate,
				signedTransaction,
				simulationOptions: { requiredChainId: fakeRpcNetwork.chainId },
				safeTransaction: localTransaction,
			},
		}],
	}))

	const exportReply = await modules.requestGnosisSafeStackExport(simulator.ethereum)
	assert.equal(exportReply.ok, true)
	if (!exportReply.ok) throw new Error(exportReply.message)
	const safeStacksBeforeImport = await modules.getGnosisSafeTransactionStacks()
	const simulationStackBeforeImport = await modules.getInterceptorTransactionStack()
	const exportedStack = GnosisSafeStackExport.parse(JSON.parse(exportReply.safeStackJson))

	const importReply = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, { data: exportedStack })

	assert.deepEqual(importReply, { type: 'ImportSafeStackReply', ok: true })
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), safeStacksBeforeImport)
	assert.deepEqual(await modules.getInterceptorTransactionStack(), simulationStackBeforeImport)
})

test('extension Gnosis Safe stack import recovers a missing Gnosis Safe index from locally created stack operations', async () => {
	const localTransaction = createGnosisSafeStackTransactionFixture()
	await modules.updateSafeTransactionStacks(() => [createGnosisSafeStackFixture([localTransaction])])
	await modules.updateInterceptorTransactionStack(() => ({
		operations: [{
			type: 'Transaction',
			preSimulationTransaction: {
				...pendingTransaction.transactionToSimulate,
				signedTransaction,
				simulationOptions: { requiredChainId: fakeRpcNetwork.chainId },
				safeTransaction: localTransaction,
			},
		}],
	}))

	const exportReply = await modules.requestGnosisSafeStackExport(simulator.ethereum)
	assert.equal(exportReply.ok, true)
	if (!exportReply.ok) throw new Error(exportReply.message)
	const exportedStack = GnosisSafeStackExport.parse(JSON.parse(exportReply.safeStackJson))
	const secondSafeTx = createGnosisSafeTx(fakeRpcNetwork.chainId, activeAddress, {
		to: recipientAddress,
		value: 1n,
		input: new Uint8Array(),
	}, 1n)
	const secondTransaction = {
		...localTransaction,
		safeTx: secondSafeTx,
		safeTxHash: BigInt(getGnosisSafeTxHash(secondSafeTx)),
		transactionIdentifier: 74n,
		websiteOrigin: 'https://later-proposal.example',
	}
	await modules.updateInterceptorTransactionStack((stack) => ({
		operations: [...stack.operations, {
			type: 'Transaction',
			preSimulationTransaction: {
				...pendingTransaction.transactionToSimulate,
				transactionIdentifier: secondTransaction.transactionIdentifier,
				signedTransaction,
				simulationOptions: { requiredChainId: fakeRpcNetwork.chainId },
				safeTransaction: secondTransaction,
			},
		}],
	}))
	await modules.updateSafeTransactionStacks(() => [])

	const importReply = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, { data: exportedStack })

	assert.deepEqual(importReply, { type: 'ImportSafeStackReply', ok: true })
	assert.deepEqual((await modules.getGnosisSafeTransactionStacks())[0]?.transactions, [localTransaction, secondTransaction])
})

test('extension Gnosis Safe stack import does not recover its index from a different local proposal', async () => {
	const exportedTransaction = createGnosisSafeStackTransactionFixture()
	await modules.updateSafeTransactionStacks(() => [createGnosisSafeStackFixture([exportedTransaction])])
	const exportReply = await modules.requestGnosisSafeStackExport(simulator.ethereum)
	assert.equal(exportReply.ok, true)
	if (!exportReply.ok) throw new Error(exportReply.message)
	const exportedStack = GnosisSafeStackExport.parse(JSON.parse(exportReply.safeStackJson))
	const differentSafeTx = createGnosisSafeTx(fakeRpcNetwork.chainId, activeAddress, {
		to: recipientAddress,
		value: 1n,
		input: new Uint8Array(),
	}, 0n)
	const differentLocalTransaction = {
		...exportedTransaction,
		safeTx: differentSafeTx,
		safeTxHash: BigInt(getGnosisSafeTxHash(differentSafeTx)),
	}
	await modules.updateSafeTransactionStacks(() => [])
	await modules.updateInterceptorTransactionStack(() => ({
		operations: [{
			type: 'Transaction',
			preSimulationTransaction: {
				...pendingTransaction.transactionToSimulate,
				signedTransaction,
				simulationOptions: { requiredChainId: fakeRpcNetwork.chainId },
				safeTransaction: differentLocalTransaction,
			},
		}],
	}))

	const importReply = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, { data: exportedStack })

	assert.equal(importReply.ok, false)
	if (importReply.ok) throw new Error('Expected mismatched local proposal failure')
	assert.match(importReply.message, /does not match a locally created Interceptor Gnosis Safe stack/u)
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), [])
})

test('Gnosis Safe stack import preserves a proposal appended while live validation is pending', async () => {
	const ownerAccount = gnosisSafeTestOwnerAccount
	const ownerAddress = gnosisSafeTestOwnerAddress
	fakeGnosisSafeContract.owners = [ownerAddress]
	const firstTransaction = createGnosisSafeStackTransactionFixture({ transactionIdentifier: 73n })
	const { safeTx: firstSafeTx } = firstTransaction
	const signature = await ownerAccount.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(firstSafeTx)))
	const localStack = createGnosisSafeStackFixture([firstTransaction])
	await modules.updateSafeTransactionStacks(() => [localStack])
	await modules.updateInterceptorTransactionStack(() => ({ operations: [] }))

	let signalValidationStarted: (() => void) | undefined
	const validationStarted = new Promise<void>((resolve) => {
		signalValidationStarted = resolve
	})
	let resumeValidation: (() => void) | undefined
	const validationMayResume = new Promise<void>((resolve) => {
		resumeValidation = resolve
	})
	fakeGnosisSafeContract.beforeVersionResponse = async () => {
		signalValidationStarted?.()
		await validationMayResume
	}
	const importPromise = modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, {
		data: {
			name: 'Interceptor Safe Stack',
			version: '1.0.0',
			stacks: [{
				...localStack,
				transactions: [{
					...firstTransaction,
					signatures: [{ signer: ownerAddress, signature }],
				}],
			}],
		},
	})

	try {
		await validationStarted
		const secondSafeTx = createGnosisSafeTx(fakeRpcNetwork.chainId, activeAddress, {
			to: recipientAddress,
			value: 1n,
			input: new Uint8Array(),
		}, 1n)
		const secondTransaction = {
			...firstTransaction,
			safeTx: secondSafeTx,
			safeTxHash: BigInt(getGnosisSafeTxHash(secondSafeTx)),
			transactionIdentifier: 74n,
		}
		await modules.updateSafeTransactionStacks((previousStacks) => previousStacks.map((stack) => ({
			...stack,
			transactions: [...stack.transactions, secondTransaction],
		})))
		resumeValidation?.()
		const reply = await importPromise
		assert.deepEqual(reply, { type: 'ImportSafeStackReply', ok: true })

		const storedTransactions = (await modules.getGnosisSafeTransactionStacks())[0]?.transactions
		assert.equal(storedTransactions?.length, 2)
		assert.equal(storedTransactions?.[0]?.signatures[0]?.signer, ownerAddress)
		assert.equal(storedTransactions?.[1]?.safeTxHash, secondTransaction.safeTxHash)
	} finally {
		resumeValidation?.()
		fakeGnosisSafeContract.beforeVersionResponse = undefined
	}
})

test('extension Gnosis Safe stack import reconciles executed transactions and rejects altered, non-owner, and duplicate-signature exports', async () => {
	const ownerAccount = gnosisSafeTestOwnerAccount
	const ownerAddress = gnosisSafeTestOwnerAddress
	fakeGnosisSafeContract.owners = [ownerAddress]
	const localTransaction = createGnosisSafeStackTransactionFixture({ transactionIdentifier: 71n })
	const { safeTx } = localTransaction
	const signature = await ownerAccount.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(safeTx)))
	const localStack = createGnosisSafeStackFixture([localTransaction])
	const importData = (transactions: readonly typeof localTransaction[]) => ({
		data: {
			name: 'Interceptor Safe Stack' as const,
			version: '1.0.0' as const,
			stacks: [{ ...localStack, transactions }],
		},
	})
	const resetLocalStack = async () => {
		await modules.updateSafeTransactionStacks(() => [localStack])
		await modules.updateInterceptorTransactionStack(() => ({ operations: [] }))
	}

	await resetLocalStack()
	fakeGnosisSafeContract.nonce = 1n
	const staleReply = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, importData([localTransaction]))
	assert.deepEqual(staleReply, { type: 'ImportSafeStackReply', ok: true })
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), [])

	resetFakeGnosisSafeContractState()
	fakeGnosisSafeContract.owners = [ownerAddress]
	await resetLocalStack()
	const extraSafeTx = createGnosisSafeTx(fakeRpcNetwork.chainId, activeAddress, {
		to: recipientAddress,
		value: 1n,
		input: new Uint8Array(),
	}, 1n)
	const alteredReply = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, importData([
		localTransaction,
		{ ...localTransaction, safeTx: extraSafeTx, safeTxHash: BigInt(getGnosisSafeTxHash(extraSafeTx)), transactionIdentifier: 72n },
	]))
	assert.equal(alteredReply.ok, false)
	if (alteredReply.ok) throw new Error('Expected changed transaction list failure')
	assert.match(alteredReply.message, /transaction list was changed/u)

	await resetLocalStack()
	fakeGnosisSafeContract.owners = []
	const nonOwnerReply = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, importData([{
		...localTransaction,
		signatures: [{ signer: ownerAddress, signature }],
	}]))
	assert.equal(nonOwnerReply.ok, false)
	if (nonOwnerReply.ok) throw new Error('Expected non-owner signature failure')
	assert.match(nonOwnerReply.message, /is not an owner of Gnosis Safe/u)

	await resetLocalStack()
	fakeGnosisSafeContract.owners = [ownerAddress]
	fakeGnosisSafeContract.ownerCode = '0x6000'
	const contractOwnerReply = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, importData([{
		...localTransaction,
		signatures: [{ signer: ownerAddress, signature }],
	}]))
	assert.equal(contractOwnerReply.ok, false)
	if (contractOwnerReply.ok) throw new Error('Expected contract-owner signature failure')
	assert.match(contractOwnerReply.message, /supports EOA owners only/u)

	await resetLocalStack()
	fakeGnosisSafeContract.ownerCode = '0x'
	const duplicateSignature = { signer: ownerAddress, signature }
	const duplicateReply = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, importData([{
		...localTransaction,
		signatures: [duplicateSignature, duplicateSignature],
	}]))
	assert.equal(duplicateReply.ok, false)
	if (duplicateReply.ok) throw new Error('Expected duplicate signature failure')
	assert.match(duplicateReply.message, /duplicate owner signatures/u)

	const duplicateStackReply = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, {
		data: {
			name: 'Interceptor Safe Stack',
			version: '1.0.0',
			stacks: [localStack, localStack],
		},
	})
	assert.equal(duplicateStackReply.ok, false)
	if (duplicateStackReply.ok) throw new Error('Expected duplicate Gnosis Safe stack failure')
	assert.match(duplicateStackReply.message, /duplicate entries for the same Gnosis Safe and chain/u)

	const delegateCallSafeTx = {
		...safeTx,
		message: { ...safeTx.message, operation: 1n },
	}
	const delegateCallReply = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, importData([{
		...localTransaction,
		safeTx: delegateCallSafeTx,
		safeTxHash: BigInt(getGnosisSafeTxHash(delegateCallSafeTx)),
	}]))
	assert.equal(delegateCallReply.ok, false)
	if (delegateCallReply.ok) throw new Error('Expected delegatecall Gnosis Safe stack failure')
	assert.match(delegateCallReply.message, /DELEGATECALL is supported only/u)
})

test('extension Gnosis Safe stack export rejects an empty selected-chain stack', async () => {
	await modules.updateSafeTransactionStacks(() => [])

	const emptyReply = await modules.requestGnosisSafeStackExport(simulator.ethereum)

	assert.equal(emptyReply.ok, false)
	if (emptyReply.ok) throw new Error('Expected empty Gnosis Safe export failure')
	assert.match(emptyReply.message, /no Gnosis Safe proposals to export/u)

	await modules.updateSafeTransactionStacks(() => [{
		chainId: fakeRpcNetwork.chainId,
		safeAddress: activeAddress,
		safeVersion: '1.4.1',
		baseNonce: 0n,
		threshold: 2n,
		transactions: [],
	}])
	const emptyRecordReply = await modules.requestGnosisSafeStackExport(simulator.ethereum)
	assert.equal(emptyRecordReply.ok, false)
	if (emptyRecordReply.ok) throw new Error('Expected empty Gnosis Safe record export failure')
	assert.match(emptyRecordReply.message, /no Gnosis Safe proposals to export/u)
})

test('extension Gnosis Safe stack export preserves and includes already executed transactions', async () => {
	const ownerAccount = gnosisSafeTestOwnerAccount
	const ownerAddress = gnosisSafeTestOwnerAddress
	fakeGnosisSafeContract.owners = [ownerAddress]
	const stackTransaction = createGnosisSafeStackTransactionFixture({ transactionIdentifier: 73n })
	const { safeTx } = stackTransaction
	const signature = await ownerAccount.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(safeTx)))
	const signedStackTransaction = {
		...stackTransaction,
		signatures: [{ signer: ownerAddress, signature }],
	}
	await modules.updateSafeTransactionStacks(() => [createGnosisSafeStackFixture([signedStackTransaction])])

	const validReply = await modules.requestGnosisSafeStackExport(simulator.ethereum)
	assert.equal(validReply.ok, true)
	if (!validReply.ok) throw new Error('Expected valid Gnosis Safe export')
	assert.equal(JSON.parse(validReply.safeStackJson).stacks.length, 1)

	const secondSafeTx = createGnosisSafeTx(fakeRpcNetwork.chainId, activeAddress, {
		to: recipientAddress,
		value: 1n,
		input: new Uint8Array(),
	}, 1n)
	const secondSafeTxHash = BigInt(getGnosisSafeTxHash(secondSafeTx))
	const secondSignature = await ownerAccount.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(secondSafeTx)))
	await modules.updateSafeTransactionStacks((stacks) => stacks.map((stack) => ({
		...stack,
		transactions: [...stack.transactions, {
			...stack.transactions[0],
			safeTx: secondSafeTx,
			safeTxHash: secondSafeTxHash,
			transactionIdentifier: 74n,
			signatures: [{ signer: ownerAddress, signature: secondSignature }],
		}],
	})))
	const [stackBeforeExport] = await modules.getGnosisSafeTransactionStacks()
	if (stackBeforeExport === undefined) throw new Error('Missing Gnosis Safe stack before export')
	await modules.updateInterceptorTransactionStack(() => ({
		operations: stackBeforeExport.transactions.map((safeTransaction) => ({
			type: 'Transaction' as const,
			preSimulationTransaction: {
				...pendingTransaction.transactionToSimulate,
				signedTransaction,
				transactionIdentifier: safeTransaction.transactionIdentifier,
				safeTransaction,
			},
		})),
	}))
	const transactionStateBeforeExport = {
		safeTransactionStacks: await modules.getGnosisSafeTransactionStacks(),
		interceptorTransactionStack: await modules.getInterceptorTransactionStack(),
	}
	fakeGnosisSafeContract.nonce = 1n
	let liveSafeStateQueried = false
	fakeGnosisSafeContract.beforeVersionResponse = async () => { liveSafeStateQueried = true }
	const exportReply = await modules.requestGnosisSafeStackExport(simulator.ethereum)
	fakeGnosisSafeContract.beforeVersionResponse = undefined
	assert.equal(exportReply.ok, true)
	if (!exportReply.ok) throw new Error('Expected read-only Gnosis Safe export')
	assert.equal(liveSafeStateQueried, false)
	const exportedStack = JSON.parse(exportReply.safeStackJson).stacks[0]
	assert.equal(exportedStack?.baseNonce, '0x0')
	assert.equal(exportedStack?.transactions.length, 2)
	assert.deepEqual(exportedStack?.transactions.map((transaction: { safeTx: { message: { nonce: string } } }) => transaction.safeTx.message.nonce), ['0', '1'])
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), transactionStateBeforeExport.safeTransactionStacks)
	assert.deepEqual(await modules.getInterceptorTransactionStack(), transactionStateBeforeExport.interceptorTransactionStack)
})

test('whole simulation stack import creates SAFE proposals and signatures on a fresh recipient and merges a repeat import', async () => {
	const { importSimulationStack } = await import('../../app/ts/background/popupMessageHandlers.js')
	const { InterceptorSimulationExport } = await import('../../app/ts/types/visualizer-types.js')
	fakeGnosisSafeContract.owners = [gnosisSafeTestOwnerAddress]
	fakeGnosisSafeContract.threshold = 1n
	const proposal = createGnosisSafeStackTransactionFixture()
	const signature = await gnosisSafeTestOwnerAccount.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(proposal.safeTx)))
	const signedProposal = { ...proposal, signatures: [{ signer: gnosisSafeTestOwnerAddress, signature }] }
	const data = InterceptorSimulationExport.parse(InterceptorSimulationExport.serialize({
		name: 'Interceptor Simulation Export', version: '1.0.0',
		eth_simulateV1: { method: 'eth_simulateV1', params: [{ blockStateCalls: [], traceTransfers: true, validation: true }, 'latest'] },
		safeTransactionStacks: [{ ...createGnosisSafeStackFixture([signedProposal]), threshold: 1n }],
		interceptorSimulateStack: { operations: [{ type: 'Transaction', preSimulationTransaction: {
			...pendingTransaction.transactionToSimulate, signedTransaction: { ...signedTransaction, type: '1559', maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, accessList: [], r: 0n, s: 0n, yParity: 'even' }, safeTransaction: signedProposal,
		} }, { type: 'TimeManipulation', blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 3n, deltaUnit: 'Seconds' } }, { type: 'Transaction', preSimulationTransaction: { ...pendingTransaction.transactionToSimulate, signedTransaction } }] },
	}))
	await modules.updateSafeTransactionStacks(() => [])
	await modules.updateInterceptorTransactionStack(() => ({ operations: [] }))
	const beforeImport = { stack: await modules.getInterceptorTransactionStack(), safes: await modules.getGnosisSafeTransactionStacks() }
	const unsigned = { ...data, safeTransactionStacks: data.safeTransactionStacks?.map((stack) => ({ ...stack, transactions: stack.transactions.map((transaction) => ({ ...transaction, signatures: [] })) })) }
	const unsignedReply = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { method: 'popup_importSimulationStack', data: unsigned }, 'test-stack-page')
	assert.equal(unsignedReply.ok, false)
	assert.ok(unsignedReply.review)
	assert.equal(unsignedReply.review.stacks[0]?.transactions[0]?.signatures.length, 0)
	assert.deepEqual(await modules.getInterceptorTransactionStack(), beforeImport.stack)
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), beforeImport.safes)
	fakeGnosisSafeContract.threshold = 2n
	fakeGnosisSafeContract.owners = [gnosisSafeTestOwnerAddress, recipientAddress]
	const partial = { ...data, safeTransactionStacks: data.safeTransactionStacks?.map((stack) => ({ ...stack, threshold: 2n })) }
	const partialReply = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { method: 'popup_importSimulationStack', data: partial }, 'test-stack-page')
	assert.equal(partialReply.ok, false)
	assert.ok(partialReply.review)
	assert.equal(partialReply.review.stacks[0]?.transactions[0]?.signatures.length, 1)
	assert.deepEqual(await modules.getInterceptorTransactionStack(), beforeImport.stack)
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), beforeImport.safes)
	fakeGnosisSafeContract.threshold = 1n
	fakeGnosisSafeContract.owners = [gnosisSafeTestOwnerAddress]
	const { validateImportedSafeProposals } = await import('../../app/ts/background/importedSafeProposals.js')
	const { admitImportedSimulationStackOperations } = await import('../../app/ts/background/importedSimulationStack.js')
	const validated = await validateImportedSafeProposals(simulator.ethereum, data.safeTransactionStacks ?? [], data.interceptorSimulateStack.operations)
	assert.equal(admitImportedSimulationStackOperations(data.interceptorSimulateStack.operations, new Set()).admitted, false)
	assert.equal(admitImportedSimulationStackOperations(data.interceptorSimulateStack.operations, new Set(validated.flatMap((entry) => entry.exportedTransactionHashes))).admitted, true)
	const unrelatedOperations = data.interceptorSimulateStack.operations.map((operation) => operation.type !== 'Transaction' || operation.preSimulationTransaction.safeTransaction === undefined ? operation : { ...operation, preSimulationTransaction: { ...operation.preSimulationTransaction, safeTransaction: { ...operation.preSimulationTransaction.safeTransaction, safeTxHash: 1n } } })
	assert.equal(admitImportedSimulationStackOperations(unrelatedOperations, new Set(validated.flatMap((entry) => entry.exportedTransactionHashes))).admitted, false)
	const reviewReply = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { method: 'popup_importSimulationStack', data }, 'test-stack-page')
	assert.equal(reviewReply.ok, false)
	if (reviewReply.ok || reviewReply.review === undefined) throw new Error('Expected review for every new SAFE proposal')
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), beforeImport.safes)
	assert.deepEqual(await modules.getInterceptorTransactionStack(), beforeImport.stack)
	const reply = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { method: 'popup_importSimulationStack', data, reviewToken: reviewReply.review.token }, 'test-stack-page')
	assert.equal(reply.ok, true, JSON.stringify(reply))
	const stacks = await modules.getGnosisSafeTransactionStacks()
	const operations = (await modules.getInterceptorTransactionStack()).operations
	assert.equal(stacks[0]?.transactions[0]?.signatures.length, 1)
	assert.equal(operations.length, 3)
	assert.equal(operations[1]?.type, 'TimeManipulation')
	const operation = operations[0]
	if (operation?.type !== 'Transaction') throw new Error('Missing imported SAFE proposal')
	assert.equal(operation.preSimulationTransaction.transactionIdentifier, stacks[0]?.transactions[0]?.transactionIdentifier)
	assert.equal(operation.preSimulationTransaction.signedTransaction.from, proposal.safeTx.domain.verifyingContract)
	assert.equal(operation.preSimulationTransaction.signedTransaction.to, proposal.safeTx.message.to)
	const repeated = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { method: 'popup_importSimulationStack', data }, 'test-stack-page')
	assert.equal(repeated.ok, true)
	assert.equal((await modules.getInterceptorTransactionStack()).operations.length, 5)

	const partialLocal = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { method: 'popup_importSimulationStack', data: { ...unsigned, interceptorSimulateStack: { operations: unsigned.interceptorSimulateStack.operations.filter((operation) => operation.type === 'Transaction' && operation.preSimulationTransaction.safeTransaction !== undefined) } } }, 'test-stack-page')
	assert.equal(partialLocal.ok, true)
	assert.equal((await modules.getInterceptorTransactionStack()).operations.length, 5)
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), stacks)
	const invalidSignature = { ...data, safeTransactionStacks: data.safeTransactionStacks?.map((stack) => ({ ...stack, transactions: stack.transactions.map((transaction) => ({ ...transaction, signatures: [{ signer: recipientAddress, signature }] })) })) }
	const invalidReply = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { method: 'popup_importSimulationStack', data: invalidSignature }, 'test-stack-page')
	assert.equal(invalidReply.ok, false)
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), stacks)
	const tampered = { ...data, safeTransactionStacks: data.safeTransactionStacks?.map((stack) => ({ ...stack, transactions: stack.transactions.map((transaction) => ({ ...transaction, safeTxHash: 1n })) })) }
	const rejected = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { method: 'popup_importSimulationStack', data: tampered }, 'test-stack-page')
	assert.equal(rejected.ok, false)
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), stacks)
})


test('whole stack import retires a recipient SAFE stack whose final nonce is behind the live contract', async () => {
	const { importSimulationStack } = await import('../../app/ts/background/popupMessageHandlers.js')
	const { InterceptorSimulationExport } = await import('../../app/ts/types/visualizer-types.js')
	const stale = createGnosisSafeStackTransactionFixture({ nonce: 0n })
	await modules.updateSafeTransactionStacks(() => [createGnosisSafeStackFixture([stale])])
	await modules.updateInterceptorTransactionStack(() => ({ operations: [{ type: 'Transaction', preSimulationTransaction: { ...pendingTransaction.transactionToSimulate, signedTransaction, transactionIdentifier: stale.transactionIdentifier, safeTransaction: stale } }] }))
	fakeGnosisSafeContract.nonce = 2n
	fakeGnosisSafeContract.threshold = 1n
	fakeGnosisSafeContract.owners = [gnosisSafeTestOwnerAddress]
	const proposal = createGnosisSafeStackTransactionFixture({ nonce: 2n, transactionIdentifier: 71n })
	const signature = await gnosisSafeTestOwnerAccount.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(proposal.safeTx)))
	const incoming = { ...proposal, signatures: [{ signer: gnosisSafeTestOwnerAddress, signature }] }
	const data = InterceptorSimulationExport.parse(InterceptorSimulationExport.serialize({
		name: 'Interceptor Simulation Export', version: '1.0.0',
		eth_simulateV1: { method: 'eth_simulateV1', params: [{ blockStateCalls: [], traceTransfers: true, validation: true }, 'latest'] },
		safeTransactionStacks: [{ ...createGnosisSafeStackFixture([incoming]), threshold: 1n }],
		interceptorSimulateStack: { operations: [{ type: 'Transaction', preSimulationTransaction: {
			...pendingTransaction.transactionToSimulate, signedTransaction: { ...signedTransaction, type: '1559', maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, accessList: [], r: 0n, s: 0n, yParity: 'even' }, safeTransaction: incoming,
		} }, { type: 'Transaction', preSimulationTransaction: { ...pendingTransaction.transactionToSimulate, signedTransaction } }] },
	}))
	const reviewReply = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { method: 'popup_importSimulationStack', data }, 'test-stack-page')
	assert.equal(reviewReply.ok, false)
	if (reviewReply.ok || reviewReply.review === undefined) throw new Error('Expected review for every new SAFE proposal')
	const reply = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { method: 'popup_importSimulationStack', data, reviewToken: reviewReply.review.token }, 'test-stack-page')
	assert.equal(reply.ok, true, JSON.stringify(reply))
	const stack = (await modules.getGnosisSafeTransactionStacks())[0]
	assert.equal(stack?.baseNonce, 2n)
	assert.deepEqual(stack?.transactions.map((transaction) => transaction.safeTxHash), [incoming.safeTxHash])
	const operations = (await modules.getInterceptorTransactionStack()).operations
	assert.equal(operations.length, 2)
	const operation = operations[0]
	if (operation?.type !== 'Transaction') throw new Error('Missing imported SAFE operation')
	assert.equal(operation.preSimulationTransaction.safeTransaction?.safeTxHash, incoming.safeTxHash)
	assert.equal(operation.preSimulationTransaction.transactionIdentifier, stack?.transactions[0]?.transactionIdentifier)
	fakeGnosisSafeContract.nonce = 9n
	fakeGnosisSafeContract.threshold = 2n
	fakeGnosisSafeContract.owners = [gnosisSafeTestOwnerAddress, recipientAddress]
	const alreadyExecuted = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { method: 'popup_importSimulationStack', data }, 'test-stack-page')
	assert.equal(alreadyExecuted.ok, true, JSON.stringify(alreadyExecuted))
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), [])
	const ordinaryOperations = (await modules.getInterceptorTransactionStack()).operations
	assert.equal(ordinaryOperations.length, 2)
	assert.ok(ordinaryOperations.every((entry) => entry.type === 'Transaction' && entry.preSimulationTransaction.safeTransaction === undefined))

})


for (const includeSignature of [false, true]) test(`a fresh recipient reviews a ${ includeSignature ? 'partially signed' : 'unsigned' } SAFE stack, then co-signs and exports it`, async () => {
	const { importSimulationStack } = await import('../../app/ts/background/popupMessageHandlers.js')
	const { InterceptorSimulationExport } = await import('../../app/ts/types/visualizer-types.js')
	const { privateKeyToAccount } = await import('../../app/ts/utils/ethereumPrimitives.js')
	const secondOwner = privateKeyToAccount('0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef')
	fakeGnosisSafeContract.owners = [gnosisSafeTestOwnerAddress, BigInt(secondOwner.address)]
	const proposal = createGnosisSafeStackTransactionFixture()
	const signature = await gnosisSafeTestOwnerAccount.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(proposal.safeTx)))
	const partial = { ...proposal, signatures: includeSignature ? [{ signer: gnosisSafeTestOwnerAddress, signature }] : [] }
	const data = InterceptorSimulationExport.parse(InterceptorSimulationExport.serialize({
		name: 'Interceptor Simulation Export', version: '1.0.0',
		eth_simulateV1: { method: 'eth_simulateV1', params: [{ blockStateCalls: [], traceTransfers: true, validation: true }, 'latest'] },
		safeTransactionStacks: [createGnosisSafeStackFixture([partial])],
		interceptorSimulateStack: { operations: [{ type: 'Transaction', preSimulationTransaction: {
			...pendingTransaction.transactionToSimulate, signedTransaction: { ...signedTransaction, type: '1559', maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, accessList: [], r: 0n, s: 0n, yParity: 'even' }, safeTransaction: partial,
		} }] },
	}))
	await modules.updateSafeTransactionStacks(() => [])
	await modules.updateInterceptorTransactionStack(() => ({ operations: [] }))
	const initial = { safes: await modules.getGnosisSafeTransactionStacks(), operations: await modules.getInterceptorTransactionStack() }
	const request = { method: 'popup_importSimulationStack' as const, data }
	const missingOwner = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, request)
	assert.equal(missingOwner.ok, false)
	if (missingOwner.ok) throw new Error('Expected missing review owner rejection')
	assert.match(missingOwner.message, /^Cannot start SAFE import review:/u)
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), initial.safes)
	assert.deepEqual(await modules.getInterceptorTransactionStack(), initial.operations)
	const first = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, request, 'test-stack-page')
	assert.equal(first.ok, false)
	if (first.ok || first.review === undefined) throw new Error('Expected explicit import review')
	assert.equal(first.review.stacks[0]?.transactions[0]?.safeTxHash, proposal.safeTxHash)
	assert.equal(first.review.stacks[0]?.transactions[0]?.signatures.length, includeSignature ? 1 : 0)
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), initial.safes)
	assert.deepEqual(await modules.getInterceptorTransactionStack(), initial.operations)
	const changed = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { ...request, data: { ...data, interceptorSimulateStack: { operations: [...data.interceptorSimulateStack.operations, { type: 'TimeManipulation', blockTimeManipulation: { type: 'AddToTimestamp', deltaToAdd: 1n, deltaUnit: 'Seconds' } }] } }, reviewToken: first.review.token }, 'test-stack-page')
	assert.equal(changed.ok, false)
	assert.deepEqual(await modules.getInterceptorTransactionStack(), initial.operations)
	const fake = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { ...request, reviewToken: 'unissued-token' }, 'test-stack-page')
	assert.equal(fake.ok, false)
	if (fake.ok) throw new Error('Expected invalid review token rejection')
	assert.match(fake.message, /^Cannot confirm SAFE import review:/u)
	const confirmed = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { ...request, reviewToken: first.review.token }, 'test-stack-page')
	assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
	const stored = (await modules.getGnosisSafeTransactionStacks())[0]
	assert.equal(stored?.transactions[0]?.signatures.length, includeSignature ? 1 : 0)
	const operation = (await modules.getInterceptorTransactionStack()).operations[0]
	if (operation?.type !== 'Transaction') throw new Error('Missing reviewed imported proposal')
	assert.equal(operation.preSimulationTransaction.transactionIdentifier, stored?.transactions[0]?.transactionIdentifier)
	assert.deepEqual(operation.preSimulationTransaction.website, { websiteOrigin: 'Imported SAFE proposal', title: undefined, icon: undefined })
	assert.equal(stored?.transactions[0]?.websiteOrigin, 'Imported SAFE proposal')
	assert.deepEqual(operation.preSimulationTransaction.originalRequestParameters, { method: 'eth_sendTransaction', params: [{ from: proposal.safeTx.domain.verifyingContract, to: proposal.safeTx.message.to, value: proposal.safeTx.message.value, data: proposal.safeTx.message.data }] })
	const replay = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { ...request, reviewToken: first.review.token }, 'test-stack-page')
	assert.equal(replay.ok, false)
	assert.equal((await modules.getInterceptorTransactionStack()).operations.length, 1)
	const conflictingSafeTx = { ...proposal.safeTx, message: { ...proposal.safeTx.message, value: proposal.safeTx.message.value + 1n } }
	const conflictingProposal = { ...proposal, safeTx: conflictingSafeTx, safeTxHash: BigInt(getGnosisSafeTxHash(conflictingSafeTx)), signatures: [] }
	const conflictingData = { ...data, safeTransactionStacks: [createGnosisSafeStackFixture([conflictingProposal])], interceptorSimulateStack: { operations: data.interceptorSimulateStack.operations.map((entry) => entry.type === 'Transaction' ? { ...entry, preSimulationTransaction: { ...entry.preSimulationTransaction, safeTransaction: conflictingProposal } } : entry) } }
	const beforeConflict = { safes: await modules.getGnosisSafeTransactionStacks(), operations: await modules.getInterceptorTransactionStack() }
	const conflict = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { ...request, data: conflictingData }, 'test-stack-page')
	assert.equal(conflict.ok, false)
	if (conflict.ok) throw new Error('Expected conflicting proposal rejection')
	assert.match(conflict.message, /^Cannot merge imported SAFE proposals:.*conflict/u)
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), beforeConflict.safes)
	assert.deepEqual(await modules.getInterceptorTransactionStack(), beforeConflict.operations)
	const secondSignature = await secondOwner.signTypedData(EIP712Message.parse(gnosisSafeTxToTypedDataJson(proposal.safeTx)))
	const merged = await modules.importGnosisSafeStack(simulator.ethereum, simulator.tokenPriceService, { data: { name: 'Interceptor Safe Stack', version: '1.0.0', stacks: [createGnosisSafeStackFixture([{ ...proposal, signatures: [{ signer: gnosisSafeTestOwnerAddress, signature }, { signer: BigInt(secondOwner.address), signature: secondSignature }] }])] } })
	assert.equal(merged.ok, true)
	assert.equal((await modules.getGnosisSafeTransactionStacks())[0]?.transactions[0]?.signatures.length, 2)
	const mirrored = (await modules.getInterceptorTransactionStack()).operations[0]
	if (mirrored?.type !== 'Transaction') throw new Error('Missing co-signed proposal')
	assert.equal(mirrored.preSimulationTransaction.safeTransaction?.signatures.length, 2)
	const exported = await modules.requestGnosisSafeStackExport(simulator.ethereum)
	assert.equal(exported.ok, true)
	if (!exported.ok) throw new Error(exported.message)
	assert.equal(GnosisSafeStackExport.parse(JSON.parse(exported.safeStackJson)).stacks[0]?.transactions[0]?.signatures.length, 2)
})


test('SAFE import rejects oversized envelopes before any contract lookup', async () => {
	const { validateImportedSafeProposals } = await import('../../app/ts/background/importedSafeProposals.js')
	const { SAFE_IMPORT_LIMITS } = await import('../../app/ts/background/gnosisSafeStackImport.js')
	let queriedContract = false
	fakeGnosisSafeContract.beforeVersionResponse = async () => { queriedContract = true }
	const codeReads = fakeGnosisSafeContract.requestedCodeAddresses.length
	const proposal = createGnosisSafeStackTransactionFixture()
	const stack = createGnosisSafeStackFixture([proposal])
	try {
		await assert.rejects(validateImportedSafeProposals(simulator.ethereum, Array.from({ length: SAFE_IMPORT_LIMITS.stacks + 1 }, (_, index) => ({ ...stack, safeAddress: stack.safeAddress + BigInt(index), transactions: [] })), []), /limit/u)
		await assert.rejects(validateImportedSafeProposals(simulator.ethereum, [{ ...stack, transactions: Array.from({ length: SAFE_IMPORT_LIMITS.transactions + 1 }, () => proposal) }], []), /limit/u)
		await assert.rejects(validateImportedSafeProposals(simulator.ethereum, [{ ...stack, transactions: [{ ...proposal, signatures: Array.from({ length: SAFE_IMPORT_LIMITS.signaturesPerTransaction + 1 }, () => ({ signer: gnosisSafeTestOwnerAddress, signature: '0x00' })) }] }], []), /limit/u)
		await assert.rejects(validateImportedSafeProposals(simulator.ethereum, [{ ...stack, transactions: [{ ...proposal, safeTx: { ...proposal.safeTx, message: { ...proposal.safeTx.message, data: new Uint8Array(SAFE_IMPORT_LIMITS.calldataBytes + 1) } } }] }], []), /limit/u)
		assert.equal(queriedContract, false)
		assert.equal(fakeGnosisSafeContract.requestedCodeAddresses.length, codeReads)
	} finally { fakeGnosisSafeContract.beforeVersionResponse = undefined }
})


test('review renewal after another page resets the local stack covers the complete uncommitted import', async () => {
	const { importSimulationStack } = await import('../../app/ts/background/popupMessageHandlers.js')
	const { InterceptorSimulationExport } = await import('../../app/ts/types/visualizer-types.js')
	const first = createGnosisSafeStackTransactionFixture({ nonce: 0n })
	const second = createGnosisSafeStackTransactionFixture({ nonce: 1n, transactionIdentifier: 71n })
	const operation = (proposal: GnosisSafeStackTransaction) => ({ type: 'Transaction' as const, preSimulationTransaction: {
		...pendingTransaction.transactionToSimulate,
		signedTransaction: { ...signedTransaction, type: '1559' as const, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, accessList: [], r: 0n, s: 0n, yParity: 'even' as const },
		transactionIdentifier: proposal.transactionIdentifier, safeTransaction: proposal,
	} })
	await modules.updateSafeTransactionStacks(() => [createGnosisSafeStackFixture([first])])
	await modules.updateInterceptorTransactionStack(() => ({ operations: [operation(first)] }))
	const data = InterceptorSimulationExport.parse(InterceptorSimulationExport.serialize({
		name: 'Interceptor Simulation Export', version: '1.0.0',
		eth_simulateV1: { method: 'eth_simulateV1', params: [{ blockStateCalls: [], traceTransfers: true, validation: true }, 'latest'] },
		safeTransactionStacks: [createGnosisSafeStackFixture([first, second])],
		interceptorSimulateStack: { operations: [operation(first), operation(second)] },
	}))
	const request = { method: 'popup_importSimulationStack' as const, data }
	const initial = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, request, 'page-a')
	if (initial.ok || initial.review === undefined) throw new Error('Expected review for the new second proposal')
	assert.deepEqual(initial.review.stacks.flatMap((stack) => stack.transactions.map((transaction) => transaction.safeTxHash)), [second.safeTxHash])
	assert.equal((await modules.getGnosisSafeTransactionStacks())[0]?.transactions.length, 1)
	await modules.updateSafeTransactionStacks(() => [])
	await modules.updateInterceptorTransactionStack(() => ({ operations: [] }))
	const renewed = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { ...request, reviewToken: initial.review.token }, 'page-a')
	if (renewed.ok || renewed.review === undefined) throw new Error('Expected complete renewed review after local reset')
	assert.deepEqual(renewed.review.stacks.flatMap((stack) => stack.transactions.map((transaction) => transaction.safeTxHash)), [first.safeTxHash, second.safeTxHash])
	assert.deepEqual(await modules.getGnosisSafeTransactionStacks(), [])
	assert.deepEqual((await modules.getInterceptorTransactionStack()).operations, [])
	const confirmed = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { ...request, reviewToken: renewed.review.token }, 'page-a')
	assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
	const stored = (await modules.getGnosisSafeTransactionStacks())[0]
	assert.deepEqual(stored?.transactions.map((transaction) => transaction.safeTxHash), [first.safeTxHash, second.safeTxHash])
	const operations = (await modules.getInterceptorTransactionStack()).operations
	assert.equal(operations.length, 2)
	assert.deepEqual(operations.map((entry) => entry.type === 'Transaction' ? entry.preSimulationTransaction.transactionIdentifier : undefined), stored?.transactions.map((transaction) => transaction.transactionIdentifier))
})


test('whole-stack export captures operations and SAFE proposals together while another page appends', async () => {
	const { createDeferredSignal } = await import('./backgroundEthAccountsTestHarness.js')
	const { requestInterceptorSimulationInput, importSimulationStack } = await import('../../app/ts/background/popupMessageHandlers.js')
	const { updateTransactionState } = await import('../../app/ts/background/storageVariables.js')
	const { InterceptorSimulationExport } = await import('../../app/ts/types/visualizer-types.js')
	const first = createGnosisSafeStackTransactionFixture()
	const nextSafeTx = { ...first.safeTx, message: { ...first.safeTx.message, nonce: 1n } }
	const second = { ...first, safeTx: nextSafeTx, safeTxHash: BigInt(getGnosisSafeTxHash(nextSafeTx)), transactionIdentifier: first.transactionIdentifier + 1n }
	const operation = (safeTransaction: GnosisSafeStackTransaction) => ({ type: 'Transaction' as const, preSimulationTransaction: { ...pendingTransaction.transactionToSimulate, signedTransaction, transactionIdentifier: safeTransaction.transactionIdentifier, safeTransaction } })
	await updateTransactionState(() => ({ safeTransactionStacks: [createGnosisSafeStackFixture([first])], interceptorTransactionStack: { operations: [operation(first)] } }))
	const readStarted = createDeferredSignal()
	const releaseRead = createDeferredSignal()
	let captured = false
	browserMock.setStorageGetHandler(async (_keys, readStoredItems) => {
		const items = readStoredItems()
		if (!captured && 'interceptorTransactionStack' in items) {
			captured = true
			readStarted.resolve()
			await releaseRead.promise
		}
		return items
	})
	const exporting = requestInterceptorSimulationInput(simulator.ethereum)
	try {
		await readStarted.promise
		let appended = false
		const append = updateTransactionState((previous) => {
			appended = true
			return { safeTransactionStacks: [createGnosisSafeStackFixture([first, second])], interceptorTransactionStack: { operations: [...previous.interceptorTransactionStack.operations, operation(second)] } }
		})
		// A queued writer cannot change either store while export is between its two reads.
		await new Promise((resolve) => setTimeout(resolve, 0))
		assert.equal(appended, false)
		releaseRead.resolve()
		const exported = await exporting
		await append
		assert.equal(exported.ok, true)
		if (!exported.ok) throw new Error(exported.message)
		const data = InterceptorSimulationExport.parse(JSON.parse(exported.ethSimulateV1InputString))
		assert.equal(data.safeTransactionStacks?.[0]?.transactions.length, 1)
		assert.equal(data.interceptorSimulateStack.operations.length, 1)
		assert.equal((await modules.getGnosisSafeTransactionStacks())[0]?.transactions.length, 2)
		await updateTransactionState(() => ({ safeTransactionStacks: [], interceptorTransactionStack: { operations: [] } }))
		const request = { method: 'popup_importSimulationStack' as const, data }
		const review = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, request, 'recipient-page')
		if (review.ok || review.review === undefined) throw new Error(`Expected importable reviewed export: ${ JSON.stringify(review) }`)
		const imported = await importSimulationStack(simulator.ethereum, simulator.tokenPriceService, { ...request, reviewToken: review.review.token }, 'recipient-page')
		assert.equal(imported.ok, true, JSON.stringify(imported))
		assert.equal((await modules.getGnosisSafeTransactionStacks())[0]?.transactions.length, 1)
	} finally {
		releaseRead.resolve()
		browserMock.setStorageGetHandler(undefined)
		await exporting
	}
})
