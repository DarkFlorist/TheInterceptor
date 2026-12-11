import type { ImportedSafeProposalReview } from '../../types/interceptor-reply-messages.js'
import { GnosisSafeTx } from '../../types/personal-message-definitions.js'
import { addressString, bigintToDecimalString, bytes32String, dataStringWith0xStart } from '../../utils/bigint.js'
import { GnosisSafeProposalDetails } from './GnosisSafeProposalDetails.js'

export function ImportedSafeProposalsReview({ review }: { review: ImportedSafeProposalReview }) {
	return <section aria-label = 'Review imported SAFE proposals'>
		<h2>Review imported SAFE proposals</h2>
		<p>These proposals were created elsewhere and may already carry enough owner signatures to execute. Importing them adds them to your local stack for optimistic simulation, assuming they execute in nonce order. It does not sign, execute, or approve them on-chain.</p>
		<p>Inspect the proposals below, then review their simulation results in the SAFE stack before co-signing with your signer wallet.</p>
		{ review.stacks.map((stack) => <div key = { `${ stack.chainId }:${ stack.safeAddress }` }>
			<p>SAFE: { addressString(stack.safeAddress) } · Chain: { stack.chainId.toString() } · Version: { stack.safeVersion }</p>
			{ stack.transactions.map((transaction) => <article key = { transaction.safeTxHash.toString() } class = 'textbox'>
				<p>Nonce: { transaction.safeTx.message.nonce.toString() } · Valid owner signatures: { transaction.signatures.length } / { stack.threshold.toString() }</p>
				<p>Operation: { transaction.safeTx.message.operation === 1n ? 'Delegate call (code runs in the SAFE’s context)' : 'Call' }</p>
				<p>To: { addressString(transaction.safeTx.message.to) }</p>
				<p>Value: { bigintToDecimalString(transaction.safeTx.message.value, 18n) } ether</p>
				<p style = 'overflow-wrap: anywhere'>Calldata: { dataStringWith0xStart(transaction.safeTx.message.data) }</p>
				<p style = 'overflow-wrap: anywhere'>SAFE transaction hash: { bytes32String(transaction.safeTxHash) }</p>
				<GnosisSafeProposalDetails safeTx = { transaction.safeTx } messageReview = { undefined }/>
				<details><summary class = 'paragraph'>Full signing data</summary><pre style = 'white-space: pre-wrap; overflow-wrap: anywhere'>{ JSON.stringify(GnosisSafeTx.serialize(transaction.safeTx), undefined, 2) }</pre></details>
			</article>) }
		</div>) }
	</section>
}
