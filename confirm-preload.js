const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('reviewCommand', {
  load: (fn) => ipcRenderer.once('details', (_, details) => fn(details)),
  choose: (ok) => ipcRenderer.send('decision', ok === true),
})
