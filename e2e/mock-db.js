const workspace = new Map()

export async function loadCandles() { return [] }
export async function saveCandles() { return undefined }
export async function saveWorkspaceValue(key, value) { workspace.set(key, value) }
export async function loadWorkspaceValue(key) { return workspace.get(key) ?? null }
