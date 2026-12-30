// Identifies this run of the background worker. Stored claims and acknowledgements that carry another id were made by an earlier run.
export const currentWorkerId = crypto.randomUUID()
