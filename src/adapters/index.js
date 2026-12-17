import { FeishuAdapter } from './feishu.js'
import { WecomAdapter } from './wecom.js'
import { WechatIlinkAdapter } from './wechat-ilink.js'
import { QqAdapter } from './qq.js'
import { YuanbaoAdapter } from './yuanbao.js'
import { DingtalkAdapter } from './dingtalk.js'
import { TelegramAdapter } from './telegram.js'
import { MockAdapter } from './mock.js'

/** kind → 适配器类。App 的「添加通道」列表即来自这里（经 /v1/info）。 */
export const KINDS = Object.fromEntries([FeishuAdapter, WecomAdapter, WechatIlinkAdapter, DingtalkAdapter, TelegramAdapter, QqAdapter, YuanbaoAdapter, MockAdapter].map((K) => [K.kind, K]))
