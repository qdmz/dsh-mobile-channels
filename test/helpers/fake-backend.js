// 可脚本化的 DSH 后端替身（实现 Gateway 需要的 ensureSession / prompt / cancel，并能触发审批回调）。
export function fakeBackend (script = {}) {
  const prompts = []
  let n = 0
  const be = {
    prompts,
    onApproval: null,
    async ensureSession (routeKey, { existing }) { return existing || `s-${++n}` },
    async prompt (sessionId, input, opts) {
      const atts = []
      for (const a of input.attachments || []) atts.push({ kind: a.kind, name: a.name, mime: a.mime, data: a.fetch ? await a.fetch() : null })
      prompts.push({ sessionId, text: input.text, attachments: atts, channel: input.channel })
      const r = script.reply ? await script.reply({ sessionId, input, attachments: atts, be, opts }) : { text: `DSH: ${input.text}` }
      return { reason: 'completed', files: [], images: [], ...(typeof r === 'string' ? { text: r } : r) }
    },
    async cancel () {},
  }
  return be
}
