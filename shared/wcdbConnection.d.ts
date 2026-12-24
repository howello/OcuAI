export interface WcdbConnectionTestResult {
  success: boolean
  error?: string
  sessionCount?: number
  failureStage?: 'initialization'
}
