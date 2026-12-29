// 只处理可识别的直接标识符。保留会话所需的日期、金额、度数和术式，不能据此认定匿名化。
const marker = '【信息已隐藏】'
const patterns = [
  /(?:https?:\/\/|www\.)[^\s，。！？、；<>【】]+/gi,
  /[a-z0-9.!#$%&'*+/=?^_{}|~-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi,
  /(?:身份证(?:号码?|件)?|证件号|就诊卡号?|病历号|住院号|门诊号|医保卡号?|银行卡号?|订单号|检查单号|预约编号)\s*[:：为是]?\s*[A-Za-z0-9][A-Za-z0-9 -]{3,35}/gi,
  /(?<!\d)\d{6}[\s-]?(?:19|20)\d{2}[\s-]?\d{4}[\s-]?\d{3}[\dXx](?!\d)/g,
  /(?<!\d)(?:\d[ -]?){14,18}[\dXx](?!\d)/g,
  /(?<!\d)(?:(?:\+?86|0086)[\s-]?)?1[3-9](?:[\s.-]?\d){9}(?!\d)/g,
  /(?<!\d)(?:\(?0\d{2,3}\)?[\s-]?\d{7,8}|400[\s-]?\d{3}[\s-]?\d{4})(?!\d)/g,
  /(?:手机(?:号码?)?|联系电话|联系方式|座机|电话|QQ号?)\s*[:：为是]?\s*\+?\d[\d ()-]{5,22}/gi,
  /(?:微信号|微讯号|加我微信|我的微信|微信[：:]|v信号?|vx|wechat|weixin)\s*[:：为是]?\s*[-_a-z0-9.]{5,40}/gi,
  /wxid_[-_a-z0-9]{3,}/gi,
  /(?:家庭住址|现住址|住址|详细地址|联系地址|收件地址|我住在|我家在|地址[：:])\s*[:：为是]?\s*[^，,。；;！？!?\n【】]{2,100}/g,
  /(?:我叫|本人姓名|姓名|患者名|联系人|收件人|名字叫|名字是)\s*[:：为是]?\s*(?:[\p{Script=Han}·]{2,6}|[a-z][a-z .'-]{1,39})/giu,
  /[\p{Script=Han}]{1,3}(?:先生|女士|太太|同学|小姐)(?=[，,。！!、\s您好你早晚]|$)/gu
]

export function maskIdentifiers(value: string) {
  let text = value.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  for (const pattern of patterns) text = text.replace(pattern, marker)
  return text
}

export function containsIdentifier(value: string) {
  return maskIdentifiers(value).includes(marker)
}

// 资料可填写明确标注的公开院址，聊天记录和模型出站仍使用完整遮盖规则。
export function containsPrivateMaterial(value:string) {
  return containsIdentifier(value.replace(/(医院|来院|院区|门诊)地址[：:]/g,'$1位置 '))
}

// 两类请求共用同一出口，逐个处理字符串，避免跨字段替换破坏 JSON。
export function maskModelContext(context: string) {
  if (!context) return ''
  if (!/^\s*[\[{]/.test(context)) return maskIdentifiers(context)
  return JSON.stringify(JSON.parse(context), (_, value) => typeof value === 'string' ? maskIdentifiers(value) : value)
}
