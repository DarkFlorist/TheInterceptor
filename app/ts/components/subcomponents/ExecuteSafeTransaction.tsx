import { useSignal } from '@preact/signals'
import { useEffect } from 'preact/hooks'
import { sendPopupMessageWithReply } from '../../background/backgroundUtils.js'
import type { GnosisSafeStackTransaction } from '../../types/gnosisSafeTypes.js'
import type { SafeExecutionReply, SafeExecutionWalletSelection } from '../../types/safeStackExecution.js'
import { addressString, bytes32String } from '../../utils/bigint.js'
import { useAsyncState } from '../../utils/preact-utilities.js'
import { AsyncActionButton } from './AsyncAction.js'
import { Notice } from './Error.js'
import { XMarkIcon } from './icons.js'

export function ExecuteSafeTransaction({ transaction }: { transaction: GnosisSafeStackTransaction }) {
	const open = useSignal(false)
	const status = useSignal<SafeExecutionReply | undefined>(undefined)
	const retryAttempt = useSignal(false)
	const retryAcknowledged = useSignal(false)
	const selectedTab = useSignal<number | undefined>(undefined)
	const { value: action, waitFor } = useAsyncState<void>()
	const target = { chainId: transaction.safeTx.domain.chainId, safeAddress: transaction.safeTx.domain.verifyingContract, safeTxHash: transaction.safeTxHash }
	const request = async (wallet?: SafeExecutionWalletSelection, retry = false) => {
		if (retry) retryAttempt.value = true
		if (target.chainId === undefined) throw new Error('The proposal has no chain ID.')
		const reply = await sendPopupMessageWithReply({ method: 'popup_safeExecution', data: { ...target, chainId: target.chainId }, ...(wallet === undefined ? {} : { wallet }), ...(retryAttempt.value ? { retry: true } : {}) })
		if (reply === undefined) throw new Error('Interceptor did not reply to the execution request.')
		status.value = reply
		if (reply.state === 'pending' || reply.state === 'submitted') retryAttempt.value = false
		if (reply.state === 'ready' && !reply.wallets.some((wallet) => wallet.tabId === selectedTab.value)) selectedTab.value = reply.wallets[0]?.tabId
	}
	const refresh = () => { void waitFor(async () => await request()) }
	useEffect(() => {
		if (!open.value || status.value?.state !== 'pending') return
		// Poll durable status, so closing the modal or an MV3 worker restart cannot lose a submitted hash.
		const timer = setInterval(refresh, 2_000)
		return () => clearInterval(timer)
	}, [open.value, status.value?.state])
	const current = status.value
	const busy = action.value.state === 'pending'
	return <>
		<button class = 'btn btn--primary' style = 'display: block; margin: 8px 0 0 auto;' type = 'button' aria-label = 'Execute SAFE proposal' onClick = { () => { open.value = true; retryAttempt.value = false; refresh() } }>Execute</button>
		{ !open.value ? <></> : <div class = 'modal is-active'>
			<div class = 'modal-background'></div>
			<div class = 'modal-card safe-execution-modal'>
				<header class = 'modal-card-head card-header interceptor-modal-head window-header'>
					<div class = 'card-header-title'>Execute SAFE proposal</div>
					<button class = 'card-header-icon' aria-label = 'Close execution' onClick = { () => { open.value = false } }><XMarkIcon /></button>
				</header>
				<section class = 'modal-card-body'><div class = 'card' style = 'margin: 10px;'><div class = 'card-content paragraph'>
					<p class = 'safe-execution-meta'>SAFE { addressString(target.safeAddress) }<br/>Nonce { transaction.safeTx.message.nonce.toString() } · Chain { target.chainId?.toString() }</p>
					<p>Review in Interceptor, then approve in your wallet.</p><p class = 'safe-execution-meta'>The submitting wallet pays network gas; the SAFE does not reimburse it.</p>
					{ current?.state !== 'ready' ? <></> : <>
						{ current.previousError === undefined ? <></> : <Notice text = { current.previousError } /> }
						{ current.wallets.length === 0 ? <Notice text = 'Connect your wallet to a website tab on this chain with this SAFE selected, then refresh.' /> : <label>
							Gas-paying wallet
							<select aria-label = 'Gas-paying wallet' value = { selectedTab.value } disabled = { busy } onChange = { (event) => { selectedTab.value = Number(event.currentTarget.value) } }>
								{ current.wallets.map((wallet) => <option key = { wallet.tabId } value = { wallet.tabId }>{ addressString(wallet.address) } — { wallet.website }</option>) }
							</select>
						</label> }
					</> }
					{ current?.state === 'pending' ? <p role = 'status'>Execution requested. Check Interceptor and your wallet. If the connection was interrupted, check your wallet and the SAFE nonce before submitting elsewhere.</p> : <></> }
					{ current?.state === 'submitted' ? <div role = 'status'><strong>Transaction submitted</strong><p>{ bytes32String(current.transactionHash) }</p><p>Submission is not confirmation. Check the transaction receipt before executing the next proposal.</p></div> : <></> }
					{ current?.state !== 'pending' && current?.state !== 'submitted' ? <></> : <details style = 'margin-top: 16px;'>
						<summary>Recover an interrupted or dropped submission</summary>
						<p>A retry can cost gas even if an earlier transaction is still pending. First check your wallet and the chain.</p>
						<label><input type = 'checkbox' checked = { retryAcknowledged.value } onChange = { (event) => { retryAcknowledged.value = event.currentTarget.checked } } /> I checked and want to prepare another attempt.</label>
						<button class = 'btn btn--outline' disabled = { busy || !retryAcknowledged.value } onClick = { () => { retryAcknowledged.value = false; void waitFor(async () => await request(undefined, true)) } }>Prepare another attempt</button>
					</details> }
					{ current?.state === 'error' ? <Notice text = { current.message } /> : <></> }
					{ action.value.state === 'rejected' ? <Notice text = { action.value.error.message } /> : <></> }
				</div></div></section>
				<footer class = 'modal-card-foot window-footer' style = 'display: flex; justify-content: flex-end; gap: 12px;'>
					<button class = 'btn btn--outline' disabled = { busy } onClick = { refresh }>Refresh status</button>
					{ current?.state !== 'ready' ? <></> : <AsyncActionButton class = 'btn btn--primary' type = 'button' state = { action.value.state } disabled = { selectedTab.value === undefined } ariaLabel = 'Review SAFE execution' text = 'Review execution' pendingText = 'Preparing…' onClick = { () => { const wallet = current.wallets.find((wallet) => wallet.tabId === selectedTab.value); if (wallet !== undefined) void waitFor(async () => await request(wallet)) } } /> }
				</footer>
			</div>
		</div> }
	</>
}
