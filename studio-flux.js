'use strict'
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawn: launch } = require('node:child_process')
const { imageInfo, transformImage } = require('./images')
const { ensureAssets } = require('./studio-model-cache')

// Pin the runtime release and all three checkpoints, including the text encoder.
// Only the archive for the current host is fetched. No remote manifest or installer.
const release = 'https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1300-43c763e/sd-master-43c763e-bin-'
const runtimes = {
  'darwin-arm64': ['Darwin-macOS-26.7.3-arm64',48836939,'17b1414e04cbf4de047200d71b1163440ac5cb8cb71a8537896975a23f0c680d'],
  'linux-x64': ['Linux-Ubuntu-24.04-x86_64',35524816,'563bd9f8a4ee190fb132ae9b3db35e2690203b95af89be33671d952cdd7ac60e'],
  'win32-x64': ['win-cpu-x64',20744525,'ba1d9ba75db7fba989a3e30075b5e6e4dcfecf1f0317585ba68dac2cb82d050a'],
}
function model(repo,file,size,sha256) {
  return {name:path.posix.basename(file),url:'https://huggingface.co/'+repo+'/'+file+'?download=true',size,sha256}
}
const weights = [
  model('unsloth/FLUX.2-klein-4B-GGUF/resolve/a09d5bb51ac4000ccd9643d10e9db3ed14200508',
    'flux-2-klein-4b-Q4_0.gguf',2460394048,'d7d4c306c1ad9568a26d33cfd32a35aefdb180ca134e76e40d7acdf04b7e62f5'),
  model('unsloth/Qwen3-4B-GGUF/resolve/22c9fc8a8c7700b76a1789366280a6a5a1ad1120',
    'Qwen3-4B-Q4_0.gguf',2375773472,'92f4a83cdfe691b216a949f915e47f35f0ed85b833aa03490c719160ac5cdf7a'),
  model('black-forest-labs/FLUX.2-klein-4B/resolve/e7b7dc27f91deacad38e78976d1f2b499d76a294',
    'vae/diffusion_pytorch_model.safetensors',168120878,'ca70d2202afe6415bdbcb8793ba8cd99fd159cfe6192381504d6c4d3036e0f04'),
]
function assetsFor(host = process.platform+'-'+process.arch, systemVersion = process.getSystemVersion?.()) {
  // LC_BUILD_VERSION in the pinned macOS executable requires macOS 26.
  if (host === 'darwin-arm64' && systemVersion && parseInt(systemVersion,10) < 26) return null
  if (!Object.hasOwn(runtimes,host)) return null
  const [build,size,sha256] = runtimes[host]
  return [{name:'sd-43c763e-'+host+'.zip',url:release+build+'.zip',size,sha256},...weights]
}
function workSize({width,height},gb) {
  const ratio = width/height
  if (ratio > 5 || ratio < 0.2 || Math.min(width,height) < 64)
    throw Error('Для FLUX.2 выберите фото от 64 пикселей по каждой стороне с пропорциями от 1:5 до 5:1.')
  const side = gb < 12 ? 512 : gb < 24 ? 768 : 1024
  const scale = Math.min(1, side/Math.sqrt(width*height), 1536/Math.max(width,height))
  const fit = x => Math.max(64,Math.round(x*scale/16)*16)
  return {width:fit(width),height:fit(height)}
}

async function unpack(cwd,file,asset,exe) {
  const zip = await fs.readFile(file)
  if (createHash('sha256').update(zip).digest('hex') !== asset.sha256)
    throw Error('Повреждён архив движка FLUX.2.')
  const { fflate } = require('./vendor/office')
  const entries = fflate.unzipSync(zip, {filter:({name}) => name === exe ||
    /^[a-z0-9._-]+\.(dll|dylib|so(?:\.\d+)*)$/i.test(name)})
  if (!entries[exe]) throw Error('В архиве отсутствует движок FLUX.2.')
  for (const [name,bytes] of Object.entries(entries))
    await fs.writeFile(path.join(cwd,name),bytes,{flag:'wx',mode:0o700})
}

function execute(spawn,exe,args,cwd,signal,progress) {
  signal.throwIfAborted()
  return new Promise((resolve,reject)=>{
    const env = { HOME:cwd, TMPDIR:cwd, TEMP:cwd, TMP:cwd }
    if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
    if (process.platform === 'linux') env.LD_LIBRARY_PATH = cwd
    const child = spawn(path.join(cwd,exe),args,{cwd,env,stdio:['ignore','pipe','pipe'],windowsHide:true,shell:false})
    // Never forward native logs, which can include local paths and prompt text.
    let sampling = false, step = 0, lowMemory = false
    const readProgress = chunk => {
      if (signal.aborted) return
      const text = chunk.toString()
      if (/out of memory|failed to allocate|allocation failed/i.test(text)) lowMemory = true
      if (text.includes('sampling started:')) {
        sampling = true
        progress('FLUX.2 klein начала генерацию. Всего 4 шага.')
      }
      if (!sampling) return
      for (const match of text.matchAll(/\|\s*([1-4])\/4\s*-/g)) {
        const completed = Number(match[1])
        if (completed <= step) continue
        step = completed
        progress(step === 4 ? 'Сохраняю результат FLUX.2 klein…' : 'FLUX.2 klein завершила шаг ' + step + ' из 4.')
      }
    }
    child.stdout?.on('data',readProgress)
    child.stderr?.on('data',readProgress)
    let timer
    function abort() {
      child.kill()
      timer = setTimeout(()=>child.kill('SIGKILL'),3000)
      timer.unref()
    }
    signal.addEventListener('abort',abort,{once:true})
    // Wait for close before deleting files, including on Windows.
    let failed = false
    child.once('error',()=>{failed=true})
    child.once('close',(code,reason)=>{
      clearTimeout(timer)
      signal.removeEventListener('abort',abort)
      if (signal.aborted) return reject(signal.reason)
      if (lowMemory && code !== 0) return reject(Error('FLUX.2 не хватило памяти. Закройте тяжёлые приложения и повторите запрос.'))
      if (failed || code !== 0)
        return reject(Error('Не удалось запустить или завершить FLUX.2 ('+(reason || code)+'). Проверьте совместимость системы и свободную память.'))
      resolve()
    })
  })
}

function createLocalEditor({
  dir, render, confirm, progress, host = process.platform+'-'+process.arch, assets = assetsFor(host), spawn = launch,
}) {
  if (!assets) return undefined
  const checked = new Map()
  return async function localEditor(data,prompt,signal) {
    signal.throwIfAborted()
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000 || prompt.includes('\0'))
      throw Error('Введите описание правки для FLUX.2 длиной до 2 000 символов.')
    const gb = os.totalmem()/2**30
    const size = workSize(imageInfo(data),gb)
    try {
      await ensureAssets({dir,assets,confirm,signal,progress,checked})
    } catch (error) {
      signal.throwIfAborted()
      if (error.code === 'ENOSPC') throw Error('Не хватает места для модели. Освободите около 6 ГБ на диске.')
      if (error instanceof TypeError || error.cause?.code)
        throw Error('Не удалось загрузить FLUX.2 с GitHub или Hugging Face. Проверьте подключение и повторите запрос, чтобы продолжить.')
      throw error
    }
    signal.throwIfAborted()
    progress('Подготавливаю фотографию для FLUX.2 klein…')
    const input = await transformImage(data,{...size,format:'png'},(fn,arg)=>render(fn,arg,signal))
    const [archive,diffusion,llm,vae] = assets.map(a=>path.join(dir,a.name))
    // /tmp is commonly mounted noexec on Linux.
    const cwd = await fs.mkdtemp(path.join(host === 'linux-x64' ? dir : os.tmpdir(),'dem-flux-'))
    const exe = host === 'win32-x64' ? 'sd-cli.exe' : 'sd-cli'
    try {
      await unpack(cwd,archive,assets[0],exe)
      signal.throwIfAborted()
      await fs.writeFile(path.join(cwd,'photo.png'),input,{mode:0o600})
      await fs.writeFile(path.join(cwd,'prompt.txt'),prompt,{mode:0o600})
      const args = ['--diffusion-model',diffusion,'--llm',llm,'--vae',vae,
        '-r','photo.png','--prompt-file','prompt.txt','-o','result.png',
        '-W',String(size.width),'-H',String(size.height),'--steps','4','--cfg-scale','1',
        '--sampling-method','euler','--mmap','--vae-tiling','--disable-image-metadata',
        '--attn-type','auto,diffusion=flash','-s','42']
      if (gb < 12) args.push('--disable-prefetch','--max-ram','3','--max-vram','3','--offload-to-cpu')
      progress('FLUX.2 klein редактирует фото на этом устройстве ('+size.width+' × '+size.height+'). Это может занять несколько минут.')
      await execute(spawn,exe,args,cwd,signal,progress)
      signal.throwIfAborted()
      const file = path.join(cwd,'result.png')
      const stat = await fs.lstat(file).catch(()=>null)
      if (!stat?.isFile() || stat.size > 16*1024*1024) throw Error('FLUX.2 не вернула изображение допустимого размера.')
      const result = await fs.readFile(file)
      const info = imageInfo(result)
      if (info.mime !== 'image/png' || info.width !== size.width || info.height !== size.height)
        throw Error('FLUX.2 вернула неверный формат или размер фото.')
      return result
    } finally { await fs.rm(cwd,{recursive:true,force:true,maxRetries:3}) }
  }
}

module.exports = { createLocalEditor, assetsFor, workSize }
