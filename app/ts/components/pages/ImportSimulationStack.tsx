import type { ImportedSafeProposalReview } from '../../types/interceptor-reply-messages.js'
import { ImportedSafeProposalsReview } from './ImportedSafeProposalsReview.js'
import { useEffect } from 'preact/hooks'
import { Notice } from '../subcomponents/Error.js'
import { type ComponentChildren, createRef } from 'preact'
import { XMarkIcon } from '../subcomponents/icons.js'
import { type Signal, useComputed, useSignal, useSignalEffect } from '@preact/signals'
import { isJSON } from '../../utils/json.js'
import { getMissingPopupReplyErrorMessage, sendPopupMessageWithReply } from '../../background/backgroundUtils.js'
import { InterceptorSimulationExport } from '../../types/visualizer-types.js'
import { AsyncActionButton } from '../subcomponents/AsyncAction.js'
import { useAsyncState } from '../../utils/preact-utilities.js'

type SimulationInputParams = {
	input: Signal<string>
	isValid: Signal<boolean>
	disabled: boolean,
}

function SimulationInput({ input, disabled, isValid }: SimulationInputParams) {
	const ref = createRef<HTMLTextAreaElement>()
	useEffect(() => { ref.current?.focus() }, [])
	return <textarea
		class = { `simulation-stack-import-input${ isValid.value ? '' : ' simulation-stack-import-input-invalid' }` }
		value = { input.value }
		onInput = { (e) => { input.value = e.currentTarget.value } }
		ref = { ref }
		disabled = { disabled }
		spellcheck = { false }
		aria-invalid = { !isValid.value }
	/>
}

type ImportSimulationStackParam = {
	close: () => void
	simulationInput: Signal<string>
}

export function ImportSimulationStack(param: ImportSimulationStackParam) {
	const { value: importRequestState, waitFor: waitForImport } = useAsyncState<void>()
	const review = useSignal<{ input: string, data: ImportedSafeProposalReview } | undefined>(undefined)
	const acknowledgedReview = useSignal(false)
	const currentReview = useComputed(() => {
		const pending = review.value
		return pending?.input === param.simulationInput.value.trim() ? pending.data : undefined
	})
	useSignalEffect(() => {
		const pending = review.value
		if (pending !== undefined && pending.input !== param.simulationInput.value.trim()) { review.value = undefined; acknowledgedReview.value = false }
	})
	const isImporting = useComputed(() => importRequestState.value.state === 'pending')
	const importError = useComputed(() => importRequestState.value.state === 'rejected' ? importRequestState.value.error.message : undefined)

	const isSubmitButtonDisabled = useComputed(() => errorString.value !== undefined || param.simulationInput.value.trim().length === 0 || isImporting.value || (currentReview.value !== undefined && !acknowledgedReview.value))
	const isValid = useComputed(() => errorString.value === undefined)

	const errorString = useComputed(() => {
		const trimmed = param.simulationInput.value.trim()
		if (trimmed.length === 0) return undefined
		if (!isJSON(trimmed)) return 'not a valid JSON'
		const parseResult = InterceptorSimulationExport.safeParse(JSON.parse(trimmed))
		if (parseResult.success) return undefined
		return `The input needs to be valid Interceptor Simulation Stack Export: ${ parseResult.message }`
	})

	const Text = (param: { text: ComponentChildren }) => {
		return <p class = 'paragraph' style = 'color: var(--subtitle-text-color); text-overflow: ellipsis; overflow: hidden; width: 100%'>
			{ param.text }
		</p>
	}

	const importStack = () => {
		const trimmed = param.simulationInput.value.trim()
		waitForImport(async () => {
			const reply = await sendPopupMessageWithReply({ method: 'popup_importSimulationStack', data: InterceptorSimulationExport.parse(JSON.parse(trimmed)), reviewToken: currentReview.value?.token })
			if (reply === undefined) throw new Error(getMissingPopupReplyErrorMessage('Importing the simulation stack'))
			if (reply.state === 'review-required') {
				acknowledgedReview.value = false
				review.value = { input: trimmed, data: reply.review }
				return
			}
			if (reply.state === 'error') {
				acknowledgedReview.value = false
				review.value = undefined
				throw new Error(reply.message)
			}
			param.close()
		})
	}

	return ( <>
		<div class = 'modal-background'> </div>
		<div class = { currentReview.value === undefined ? 'modal-card' : 'modal-card safe-import-modal' }>
			<header class = 'modal-card-head card-header interceptor-modal-head window-header'>
				<div class = 'card-header-icon unset-cursor'>
					<span class = 'icon'>
						<img src = '../img/address-book.svg' width = '24' height = '24'/>
					</span>
				</div>
				<div class = 'card-header-title'>
					<p class = 'paragraph'> { currentReview.value === undefined ? 'Import Interceptor Simulation Stack' : 'Review SAFE proposals' } </p>
				</div>
				<button class = 'card-header-icon' aria-label = 'close' onClick = { param.close } disabled = { isImporting.value }>
					<XMarkIcon />
				</button>
			</header>
			<section class = 'modal-card-body'>
				{ currentReview.value === undefined ? <div class = 'card' style = 'margin: 10px;'>
					<div class = 'card-content'>
						<div class = 'media'>
							<div class = 'media-content' style = 'overflow-y: unset; overflow-x: unset;'>
								<div class = 'container' style = 'margin-bottom: 10px;'>
									<div class = 'simulation-stack-import-field'>
										<Text text = { 'Interceptor Simulation Stack: ' }/>
										<SimulationInput input = { param.simulationInput } isValid = { isValid } disabled = { isImporting.value }/>
									</div>
								</div>
							</div>
						</div>
					</div>
				</div> : <div class = 'safe-import-input-summary'><span>Stack ready to import</span><button class = 'btn btn--outline' type = 'button' disabled = { isImporting.value } onClick = { () => { review.value = undefined; acknowledgedReview.value = false } }>Edit input</button></div> }
				{ currentReview.value === undefined ? <></> : <div class = 'card' style = 'margin: 10px'><div class = 'card-content paragraph'>
					<ImportedSafeProposalsReview review = { currentReview.value }/>
					<label class = 'safe-import-consent'><input type = 'checkbox' checked = { acknowledgedReview.value } disabled = { isImporting.value } onChange = { (event) => { acknowledgedReview.value = event.currentTarget.checked } }/> Add these proposals for simulation and review.</label>
				</div></div> }
				{ errorString.value === undefined && importError.value === undefined ? <></> : <div style = 'padding: 10px'>
					{ errorString.value !== undefined ? <Notice text = { errorString.value } /> : importError.value !== undefined ? <Notice text = { importError.value } /> : <></> }
				</div> }
			</section>
			<footer class = 'modal-card-foot window-footer' style = 'border-bottom-left-radius: unset; border-bottom-right-radius: unset; border-top: unset; padding: 10px;'>
				<AsyncActionButton class = 'button is-success is-primary' state = { importRequestState.value.state } text = { currentReview.value === undefined ? 'Import' : 'Add to stack' } pendingText = 'Importing...' onClick = { importStack } disabled = { isSubmitButtonDisabled.value } />
			</footer>
		</div>
	</> )
}
