import type { ImportedSafeProposalReview } from '../../types/interceptor-reply-messages.js'
import { GnosisSafeTx } from '../../types/personal-message-definitions.js'
import { addressString, bigintToDecimalString, bytes32String, dataStringWith0xStart } from '../../utils/bigint.js'
import { GnosisSafeProposalDetails } from './GnosisSafeProposalDetails.js'

export function ImportedSafeProposalsReview({ review }: { review: ImportedSafeProposalReview }) {
	const count = review.stacks.reduce((total, stack) => total + stack.transactions.length, 0)
	return <section class = 'safe-import-review' aria-label = 'Review imported SAFE proposals'>
		<div class = 'safe-import-review-intro'>
			<h2>{ count } { count === 1 ? 'proposal' : 'proposals' } to add</h2>
			<p>Importing does not sign or execute. Simulation assumes owner approval.</p>
		</div>
		{ review.stacks.map((stack) => <div class = 'safe-import-group' key = { `${ stack.chainId }:${ stack.safeAddress }` }>
			<div class = 'safe-import-account'><span>SAFE · Chain { stack.chainId.toString() }</span><code>{ addressString(stack.safeAddress) }</code></div>
			{ stack.transactions.map((transaction) => <article key = { transaction.safeTxHash.toString() } class = 'safe-import-proposal'>
				<div class = 'safe-import-proposal-meta'>
					<span>Nonce { transaction.safeTx.message.nonce.toString() } · { transaction.safeTx.message.operation === 1n ? 'Delegate call' : transaction.safeTx.message.data.length > 0 ? 'Contract call' : 'Call' }</span>
					<span class = { transaction.signatures.length >= stack.threshold ? 'safe-import-ready' : '' }>{ transaction.signatures.length >= stack.threshold ? 'Enough signatures · ' : '' }{ transaction.signatures.length } / { stack.threshold.toString() } signatures</span>
				</div>
				{ transaction.safeTx.message.operation === 1n ? <p class = 'safe-import-warning'>Delegate call: code runs in this SAFE’s context.</p> : <></> }
				<dl class = 'safe-import-fields'>
					<div><dt>To</dt><dd><code>{ addressString(transaction.safeTx.message.to) }</code></dd></div>
					<div><dt>Amount</dt><dd>{ bigintToDecimalString(transaction.safeTx.message.value, 18n) } ether</dd></div>
				</dl>
				<GnosisSafeProposalDetails safeTx = { transaction.safeTx } messageReview = { undefined }/>
				<details class = 'safe-import-technical'>
					<summary class = 'paragraph'>Transaction data{ transaction.safeTx.message.data.length > 0 ? ` · ${ transaction.safeTx.message.data.length } bytes` : '' }</summary>
					<dl class = 'safe-import-fields'>
						<div><dt>Calldata</dt><dd><code>{ dataStringWith0xStart(transaction.safeTx.message.data) }</code></dd></div>
						<div><dt>SAFE transaction hash</dt><dd><code>{ bytes32String(transaction.safeTxHash) }</code></dd></div>
						<div><dt>SAFE version</dt><dd>{ stack.safeVersion }</dd></div>
					</dl>
					<details><summary class = 'paragraph'>Full signing data</summary><pre>{ JSON.stringify(GnosisSafeTx.serialize(transaction.safeTx), undefined, 2) }</pre></details>
				</details>
			</article>) }
		</div>) }
	</section>
}
