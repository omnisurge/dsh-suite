/** Cordis FiberState is inlined in the host. Unknown states never imply readiness. */
function status(fiber, signal, disabled) {
    switch (fiber.state) {
        case 0: // pending
        case 1: // loading
        case 5: // unloading
            return 'pending';
        case 2: // active
            return disabled || signal?.aborted || fiber.isLive === false || fiber.isReady === false
                ? 'pending'
                : 'running';
        case 3:
            return 'failed';
        case 4:
            return 'disabled';
        default:
            return 'unknown';
    }
}
/** A read-only observation, never a configuration write receipt. Keep the original owner across awaits. */
export function observeMcpEntry(entry, expected) {
    if (!entry)
        return { state: 'missing' };
    const fiber = entry.fiber;
    if (expected && expected.fiber !== fiber)
        return { state: 'replaced' };
    const disabled = entry.options.disabled === true;
    if (!fiber)
        return { state: disabled ? 'disabled' : 'pending' };
    const signal = fiber.signal;
    if (expected && expected.signal !== signal)
        return { state: 'replaced' };
    return { state: status(fiber, signal, disabled), owner: Object.freeze({ fiber, signal }) };
}
