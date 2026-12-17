export async function waitFor (fn, timeoutMs = 3000, stepMs = 10) {
  const end = Date.now() + timeoutMs
  for (;;) {
    let ok = false
    try { ok = await fn() } catch {}
    if (ok) return
    if (Date.now() > end) throw new Error(`waitFor 超时：${fn.toString().slice(0, 120)}`)
    await new Promise((r) => setTimeout(r, stepMs))
  }
}
