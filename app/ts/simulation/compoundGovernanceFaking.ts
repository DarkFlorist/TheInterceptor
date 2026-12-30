import { EthereumAddress, EthereumData, EthereumQuantity } from '../types/wire-types.js'
import { CompoundTimeLock, GovernanceTimelockReadsAbi } from '../utils/abi.js'
import { addressString, bigintSecondsToDate, checksummedAddress, dateToBigintSeconds, stringToUint8Array } from '../utils/bigint.js'
import { MOCK_ADDRESS } from '../utils/constants.js'
import type { EthereumClientService } from './services/EthereumClientService.js'
import { getSimulatedBlockBaseFeePerGas } from './services/simulationBlockParameters.js'
import { getCompoundGovernanceTimeLockMulticall } from '../utils/ethereumByteCodes.js'
import * as funtypes from 'funtypes'
import type { AddressBookEntry } from '../types/addressBookTypes.js'
import { mockSignTransaction } from './services/simulationTransactionSigning.js'
import { DEFAULT_BLOCK_MANIPULATION } from '../config/defaults.js'
import { decodeFunctionOutput, decodeFunctionOutputLoose, decodeFunctionOutputObjectLoose, encodeFunctionCall, encodeFunctionCallLoose, hasFunctionLoose } from '../utils/abiRuntime.js'
import { isExecutionRevert } from '../utils/errors.js'
import { isAbiDataDecodeError } from '../utils/ethereumPrimitives.js'

// keccak256('PROPOSER_ROLE'), the role a governor holds on an OpenZeppelin TimelockController.
const TIMELOCK_PROPOSER_ROLE = '0xb09aa5aeb3702cfd50b6b62bc4532604938f21248a27a1d5ca736082b6819cc1'

// Most timelocks implement only one of the two reads, so a revert or an undecodable reply means that read does not apply. Any other failure, such as a rate limit, stays a failure.
const readIfImplemented = async <Reply>(readFromTimelock: () => Promise<Reply>) => {
	try {
		return await readFromTimelock()
	} catch (error: unknown) {
		if (isAbiDataDecodeError(error) || isExecutionRevert(error)) return undefined
		throw error
	}
}

const isGovernorOfTimelock = async (ethereumClientService: EthereumClientService, timeLockContract: EthereumAddress, governanceContract: EthereumAddress, blockNumber: bigint) => {
	const callTimelock = async (input: string) => await ethereumClientService.call({ to: timeLockContract, input: stringToUint8Array(input) }, blockNumber, undefined)
	const [admin, governorIsProposer] = await Promise.all([
		readIfImplemented(async () => decodeFunctionOutput(GovernanceTimelockReadsAbi, 'admin', await callTimelock(encodeFunctionCall(GovernanceTimelockReadsAbi, 'admin', [])))),
		readIfImplemented(async () => decodeFunctionOutput(GovernanceTimelockReadsAbi, 'hasRole', await callTimelock(encodeFunctionCall(GovernanceTimelockReadsAbi, 'hasRole', [TIMELOCK_PROPOSER_ROLE, addressString(governanceContract)])))),
	])
	return governorIsProposer === true || (admin !== undefined && BigInt(admin) === governanceContract)
}

// The preview replaces the code at the timelock and runs the proposal from there, spending that address's real balance and tokens, and a governance contract can answer timelock() with any address. So the timelock itself has to name the governor, read from the chain and not the simulation stack. A contract built to answer still passes, but it then runs as itself, so only what it holds or may move can appear.
const assertTimelockOfGovernor = async (ethereumClientService: EthereumClientService, timeLockContract: EthereumAddress, governanceContract: EthereumAddress, blockNumber: bigint) => {
	if (await isGovernorOfTimelock(ethereumClientService, timeLockContract, governanceContract, blockNumber)) return
	throw new Error(`No outcome is simulated: ${ checksummedAddress(timeLockContract) } does not name ${ checksummedAddress(governanceContract) } as its admin or proposer, so it cannot be confirmed as this contract's timelock.`)
}

export const simulateCompoundGovernanceExecution = async (ethereumClientService: EthereumClientService, governanceContract: AddressBookEntry, proposalId: EthereumQuantity) => {
	if (!('abi' in governanceContract) || governanceContract.abi === undefined) throw new Error(`We need to have ABI for governance contract ${ checksummedAddress(governanceContract.address) } to be able to proceed :()`)
	const requiredFunctions = ['timelock', 'proposals', 'getActions']

	for (const functionName of requiredFunctions) {
		if (!hasFunctionLoose(governanceContract.abi, functionName)) throw new Error(`The governance contract is not currently supported so we are unable to perform the simulation (Additional details to include in a feature request: The contract is missing \`${ functionName }\`).`)
	}

	const txBase = {
		type: '1559' as const,
		from: MOCK_ADDRESS,
		value: 0n,
		maxFeePerGas: 0n,
		maxPriorityFeePerGas: 0n,
		accessList: [],
		chainId: ethereumClientService.getChainId(),
		nonce: 0n,
	}

	const calls = [
		{ // get timelock
			...txBase,
			gas: 30000n,
			to: governanceContract.address,
			input: stringToUint8Array(encodeFunctionCallLoose(governanceContract.abi, 'timelock', [])),
		},
		{ // get proposals
			...txBase,
			gas: 90000n,
			to: governanceContract.address,
			input: stringToUint8Array(encodeFunctionCallLoose(governanceContract.abi, 'proposals', [EthereumQuantity.serialize(proposalId)])),
		},
		{ // get actions
			...txBase,
			gas: 90000n,
			to: governanceContract.address,
			input: stringToUint8Array(encodeFunctionCallLoose(governanceContract.abi, 'getActions', [EthereumQuantity.serialize(proposalId)])),
		}
	]
	const parentBlock = await ethereumClientService.getBlock(undefined)
	if (parentBlock === null) throw new Error('The latest block is null')
	const input = [ {
		stateOverrides: {},
		transactions: calls.map((call) => ({ signedTransaction: mockSignTransaction(call), executedCallAuthorized: false })),
		signedMessages: [],
		blockTimeManipulation: DEFAULT_BLOCK_MANIPULATION,
		simulateWithZeroBaseFee: true,
	} ] as const

	const governanceContractCalls = (await ethereumClientService.simulate(input, parentBlock.number, undefined))[0]?.calls
	if (governanceContractCalls === undefined) throw new Error('simulateTransactionsAndSignatures returned zero length aray')
	for (const call of governanceContractCalls) {
		if (call.status !== 'success') throw new Error('Failed to retrieve governance contracts information')
	}
	if (governanceContractCalls[0]?.status !== 'success') throw new Error('multicall failed')
	const [timeLockContractResult] = decodeFunctionOutputLoose(governanceContract.abi, 'timelock', governanceContractCalls[0].returnData)
	const timeLockContract = EthereumAddress.parse(funtypes.String.parse(timeLockContractResult))
	await assertTimelockOfGovernor(ethereumClientService, timeLockContract, governanceContract.address, parentBlock.number)
	if (governanceContractCalls[1]?.status !== 'success') throw new Error('proposal simulation call failed')
	const proposal = decodeFunctionOutputObjectLoose(governanceContract.abi, 'proposals', governanceContractCalls[1].returnData)
	const { eta: rawEta } = proposal
	const eta: bigint = funtypes.BigInt.parse(rawEta)
	if (eta === undefined) throw new Error('eta is undefined')
	if (governanceContractCalls[2]?.status !== 'success') throw new Error('getActions return value was undefined')
	const [targets, values, signatures, calldatas] = decodeFunctionOutputLoose(governanceContract.abi, 'getActions', governanceContractCalls[2].returnData)
	const executingTransaction = {
		...txBase,
		from: governanceContract.address,
		to: timeLockContract,
		input: stringToUint8Array(encodeFunctionCallLoose(CompoundTimeLock, 'executeTransactions', [targets, values, signatures, calldatas, eta])),
	}

	if (eta <= dateToBigintSeconds(parentBlock.timestamp)) throw new Error('ETA has passed already')
	const query = [{
		calls: [executingTransaction],
		blockOverrides: {
			prevRandao: 0x1n,
			time: bigintSecondsToDate(eta), // timestamp is set to ETA
			gasLimit: parentBlock.gasLimit,
			feeRecipient: parentBlock.miner,
			baseFeePerGas: getSimulatedBlockBaseFeePerGas(parentBlock)
		},
		stateOverrides: {
			[addressString(timeLockContract)]: { code: getCompoundGovernanceTimeLockMulticall(), stateDiff: {} }
		},
	}]
	const ethSimulateV1CallResult = (await ethereumClientService.ethSimulateV1(query, parentBlock.number, undefined))[0]?.calls[0]
	if (ethSimulateV1CallResult === undefined) throw new Error('ethSimulateV1 result was undefined')
	return {
		// The block the execution ran on. Follow-up reads and the stored state use it, because the node's head may have moved since.
		parentBlock,
		ethSimulateV1CallResult,
		executingTransaction,
		executionTimestamp: bigintSecondsToDate(eta),
		executionStateOverrides: query[0]?.stateOverrides ?? {},
	}
}

export const parseVoteInputParameters = (args: Record<string, unknown>) => {
	const {
		proposalId: rawProposalId,
		support: rawSupport,
		reason: rawReason,
		params: rawParams,
		signature: rawSignature,
		address: rawAddress,
	} = args
	if (rawProposalId === undefined) throw new Error('proposal Id missing from vote call')
	if (rawSupport === undefined) throw new Error('support missing from vote call')
	return {
		proposalId: funtypes.BigInt.parse(rawProposalId),
		support: funtypes.Union(funtypes.Boolean, funtypes.BigInt).parse(rawSupport),
		reason: rawReason !== undefined ? funtypes.String.parse(rawReason) : undefined,
		params: rawParams !== undefined ? EthereumData.parse(rawParams) : undefined,
		signature: rawSignature !== undefined ? EthereumData.parse(rawSignature) : undefined,
		voter: rawAddress !== undefined ? EthereumAddress.parse(rawAddress) : undefined,
	}
}
