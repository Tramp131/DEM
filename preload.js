const { contextBridge, ipcRenderer } = require('electron')
const bridge = {
  localPhotoEditor: process.argv.includes('--dem-local-photo'),
  onLocalPhotoProgress(fn) {
    const listener = (_, text) => fn(text)
    ipcRenderer.on('local-photo-progress', listener)
    return () => ipcRenderer.removeListener('local-photo-progress', listener)
  },
  onUpdate: (fn) => ipcRenderer.on('update', (_, data) => fn(data)),
  onUpdater: (fn) => ipcRenderer.on('updater', (_, data) => fn(data)),
}
for (const op of [
  'command',
  'interrupt',
  'terminalInfo',
  'load',
  'persist',
  'closeReady',
  'probe',
  'login',
  'cancelLogin',
  'catalog',
  'browser',
  'store',
  'remove',
  'copy',
  'pick',
  'studio',
  'export',
  'folder',
  'list',
  'view',
  'approve',
  'stop',
  'chat',
  'coach',
  'updateState',
  'updateCheck',
  'updateToken',
  'updateRestart',
]) {
  bridge[op] = async (arg) => {
    const r = await ipcRenderer.invoke(op, arg)
    if (r.error) throw Error(r.error)
    return r.value
  }
}
contextBridge.exposeInMainWorld('dem', bridge)
