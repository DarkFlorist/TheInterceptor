import type { ProtectorContext } from '../protectorTypes.js'
import type { EthereumUnsignedTransaction } from '../../types/wire-types.js'
import { parseTransaction } from '../../utils/calldata.js'
import { getCodeOrError } from './codeVerification.js'

export async function tokenToContract(transaction: EthereumUnsignedTransaction, { chainReads, identify }: Pick<ProtectorContext, 'chainReads' | 'identify'>): Promise<readonly string[]> {
	const transferInfo = parseTransaction(transaction)
	if (transferInfo === undefined) return []
	if (transferInfo.name !== 'transfer' && transferInfo.name !== 'transferFrom') return []
	const code = await getCodeOrError(chainReads, identify, transferInfo.arguments.to)
	if (code.statusCode === 'failure') return [code.message]
	if (!code.hasCode) return []
	if (transaction.to === null) return []
	const to = await identify(transferInfo.arguments.to)
	// Gnosis Safes are contracts built to hold tokens, so a recipient the user saved as a Safe is an intended destination.
	if (to.type === 'safe') return []
	return [`Attempt to send tokens directly to a contract (${ to.name })`]
}
