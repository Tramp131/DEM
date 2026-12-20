'use strict'
// afterPack-хук electron-builder: подписывает macOS-сборку ad-hoc подписью.
// Без этого после переименования и правки Info.plist подпись Electron не
// сходится с содержимым пакета, и macOS на Apple Silicon пишет, что
// «приложение повреждено». Ad-hoc подпись не заменяет Developer ID, но делает
// пакет целым: достаточно «Открыть» в контекстном меню.
const { execFileSync } = require('node:child_process')
const path = require('node:path')

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return
  const app = path.join(
    context.appOutDir,
    context.packager.appInfo.productFilename + '.app',
  )
  execFileSync('codesign', ['--force', '--deep', '-s', '-', app], {
    stdio: 'inherit',
  })
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], {
    stdio: 'inherit',
  })
}
