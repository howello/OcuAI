import { contextBridge, ipcRenderer } from 'electron'
import type { FloatingAssistantBridge } from '../shared/assistant'

function listen<T>(channel: string, callback: (value: T) => void) {
  const listener = (_: unknown, value: T) => callback(value)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const assistantFloating: FloatingAssistantBridge = {
  showContacts: refresh => ipcRenderer.invoke('assistant:showContacts', refresh),
  filterContacts: query => ipcRenderer.send('assistant:filterContacts', query),
  generate: key => ipcRenderer.invoke('assistant:generate', key),
  copyChoice: (requestId, index, paste) => ipcRenderer.invoke('assistant:copyChoice', requestId, index, paste),
  openSettings: () => ipcRenderer.invoke('assistant:openSettings'),
  cancel: () => ipcRenderer.invoke('assistant:cancel'),
  showMenu: () => ipcRenderer.invoke('assistant:showMenu'),
  getFloatingBounds: () => ipcRenderer.invoke('assistant:getFloatingBounds'),
  setFloatingBounds: point => ipcRenderer.send('assistant:setFloatingBounds', point),
  displayed: (key, id) => ipcRenderer.send('assistant:displayed', key, id),
  onStatus: callback => listen('assistant:status', callback),
  getQueue: () => ipcRenderer.invoke('assistant:getQueue'),
  onSide: callback => listen('assistant:side', callback),
  onQueue: callback => listen('assistant:queue', callback),
  queueAction: (action, key) => ipcRenderer.invoke('assistant:queueAction', action, key),
  onStream: callback => listen('assistant:stream', callback)
}

contextBridge.exposeInMainWorld('electronAPI', { assistantFloating })
