import { contextBridge, ipcRenderer } from 'electron'
import type { FloatingAssistantBridge } from '../shared/assistant'

function listen<T>(channel: string, callback: (value: T) => void) {
  const listener = (_: unknown, value: T) => callback(value)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const assistantFloating: FloatingAssistantBridge = {
  showContacts: () => ipcRenderer.invoke('assistant:showContacts'),
  generate: key => ipcRenderer.invoke('assistant:generate', key),
  copyChoice: (requestId, index) => ipcRenderer.invoke('assistant:copyChoice', requestId, index),
  openSettings: () => ipcRenderer.invoke('assistant:openSettings'),
  cancel: () => ipcRenderer.invoke('assistant:cancel'),
  showMenu: () => ipcRenderer.invoke('assistant:showMenu'),
  getFloatingBounds: () => ipcRenderer.invoke('assistant:getFloatingBounds'),
  setFloatingBounds: point => ipcRenderer.send('assistant:setFloatingBounds', point),
  onStatus: callback => listen('assistant:status', callback),
  onWaiting: callback => listen('assistant:waiting', callback),
  onStream: callback => listen('assistant:stream', callback)
}

contextBridge.exposeInMainWorld('electronAPI', { assistantFloating })
