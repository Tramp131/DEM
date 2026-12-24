'use strict'
;(() => {
  function element(tag, name, text = '') {
    const node = document.createElement(tag)
    node.id = 'stu-paint-' + name
    node.textContent = text
    return node
  }

  window.demPaintDialog = ({ dataUrl, object, color, anchor }, onApply) => {
    return new Promise((resolve, reject) => {
      if (!/^data:image\/(png|jpeg|webp);base64,/i.test(dataUrl)) {
        throw Error('Для перекраски выберите локальное фото PNG, JPEG или WebP.')
      }
      const image = new Image()
      image.onerror = () => reject(Error('Не удалось открыть фото.'))
      image.onload = () => {
        try {
          show(image, object, color, anchor, onApply, resolve)
        } catch (error) {
          reject(error)
        }
      }
      image.src = dataUrl
    })
  }

  function show(image, object, color, anchor, onApply, resolve) {
    const dialog = element('dialog', 'dialog')
    const title = element('h2', 'title', object ? 'Перекраска · ' + object : 'Перекраска фото')
    dialog.setAttribute('aria-labelledby', title.id)
    const stage = element('div', 'stage')
    const canvas = element('canvas', 'canvas')
    canvas.setAttribute('aria-label', 'Выберите область на фото')
    const scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight))
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const ctx = canvas.getContext('2d')
    // Match the sampling grid used by the full-size renderer.
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    const source = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const preview = ctx.createImageData(canvas.width, canvas.height)
    stage.append(canvas)

    const controls = element('div', 'controls')
    function button(name, text, action) {
      const node = element('button', name, text)
      node.type = 'button'
      node.onclick = action
      return node
    }
    const swatch = element('input', 'color')
    swatch.type = 'color'
    swatch.value = color
    const colorLabel = element('label', 'swatch', 'Цвет')
    colorLabel.append(swatch)
    const tolerance = element('input', 'tolerance')
    tolerance.type = 'range'
    tolerance.min = '1'
    tolerance.max = '100'
    tolerance.value = '45'
    const rangeLabel = element('label', 'range', 'Допуск')
    const value = element('span', 'value')
    rangeLabel.append(tolerance, value)
    const add = button('add', 'Добавить', () => setMode(false))
    const exclude = button('exclude', 'Исключить', () => setMode(true))
    const reset = button('reset', 'Сбросить к авто', () => {
      points.length = 0
      setMode(false)
      render()
    })
    const compare = button('compare', 'Показать оригинал', () => {
      showOriginal(!comparing)
    })
    controls.append(colorLabel, rangeLabel, add, exclude, reset, compare)
    const hint = element('p', 'hint', 'Щёлкните по объекту, чтобы выбрать его вручную. Увеличьте допуск, чтобы захватить больше оттенков.')
    const footer = element('div', 'footer')
    const status = element('div', 'status')
    status.setAttribute('role', 'status')
    const cancel = button('cancel', 'Отмена', () => dialog.close())
    const apply = button('apply', 'Сохранить версию', save)
    apply.className = 'primary'
    footer.append(status, cancel, apply)
    dialog.append(title, stage, controls, hint, footer)

    const points = []
    let excluding = false, comparing = false, saved = false, saving = false
    function settings() {
      return { color: swatch.value, tolerance: Number(tolerance.value), points: points.slice() }
    }
    function setMode(negative) {
      excluding = negative
      add.setAttribute('aria-pressed', !negative)
      exclude.setAttribute('aria-pressed', negative)
    }
    function showOriginal(original) {
      comparing = original
      compare.textContent = original ? 'Показать результат' : 'Показать оригинал'
      compare.setAttribute('aria-pressed', original)
      ctx.putImageData(original ? source : preview, 0, 0)
    }
    function render() {
      value.textContent = tolerance.value
      exclude.disabled = reset.disabled = !points.length
      preview.data.set(source.data)
      const changed = window.demPaintPixels(preview, { ...settings(), anchor })
      showOriginal(false)
      apply.disabled = !changed
      status.textContent = changed
        ? (points.length ? 'Точек выбрано: ' + points.length + ' из 16' : 'Автовыбор')
        : 'Щёлкните по области, которую нужно перекрасить.'
    }
    canvas.onclick = event => {
      if (saving) return
      if (points.length >= 16) {
        status.textContent = 'Уже выбрано 16 точек. Для нового выбора нажмите «Сбросить к авто».'
        return
      }
      const bounds = canvas.getBoundingClientRect()
      if (!bounds.width || !bounds.height) return
      const x = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width))
      const y = Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height))
      points.push({ x, y, exclude: excluding })
      render()
    }
    swatch.oninput = tolerance.oninput = render

    async function save() {
      if (apply.disabled) return
      saving = true
      const buttons = [swatch, tolerance, add, exclude, reset, compare, apply, cancel]
      const enabled = buttons.filter(node => !node.disabled)
      for (const node of enabled) node.disabled = true
      status.textContent = 'Сохраняю версию…'
      try {
        await onApply(settings())
        saved = true
        dialog.close()
      } catch (error) {
        saving = false
        for (const node of enabled) node.disabled = false
        status.textContent = error.message || 'Не удалось сохранить версию.'
      }
    }
    dialog.onkeydown = event => {
      if (event.key === 'Escape') event.stopPropagation()
    }
    dialog.oncancel = event => {
      event.preventDefault()
      if (!saving) dialog.close()
    }
    dialog.onclose = () => {
      dialog.remove()
      resolve(saved)
    }
    setMode(false)
    render()
    document.body.append(dialog)
    dialog.showModal()
  }
})()
