import { test, expect } from 'bun:test'
import { encodeGnosisSafeExecution, GNOSIS_SAFE_EXECUTION_ABI } from '../../app/ts/gnosisSafe/gnosisSafeExecution.js'
import { createGnosisSafeTx } from '../../app/ts/gnosisSafe/gnosisSafeCore.js'
import { decodeFunctionDataStrict } from '../../app/ts/utils/abiRuntime.js'
import { constrainSafeStackExecutionRequest, parseSafeStackExecutionCommand } from '../../app/shared/ts/safeStackExecutionBridge.js'
import { authorizePopupMessage } from '../../app/ts/background/popupMessageAuthorization.js'

const safeAddress = 0x1234567890123456789012345678901234567890n

test('execution encodes the signed call and numerically sorted owner signatures without changing the proposal', () => {
	const signatures = [{ signer: 0x20n, signature: '0x' + '22'.repeat(65) }, { signer: 0x10n, signature: '0x' + '11'.repeat(65) }]
	const safeTx = createGnosisSafeTx(1n, safeAddress, { to: 0x42n, value: 123n, input: Uint8Array.from([1, 2]) }, 7n)
	const encoded = encodeGnosisSafeExecution({ safeTx, signatures, safeTxHash: 1n, transactionIdentifier: 1n, created: new Date(), websiteOrigin: '' })
	const decoded = decodeFunctionDataStrict(GNOSIS_SAFE_EXECUTION_ABI, encoded)
	expect(decoded.functionName).toBe('execTransaction')
	expect(decoded.args).toEqual(['0x0000000000000000000000000000000000000042', 123n, '0x0102', 0n, 0n, 0n, 0n, '0x0000000000000000000000000000000000000000', '0x0000000000000000000000000000000000000000', '0x' + '11'.repeat(65) + '22'.repeat(65)])
	expect(signatures[0]?.signer).toBe(0x20n)
	expect(safeTx.message.nonce).toBe(7n)
})

test('inpage execution wire parser requires the exact chain, executor, SAFE and hash fields', () => {
	const valid = { executionId: 'attempt', signerProviderGeneration: 1, chainId: '0x1', safeAddress: '0x' + '12'.repeat(20), executor: '0x' + '34'.repeat(20), safeTxHash: '0x' + '56'.repeat(32), data: '0x6a761202' }
	expect(parseSafeStackExecutionCommand(valid)).toEqual(valid)
	for (const invalid of [{ ...valid, chainId: 1 }, { ...valid, executor: '0x12' }, { ...valid, safeTxHash: '0x' }, { ...valid, data: '0x1' }, undefined]) expect(() => parseSafeStackExecutionCommand(invalid)).toThrow('Malformed SAFE execution command')
})

test('execution authorization rejects content scripts and other packaged pages on both manifests', () => {
	const previous = Reflect.get(globalThis, 'browser')
	try {
		for (const manifestVersion of [2, 3]) {
			const root = manifestVersion === 2 ? 'moz-extension://extension/' : 'chrome-extension://extension/'
			Reflect.set(globalThis, 'browser', { runtime: { id: 'extension', getManifest: () => ({ manifest_version: manifestVersion }), getURL: (path: string) => new URL(path, root).href } })
			const path = manifestVersion === 2 ? 'html/simulationStack.html' : 'html3/simulationStackV3.html'
			const sender = { id: 'extension', url: root + path, frameId: 0 }
			expect(authorizePopupMessage('popup_safeExecution', sender).authorized).toBe(true)
			for (const invalid of [undefined, { ...sender, frameId: 1 }, { ...sender, id: 'other' }, { ...sender, url: 'https://example.com' }, { ...sender, url: root + 'html3/settingsViewV3.html' }]) expect(authorizePopupMessage('popup_safeExecution', invalid).authorized).toBe(false)
		}
	} finally {
		if (previous === undefined) Reflect.deleteProperty(globalThis, 'browser')
		else Reflect.set(globalThis, 'browser', previous)
	}
})


test('stack execution binds the final wallet request to its payload, payer and chain', () => {
	const command = parseSafeStackExecutionCommand({ executionId: 'attempt', signerProviderGeneration: 1, chainId: '0x1', safeAddress: '0x' + '12'.repeat(20), executor: '0x' + '34'.repeat(20), safeTxHash: '0x' + '56'.repeat(32), data: '0x6a761202' })
	const transaction = { from: command.executor, to: command.safeAddress, data: command.data, value: '0x0' }
	expect(constrainSafeStackExecutionRequest({ method: 'eth_sendTransaction', params: [transaction] }, command)).toEqual({ ...transaction, chainId: '0x1' })
	for (const changed of [{ ...transaction, from: command.safeAddress }, { ...transaction, to: command.executor }, { ...transaction, data: '0x' }, { ...transaction, input: '0x' }, { ...transaction, value: '0x1' }]) expect(() => constrainSafeStackExecutionRequest({ method: 'eth_sendTransaction', params: [changed] }, command)).toThrow('changed')
	expect(() => constrainSafeStackExecutionRequest({ method: 'eth_signTypedData_v4', params: [] }, command)).toThrow('transaction submission')
})
