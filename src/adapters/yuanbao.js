// 腾讯元宝 Bot（元宝 App「派 → 我的 Bot → 创建 Bot / 关联已有 OpenClaw」拿 AppID/AppSecret）。状态：skeleton。
// 一手资料现状：元宝「开放平台」https://open.yuanbao.tencent.com/docs/overview 面向企业上架 Skill/MCP，
//   **没有公开的 Bot 收发协议文档**；Bot 通道的唯一一手参考是腾讯官方 OpenClaw 插件
//   https://github.com/Tencent/yuanbao-openclaw-plugin （README：只支持 WebSocket；私聊+群聊；收发文本/图片/文件/语音/视频）。
//   该仓库 LICENSE 未被 GitHub 识别（NOASSERTION），实现前需确认许可再参考源码；协议细节（sign-token、WSS protobuf）
//   目前只在社区逆向实现里出现，属于未公开接口，随时可能变。
// 结论：放在最后做；先做「凭据录入 + 连接状态」骨架，等腾讯公开文档或确认插件许可后再实现收发。
import { ChannelAdapter } from './base.js'

export class YuanbaoAdapter extends ChannelAdapter {
  static kind = 'yuanbao'
  static label = '元宝 Bot'
  static maturity = 'skeleton'
  static textLimit = 3000 // 官方插件默认 maxChars
  static login = 'credentials'
  static capabilities = { text: true, image: true, file: true, voice: true, video: true, stream: true, proactive: false, group: true }

  async start () {
    if (!this.secrets.appKey || !this.secrets.appSecret) { this.setState('needs_login', { hint: '在元宝 App「派 → 我的 Bot」创建 Bot，复制 AppID / AppSecret' }); return }
    this.setState('error', { hint: '原型未实现元宝收发（协议未公开），见 DESIGN.md' })
  }

  async reply () { throw Object.assign(new Error('yuanbao adapter not implemented'), { code: 'not-implemented' }) }
}
