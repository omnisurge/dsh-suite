interface McpFiber {
  readonly state: number
  readonly isLive?: boolean
  readonly isReady?: boolean
  readonly signal?: { readonly aborted: boolean }
}
export interface McpEntry {
  readonly options: { readonly disabled?: boolean }
  readonly fiber?: McpFiber | null
}
export interface McpOwner {
  readonly fiber: McpFiber
  readonly signal: McpFiber['signal']
}
export type McpObservation = {
  readonly state: 'missing' | 'replaced' | 'pending' | 'running' | 'failed' | 'disabled' | 'unknown'
  readonly owner?: McpOwner
}

/** Cordis FiberState is inlined in the host. Unknown states never imply readiness. */
function status(fiber: McpFiber, signal: McpFiber['signal'], disabled: boolean) {
  switch (fiber.state) {
    case 0: // pending
    case 1: // loading
    case 5: // unloading
      return 'pending'
    case 2: // active
      return disabled || signal?.aborted || fiber.isLive === false || fiber.isReady === false
        ? 'pending'
        : 'running'
    case 3:
      return 'failed'
    case 4:
      return 'disabled'
    default:
      return 'unknown'
  }
}

/** A read-only observation, never a configuration write receipt. Keep the original owner across awaits. */
export function observeMcpEntry(entry: McpEntry | undefined, expected?: McpOwner): McpObservation {
  if (!entry) return { state: 'missing' }
  const fiber = entry.fiber
  if (expected && expected.fiber !== fiber) return { state: 'replaced' }
  const disabled = entry.options.disabled === true
  if (!fiber) return { state: disabled ? 'disabled' : 'pending' }
  const signal = fiber.signal
  if (expected && expected.signal !== signal) return { state: 'replaced' }
  return { state: status(fiber, signal, disabled), owner: Object.freeze({ fiber, signal }) }
}
