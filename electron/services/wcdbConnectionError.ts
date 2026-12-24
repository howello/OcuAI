import type { WcdbConnectionTestResult } from '../../shared/wcdbConnection'

// 仅在初始化返回失败时调用。后续打开账号也可能返回相同的数字。
export function initializationFailure(message: string): WcdbConnectionTestResult {
  const error = /错误码\s*[:：]\s*-101(?!\d)/.test(message)
    ? 'WCDB 组件初始化失败（错误码: -101）。尚未打开数据库，请核对组件版本或联系组件提供方。'
    : message
  return { success: false, failureStage: 'initialization', error }
}
