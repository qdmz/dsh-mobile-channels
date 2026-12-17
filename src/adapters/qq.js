// QQ 机器人：不自己实现 QQ 协议，直接用腾讯官方 DSH 插件 @tencent-connect/dsh-qqbot（MIT）。
// 本网关只做「检测官方插件是否已安装/启用 + 给出一键安装命令」（见 core/integrations.js 与 GET /v1/integrations/qqbot）。
// 这个类只为在 /v1/info.kinds 里占一个位置，让 App 的「添加通道」宫格能显示 QQ 并跳到官方插件引导；
// 不能 createChannel（返回 use-official-plugin）。
import { ChannelAdapter } from './base.js'

export const QQBOT_PACKAGE = '@tencent-connect/dsh-qqbot'

export class QqAdapter extends ChannelAdapter {
  static kind = 'qq'
  static label = 'QQ 机器人'
  static maturity = 'external'
  static login = 'external'
  static external = { package: QQBOT_PACKAGE, integration: 'qqbot', repo: 'https://github.com/tencent-connect/dsh-qqbot' }
  static capabilities = { text: true, image: true, file: true, voice: true, video: true, stream: true, proactive: true, group: true }

  async start () { this.setState('external', { hint: `由官方插件 ${QQBOT_PACKAGE} 负责` }) }
}
