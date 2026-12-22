'use strict'
const {test} = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const prompt = 'Сколько будет 6 × 7?'

function page(){
  const {demAlicePage}=require('../alice-dom')
  const dom = { location:{href:'https://alice.yandex.ru/'}, Event, URL, users:[],answers:[], done:false, sending:false, clicks:0 }
  class TextArea {
    set value(v){this.text=v}
    get value(){return this.text||''}
    getClientRects(){return [1]}
    dispatchEvent(){dom.input=true}
    focus(){}
  }
  const textarea=dom.textarea=new TextArea()
  const button = { getClientRects:()=>[1], click(){dom.clicks++} }
  dom.document = {
    querySelector(selector){
      if(selector.includes('inputbase-textarea'))return textarea
      if(selector.includes('Отправить'))return button
      if(selector.includes('стоп'))return dom.sending ? button : null
      if(selector.includes('message-completion-marker'))return dom.done ? {} : null
      return null
    },
    querySelectorAll(selector){
      if(selector.includes('futuris-card-renderer-progressive-markdown') && dom.progressive) return [{innerText:dom.progressive}]
      if(selector.includes('markdown-text') && dom.markdown) return [{innerText:dom.markdown}]
      if(selector.includes('from_user')) return dom.users.map(textContent=>({textContent}))
      if(selector.includes('alice-text-bubble-animated') && dom.animated) return [{innerText:dom.animated}]
      if(selector.includes('from_alice')) return dom.answers.map(innerText=>({innerText}))
      return []
    },
  }
  dom.HTMLTextAreaElement=TextArea
  const context=vm.createContext(dom)
  dom.run=op=>JSON.parse(JSON.stringify(vm.runInContext('('+demAlicePage.toString()+')('+JSON.stringify({op,prompt})+')',context)))
  return dom
}
test('Alice adapter requires a fresh chat, verifies the exact draft, and clicks only Send',()=>{
  const p=page()
  p.users=['Старый вопрос']
  assert.ok(p.run('prepare').error)
  p.users=[]
  assert.ok(p.run('prepare').ok)
  assert.equal(p.textarea.value,prompt)
  assert.ok(p.input)
  p.textarea.value='Чужой текст'
  assert.ok(p.run('submit').error)
  assert.equal(p.clicks,0)
  assert.equal(p.textarea.value,'Чужой текст')
  p.textarea.value=prompt
  assert.ok(p.run('submit').ok)
  assert.equal(p.clicks,1)
  p.location.href='https://alice.yandex.ru.example.org/'
  assert.ok(p.run('submit').error)
  assert.equal(p.clicks,1)
})
test('Alice adapter ignores streaming, stale and unrelated answers',()=>{
  const p=page()
  p.users=[prompt]
  p.answers=['4']
  assert.ok(p.run('read').wait)
  p.done=true
  p.sending=true
  assert.ok(p.run('read').wait)
  p.sending=false
  p.answers=['42']
  assert.deepEqual(p.run('read'),{text:'42'})
  p.users=['Чужой вопрос']
  assert.ok(p.run('read').error)
})

test('Alice can complete a streamed response in an animated bubble',()=>{
  const p=page()
  p.users=[prompt]
  p.animated='Объясни ребёнку, почему появляется радуга.'
  p.done=true
  assert.deepEqual(p.run('read'),{text:p.animated})
})

test('completed answer may mount after the marker and use the plain markdown container',()=>{
  const p=page()
  p.users=[prompt]
  p.done=true
  assert.ok(p.run('read').wait)
  p.markdown='42'
  assert.deepEqual(p.run('read'),{text:'42'})
})

test('the progressive markdown card is a text answer only when generation is done',()=>{
  const p=page()
  p.users=[prompt]
  p.progressive='Составь короткое объяснение для школьника.'
  assert.ok(p.run('read').wait)
  p.done=true
  assert.deepEqual(p.run('read'),{text:p.progressive})
})
