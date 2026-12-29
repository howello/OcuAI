import type { PhraseCopy } from '../../shared/clinic'
import type { AssistantClinic } from './assistantClinic'

// 仅接受资料标识，复制正文从主进程重新读取。
export class AssistantPhrases {
  constructor(private clinic: AssistantClinic, private write: (text: string) => void) {}

  copy(account: string, request: PhraseCopy, valid: () => boolean) {
    if (!request || !valid() || 'key' in request || 'fingerprint' in request) return false
    const settings = this.clinic.snapshot(account)
    if (request.revision !== settings.revision) return false
    const item = settings.knowledge.find(k => k.id === request.id && k.version === request.version)
    if (!item || item.kind !== '常用话术' || !valid()) return false
    this.write(item.body)
    return true
  }
}
