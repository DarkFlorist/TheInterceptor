import * as funtypes from 'funtypes'
import { InterceptorSimulationExport } from './visualizer-types.js'

export type ImportSimulationStack = funtypes.Static<typeof ImportSimulationStack>
export const ImportSimulationStack = funtypes.ReadonlyObject({
	method: funtypes.Literal('popup_importSimulationStack'),
	data: InterceptorSimulationExport,
}).And(funtypes.ReadonlyPartial({ reviewToken: funtypes.String }))
