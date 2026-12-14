// This wire parser is dependency-free so the inpage bridge never imports extension code.
export function parseSafeStackExecutionCommand(value: unknown) {
	if (typeof value !== 'object' || value === null
		|| !('executionId' in value) || typeof value.executionId !== 'string'
		|| !('signerProviderGeneration' in value) || typeof value.signerProviderGeneration !== 'number'
		|| !('chainId' in value) || typeof value.chainId !== 'string' || !/^0x[0-9a-f]+$/iu.test(value.chainId)
		|| !('safeAddress' in value) || typeof value.safeAddress !== 'string' || !/^0x[0-9a-f]{40}$/iu.test(value.safeAddress)
		|| !('executor' in value) || typeof value.executor !== 'string' || !/^0x[0-9a-f]{40}$/iu.test(value.executor)
		|| !('safeTxHash' in value) || typeof value.safeTxHash !== 'string' || !/^0x[0-9a-f]{64}$/iu.test(value.safeTxHash)
		|| !('data' in value) || typeof value.data !== 'string' || !/^0x(?:[0-9a-f]{2})*$/iu.test(value.data)
	) throw new Error('Malformed SAFE execution command.')
	return {
		executionId: value.executionId, signerProviderGeneration: value.signerProviderGeneration,
		chainId: value.chainId, safeAddress: value.safeAddress, executor: value.executor, safeTxHash: value.safeTxHash, data: value.data,
	}
}

export function constrainSafeStackExecutionRequest(request: unknown, command: ReturnType<typeof parseSafeStackExecutionCommand>) {
	if (typeof request !== 'object' || request === null || !('method' in request) || request.method !== 'eth_sendTransaction' || !('params' in request) || !Array.isArray(request.params) || request.params.length !== 1) throw new Error('SAFE execution must remain a transaction submission.')
	const transaction: unknown = request.params[0]
	if (typeof transaction !== 'object' || transaction === null
		|| !('from' in transaction) || typeof transaction.from !== 'string' || transaction.from.toLowerCase() !== command.executor.toLowerCase()
		|| !('to' in transaction) || typeof transaction.to !== 'string' || transaction.to.toLowerCase() !== command.safeAddress.toLowerCase()
		|| ('value' in transaction && transaction.value !== undefined && transaction.value !== '0x0')
		|| (!('data' in transaction) && !('input' in transaction))
		|| ('data' in transaction && transaction.data !== undefined && transaction.data !== command.data)
		|| ('input' in transaction && transaction.input !== undefined && transaction.input !== command.data)
	) throw new Error('The SAFE execution or gas-paying account changed. Review execution again.')
	// The wallet must bind its outer transaction to the proposal's chain even if its network changes after the check.
	return { ...transaction, chainId: command.chainId }
}
