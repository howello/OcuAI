import type { KnowledgeItem } from '../../shared/clinic'

export function KnowledgeQuestions({ item, update }: {
  item: KnowledgeItem; update: (patch: Partial<KnowledgeItem>) => void
}) {
  const count = (text: string, delimiter: RegExp) => new Set(text.split(delimiter)
    .map(v => v.normalize('NFKC').replace(/\s/g, '').toLowerCase()).filter(Boolean)).size
  return <>
    <label>同义问法 · {count(item.aliases, /[,，]/)} / 8
      <input aria-label="同义问法" value={item.aliases} maxLength={180} placeholder="例如 主刀医生，谁做手术，大夫"
        onChange={e => update({ aliases: e.target.value })}/>
      <small>用逗号分隔，每项最多 12 字。填写咨询者常用的说法。</small>
    </label>
    <label>典型问句 · {count(item.questions, /[\r\n]+/)} / 5
      <textarea aria-label="典型问句" rows={3} maxLength={300} value={item.questions} placeholder="例如 谁给我做手术？"
        onChange={e => update({ questions: e.target.value })}/>
      <small>每行一句，每句最多 40 字。请删除可识别个人身份的内容。</small>
    </label>
  </>
}
