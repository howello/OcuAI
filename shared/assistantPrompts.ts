export type PromptEntry = {
  id:string
  group:string
  label:string
  hint:string
  defaultText:string
  text:string
}
export type PromptEdit = { id:string; text:string; previous:string }
export const promptLimit = 24000
