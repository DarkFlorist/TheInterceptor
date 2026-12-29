import { type EthSimulateV1Params, EthSimulateV1Result } from '../types/ethSimulate-types.js'
import { addressString } from '../utils/bigint.js'
import { ETHEREUM_LOGS_LOGGER_ADDRESS, SYSTEM_ADDRESS } from '../utils/constants.js'

const PROBE_SENDER = 0xc000000000000000000000000000000000000000n
// Must differ from the sender: a node with EIP-7708 active logs no transfer to the same account, so a self-transfer would make a working RPC look unsupported.
const PROBE_RECEIVER = 0xc000000000000000000000000000000000000001n

export const ETH_SIMULATE_SUPPORT_PROBE: EthSimulateV1Params['params'][0] = {
	blockStateCalls: [{
		blockOverrides: {
			baseFeePerGas: 0x9n
		},
		stateOverrides: {
			[addressString(PROBE_SENDER)]: {
				balance: 0x1312d0000n,
			}
		},
		calls: [
			{
				from: PROBE_SENDER,
				to: PROBE_RECEIVER,
				value: 0x1n,
				maxFeePerGas: 0xfn,
			}
		]
	}],
	validation: true,
	traceTransfers: true
}

// The transfer is reported by the tracer, by the protocol once EIP-7708 is active, or by both on some node versions.
export const ethSimulateSupportProbeReturnedEthLog = (serializedResult: unknown) => {
	const result = EthSimulateV1Result.safeParse(serializedResult)
	if (!result.success) return false
	const probeCall = result.value[0]?.calls[0]
	return probeCall?.status === 'success' && probeCall.logs.some((log) => log.address === ETHEREUM_LOGS_LOGGER_ADDRESS || log.address === SYSTEM_ADDRESS)
}
