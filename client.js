window.__ModuleLoader__.load({
  id: "dsh-chat-bookmarks",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
/*
 * dsh-chat-bookmarks — browser half.
 *
 * This file is wrapped into DSH's CommonJS client module by build-client.mjs.
 * It deliberately has no relative imports: the module loader supplies React
 * (and, when present, ReactDOM) while everything else is self-contained.
 */

const React = require('react')
const {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} = React
const h = React.createElement

let ReactDOM = null
try {
  ReactDOM = require('react-dom')
} catch {
  ReactDOM = null
}

const NAME = 'dsh-chat-bookmarks'
const INJECT = ['slots', 'sessions']
const ENDPOINT = '/api/dsh-chat-bookmarks/llm'
const SESSION_KEY_PREFIX = 'dsh-chat-bookmarks:session:v1:'
const STYLE_KEY = 'dsh-chat-bookmarks:style:v1'
const AUTOFILL_DEBOUNCE_MS = 1200
const AUTO_ERROR_COOLDOWN_MS = 20_000
const MAX_AUTO_TURNS = 80
const BATCH_SIZE = 6

let appCtx = null

/* ------------------------------------------------------------------ */
/* Small helpers                                                      */
/* ------------------------------------------------------------------ */

function cx(...parts) {
  return parts.filter(Boolean).join(' ')
}

function clip(value, limit) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`
}

function safeInt(value, fallback = null) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 0 ? number : fallback
}

function readStorage(key, fallback) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback
    const raw = window.localStorage.getItem(key)
    return raw === null ? fallback : JSON.parse(raw)
  } catch {
    return fallback
  }
}

function writeStorage(key, value) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Storage can be unavailable in a privacy-restricted renderer. The
    // in-memory state still works for the current page.
  }
}

function sessionStorageKey(sessionId) {
  return `${SESSION_KEY_PREFIX}${encodeURIComponent(sessionId)}`
}

function sessionTitleOf(sessionId) {
  try {
    const summary = appCtx?.sessions?.list?.getSnapshot?.()?.byId?.[sessionId]
    return clip(summary?.displayTitle || summary?.title || '', 120)
  } catch {
    return ''
  }
}

function initialsOf(text) {
  const value = clip(text, 20)
  return value === '' ? '目' : value.slice(0, 1)
}

/* ------------------------------------------------------------------ */
/* Durable state                                                      */
/* ------------------------------------------------------------------ */

function blankSession() {
  return {
    version: 1,
    active: false,
    activatedAt: 0,
    annotations: {},
    chat: [],
  }
}

function normalizeAnnotation(raw) {
  if (!raw || typeof raw !== 'object') return null
  const title = clip(typeof raw.title === 'string' ? raw.title : '', 80)
  const note = clip(typeof raw.note === 'string' ? raw.note : '', 400)
  if (title === '' && note === '') return null
  const locked = raw.locked === true || raw.source === 'user'
  return {
    title,
    note,
    locked,
    source: locked ? 'user' : 'ai',
    seq: safeInt(raw.seq),
    prompt: clip(typeof raw.prompt === 'string' ? raw.prompt : '', 520),
    response: clip(typeof raw.response === 'string' ? raw.response : '', 900),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    generatedAt: Number.isFinite(raw.generatedAt) ? raw.generatedAt : 0,
  }
}

function normalizeSession(raw) {
  const base = blankSession()
  if (!raw || typeof raw !== 'object') return base
  const annotations = {}
  if (raw.annotations && typeof raw.annotations === 'object') {
    for (const [key, value] of Object.entries(raw.annotations)) {
      const annotation = normalizeAnnotation(value)
      if (annotation !== null) annotations[key] = annotation
    }
  }
  const chat = []
  if (Array.isArray(raw.chat)) {
    for (const item of raw.chat.slice(-30)) {
      if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue
      const content = clip(typeof item.content === 'string' ? item.content : '', 2000)
      if (content === '') continue
      chat.push({
        role: item.role,
        content,
        at: Number.isFinite(item.at) ? item.at : 0,
        styleUpdated: item.styleUpdated === true,
      })
    }
  }
  return {
    version: 1,
    active: raw.active === true,
    activatedAt: Number.isFinite(raw.activatedAt) ? raw.activatedAt : 0,
    annotations,
    chat,
  }
}

function blankStyle() {
  return { summary: '', instructions: '', examples: [], source: '', updatedAt: 0 }
}

function normalizeStyleState(raw) {
  const base = blankStyle()
  if (!raw || typeof raw !== 'object') return base
  const summary = clip(typeof raw.summary === 'string' ? raw.summary : '', 200)
  const instructions = clip(typeof raw.instructions === 'string' ? raw.instructions : '', 1800)
  const examples = Array.isArray(raw.examples)
    ? raw.examples.filter((item) => typeof item === 'string' && item.trim() !== '').slice(0, 8).map((item) => clip(item, 80))
    : []
  if (summary === '' && instructions === '') return base
  return {
    summary,
    instructions,
    examples,
    source: typeof raw.source === 'string' ? raw.source : '',
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  }
}

/* ------------------------------------------------------------------ */
/* Stores                                                             */
/* ------------------------------------------------------------------ */

const sessionCache = new Map()
const sessionSubs = new Map()
const EMPTY_SESSION = blankSession()

function getSessionState(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return EMPTY_SESSION
  const cached = sessionCache.get(sessionId)
  if (cached !== undefined) return cached
  const loaded = normalizeSession(readStorage(sessionStorageKey(sessionId), null))
  sessionCache.set(sessionId, loaded)
  return loaded
}

function emitSession(sessionId) {
  const subscribers = sessionSubs.get(sessionId)
  if (!subscribers) return
  for (const listener of [...subscribers]) {
    try {
      listener()
    } catch {
      // One broken listener must not prevent the rest of the UI updating.
    }
  }
}

function persistSession(sessionId, state) {
  writeStorage(sessionStorageKey(sessionId), state)
}

function updateSession(sessionId, updater) {
  const previous = getSessionState(sessionId)
  const next = updater(previous)
  if (!next || next === previous) return previous
  sessionCache.set(sessionId, next)
  persistSession(sessionId, next)
  emitSession(sessionId)
  return next
}

function subscribeSession(sessionId, listener) {
  let subscribers = sessionSubs.get(sessionId)
  if (!subscribers) {
    subscribers = new Set()
    sessionSubs.set(sessionId, subscribers)
  }
  subscribers.add(listener)
  return () => {
    const current = sessionSubs.get(sessionId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) sessionSubs.delete(sessionId)
  }
}

let styleState = normalizeStyleState(readStorage(STYLE_KEY, null))
const styleSubs = new Set()

function getStyleState() {
  return styleState
}

function subscribeStyle(listener) {
  styleSubs.add(listener)
  return () => styleSubs.delete(listener)
}

function emitStyle() {
  for (const listener of [...styleSubs]) {
    try {
      listener()
    } catch {
      // Ignore a broken subscriber.
    }
  }
}

function setStyleState(next, source) {
  const normalized = normalizeStyleState({
    ...(next || {}),
    source: source || '',
    updatedAt: Date.now(),
  })
  styleState = normalized
  writeStorage(STYLE_KEY, normalized)
  emitStyle()
}

const progressCache = new Map()
const progressSubs = new Map()

function blankProgress() {
  return {
    busy: false,
    phase: '',
    done: 0,
    total: 0,
    error: '',
    notice: '',
    startedAt: 0,
  }
}

const EMPTY_PROGRESS = blankProgress()

function getProgress(sessionId) {
  return progressCache.get(sessionId) || EMPTY_PROGRESS
}

function subscribeProgress(sessionId, listener) {
  let subscribers = progressSubs.get(sessionId)
  if (!subscribers) {
    subscribers = new Set()
    progressSubs.set(sessionId, subscribers)
  }
  subscribers.add(listener)
  return () => {
    const current = progressSubs.get(sessionId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) progressSubs.delete(sessionId)
  }
}

function emitProgress(sessionId) {
  const subscribers = progressSubs.get(sessionId)
  if (!subscribers) return
  for (const listener of [...subscribers]) {
    try {
      listener()
    } catch {
      // Ignore a broken subscriber.
    }
  }
}

function setProgress(sessionId, patch) {
  const previous = getProgress(sessionId)
  const next = { ...previous, ...patch }
  progressCache.set(sessionId, next)
  emitProgress(sessionId)
}

function clearProgress(sessionId) {
  progressCache.delete(sessionId)
  emitProgress(sessionId)
}

let uiState = { open: false, sessionId: null, editTurn: null, focusFormat: false }
const uiSubs = new Set()

function getUiState() {
  return uiState
}

function subscribeUi(listener) {
  uiSubs.add(listener)
  return () => uiSubs.delete(listener)
}

function emitUi() {
  for (const listener of [...uiSubs]) {
    try {
      listener()
    } catch {
      // Ignore a broken subscriber.
    }
  }
}

function openDirectory(sessionId, options = {}) {
  uiState = {
    open: true,
    sessionId,
    editTurn: safeInt(options.editTurn),
    focusFormat: options.focusFormat === true,
  }
  emitUi()
}

function closeDirectory() {
  if (!uiState.open) return
  uiState = { ...uiState, open: false }
  emitUi()
}

/* ------------------------------------------------------------------ */
/* Runtime plumbing                                                   */
/* ------------------------------------------------------------------ */

const controllers = new Map()
const autoErrors = new Map()
const autoAttempted = new Map()
const armedSessions = new Set()

function isArmed(sessionId) {
  return armedSessions.has(sessionId)
}

function armSession(sessionId) {
  armedSessions.add(sessionId)
}

function disarmSession(sessionId) {
  armedSessions.delete(sessionId)
}

function abortWork(sessionId) {
  const controller = controllers.get(sessionId)
  if (controller) {
    try {
      controller.abort('user-stop')
    } catch {
      // Ignore.
    }
  }
}

function setActive(sessionId, active) {
  updateSession(sessionId, (previous) => {
    if (previous.active === active) return previous
    return {
      ...previous,
      active,
      activatedAt: active ? Date.now() : previous.activatedAt,
    }
  })
  if (!active) {
    disarmSession(sessionId)
    abortWork(sessionId)
    autoErrors.delete(sessionId)
    autoAttempted.delete(sessionId)
    setProgress(sessionId, { busy: false, phase: '', error: '', notice: '' })
    if (uiState.open && uiState.sessionId === sessionId) closeDirectory()
  }
}

function saveUserAnnotation(sessionId, turn, title, note) {
  const cleanTitle = clip(title, 80)
  const cleanNote = clip(note, 400)
  updateSession(sessionId, (previous) => {
    const key = String(turn)
    const old = previous.annotations[key]
    if (cleanTitle === '' && cleanNote === '') {
      if (!old) return previous
      const annotations = { ...previous.annotations }
      delete annotations[key]
      return { ...previous, annotations }
    }
    const annotation = {
      title: cleanTitle,
      note: cleanNote,
      locked: true,
      source: 'user',
      seq: safeInt(old?.seq),
      prompt: old?.prompt || '',
      response: old?.response || '',
      updatedAt: Date.now(),
      generatedAt: old?.generatedAt || 0,
    }
    return {
      ...previous,
      annotations: { ...previous.annotations, [key]: annotation },
    }
  })
}

function updateContextForTurn(sessionId, entry) {
  updateSession(sessionId, (previous) => {
    const key = String(entry.turn)
    const old = previous.annotations[key]
    if (!old) return previous
    const nextPrompt = clip(entry.prompt || old.prompt || '', 520)
    const nextResponse = clip(entry.response || old.response || '', 900)
    const nextSeq = safeInt(entry.seq, old.seq)
    if (old.prompt === nextPrompt && old.response === nextResponse && old.seq === nextSeq) return previous
    return {
      ...previous,
      annotations: {
        ...previous.annotations,
        [key]: { ...old, prompt: nextPrompt, response: nextResponse, seq: nextSeq },
      },
    }
  })
}

function applyGeneratedTitle(sessionId, turn, title, entry, options = {}) {
  const clean = clip(title, 80)
  if (clean === '') return false
  let changed = false
  updateSession(sessionId, (previous) => {
    const key = String(turn)
    const old = previous.annotations[key]
    if (old?.locked) return previous
    if (old?.title && old.title.trim() !== '') return previous
    if (options.expectedUpdatedAt !== undefined && old && old.updatedAt !== options.expectedUpdatedAt) {
      return previous
    }
    changed = true
    const annotation = {
      title: clean,
      note: old?.note || '',
      locked: false,
      source: 'ai',
      seq: safeInt(entry?.seq, old?.seq),
      prompt: clip(entry?.prompt || old?.prompt || '', 520),
      response: clip(entry?.response || old?.response || '', 900),
      updatedAt: Date.now(),
      generatedAt: Date.now(),
    }
    return {
      ...previous,
      annotations: { ...previous.annotations, [key]: annotation },
    }
  })
  return changed
}

function replaceAiTitle(sessionId, turn, title, entry, expectedUpdatedAt) {
  const clean = clip(title, 80)
  if (clean === '') return false
  let changed = false
  updateSession(sessionId, (previous) => {
    const key = String(turn)
    const old = previous.annotations[key]
    if (!old || old.locked) return previous
    if (expectedUpdatedAt !== undefined && old.updatedAt !== expectedUpdatedAt) return previous
    changed = true
    return {
      ...previous,
      annotations: {
        ...previous.annotations,
        [key]: {
          ...old,
          title: clean,
          source: 'ai',
          locked: false,
          updatedAt: Date.now(),
          generatedAt: Date.now(),
          seq: safeInt(entry?.seq, old.seq),
          prompt: clip(entry?.prompt || old.prompt || '', 520),
          response: clip(entry?.response || old.response || '', 900),
        },
      },
    }
  })
  return changed
}

function appendChat(sessionId, message) {
  updateSession(sessionId, (previous) => {
    const chat = [...previous.chat, {
      role: message.role,
      content: clip(message.content, 2000),
      at: Date.now(),
      styleUpdated: message.styleUpdated === true,
    }].slice(-30)
    return { ...previous, chat }
  })
}

/* ------------------------------------------------------------------ */
/* Outline and directory model                                        */
/* ------------------------------------------------------------------ */

function normalizeOutline(raw) {
  const source = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.turns)
      ? raw.turns
      : Array.isArray(raw?.value)
        ? raw.value
        : []
  const entries = []
  const seen = new Set()
  for (const item of source) {
    if (!item || typeof item !== 'object') continue
    const turn = safeInt(item.turn)
    if (turn === null || seen.has(turn)) continue
    seen.add(turn)
    entries.push({
      turn,
      seq: safeInt(item.seq),
      prompt: clip(typeof item.prompt === 'string' ? item.prompt : '', 520),
      response: clip(typeof item.response === 'string' ? item.response : '', 900),
    })
  }
  entries.sort((left, right) => left.turn - right.turn)
  return entries
}

function buildEntries(sessionId, outlineRaw) {
  const state = getSessionState(sessionId)
  const byTurn = new Map()
  for (const item of normalizeOutline(outlineRaw)) byTurn.set(item.turn, { ...item })
  for (const [key, annotation] of Object.entries(state.annotations)) {
    const turn = safeInt(key)
    if (turn === null) continue
    const existing = byTurn.get(turn)
    if (existing) {
      existing.prompt = existing.prompt || annotation.prompt || ''
      existing.response = existing.response || annotation.response || ''
      existing.seq = existing.seq ?? annotation.seq ?? null
    } else {
      byTurn.set(turn, {
        turn,
        seq: safeInt(annotation.seq),
        prompt: annotation.prompt || '',
        response: annotation.response || '',
      })
    }
  }
  return [...byTurn.values()]
    .sort((left, right) => left.turn - right.turn)
    .map((entry) => ({
      ...entry,
      annotation: state.annotations[String(entry.turn)] || null,
    }))
}

function annotationOf(state, turn) {
  return state.annotations[String(turn)] || null
}

function hasTitle(annotation) {
  return Boolean(annotation && annotation.title && annotation.title.trim() !== '')
}

function isProtected(annotation) {
  return Boolean(annotation && annotation.locked)
}

function readyForAuto(entries, index, running) {
  return index < entries.length - 1 || running !== true
}

function missingAutoEntries(entries, running) {
  const stateEntries = []
  for (const [index, entry] of entries.entries()) {
    const annotation = entry.annotation
    if (isProtected(annotation)) continue
    if (hasTitle(annotation)) continue
    if (entry.prompt === '' && entry.response === '') continue
    if (!readyForAuto(entries, index, running)) continue
    stateEntries.push(entry)
  }
  return stateEntries
}

function allMissingEntries(entries) {
  return entries.filter((entry) => {
    const annotation = entry.annotation
    if (isProtected(annotation)) return false
    if (hasTitle(annotation)) return false
    return entry.prompt !== '' || entry.response !== ''
  })
}

function userEditedEntries(entries) {
  return entries.filter((entry) => entry.annotation?.locked && hasTitle(entry.annotation))
}

/* ------------------------------------------------------------------ */
/* Client transport                                                   */
/* ------------------------------------------------------------------ */

async function callEndpoint(payload, signal) {
  let response
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw new Error('已停止生成。')
    throw new Error(`无法连接标题服务：${clip(error instanceof Error ? error.message : String(error), 160)}`)
  }
  let data = null
  try {
    data = await response.json()
  } catch {
    // Keep the status-based diagnostic below.
  }
  if (!response.ok || !data || data.ok !== true) {
    const message = data?.error?.message || `标题服务返回 HTTP ${response.status}`
    throw new Error(message)
  }
  return data.value
}

function modelTurn(entry) {
  return {
    turn: entry.turn,
    prompt: entry.prompt || '',
    response: entry.response || '',
    ...entry.annotation?.title ? { currentTitle: entry.annotation.title } : {},
  }
}

function stylePayload() {
  const current = getStyleState()
  if (current.instructions === '' && current.summary === '') return undefined
  return {
    summary: current.summary,
    instructions: current.instructions,
    examples: current.examples,
  }
}

/* ------------------------------------------------------------------ */
/* Generation workflows                                               */
/* ------------------------------------------------------------------ */

function formatPhase(phase) {
  if (phase === 'auto') return '正在自动补全标题'
  if (phase === 'fill') return '正在补全标题'
  if (phase === 'apply') return '正在应用标题格式'
  if (phase === 'learn') return '正在学习标题格式'
  if (phase === 'single') return '正在重新生成标题'
  return '正在处理'
}

async function runTitlesBatch(sessionId, batch, style, signal) {
  return callEndpoint({
    action: 'titles',
    sessionId,
    sessionTitle: sessionTitleOf(sessionId),
    turns: batch.map(modelTurn),
    ...style ? { style } : {},
  }, signal)
}

async function autoFillTitles(sessionId, entries, options = {}) {
  if (controllers.has(sessionId)) return { started: false }
  const state = getSessionState(sessionId)
  if (!state.active) return { started: false }

  const manual = options.manual === true
  const running = options.running === true
  let candidates = manual ? allMissingEntries(entries) : missingAutoEntries(entries, running)

  // A turn is attempted at most once per activation. This is what prevents a
  // model that silently omits one title from causing an endless retry loop:
  // the automatic effect sees the ledger, while an explicit "补全" click
  // bypasses the filter and can retry. New turns get fresh ids.
  let attempted = autoAttempted.get(sessionId)
  if (!attempted) {
    attempted = new Set()
    autoAttempted.set(sessionId, attempted)
  }
  if (!manual) candidates = candidates.filter((entry) => !attempted.has(entry.turn))

  if (candidates.length > MAX_AUTO_TURNS) candidates = candidates.slice(-MAX_AUTO_TURNS)
  if (candidates.length === 0) {
    if (manual) setProgress(sessionId, {
      busy: false,
      phase: '',
      done: 0,
      total: 0,
      error: '',
      notice: '目录里没有缺少标题的段落。',
      startedAt: 0,
    })
    return { started: false, created: 0 }
  }

  const attemptedThisRun = []
  for (const entry of candidates) {
    attempted.add(entry.turn)
    attemptedThisRun.push(entry.turn)
  }

  const controller = new AbortController()
  controllers.set(sessionId, controller)
  const style = options.style || stylePayload()
  let created = 0
  setProgress(sessionId, {
    busy: true,
    phase: manual ? 'fill' : 'auto',
    done: 0,
    total: candidates.length,
    error: '',
    notice: '',
    startedAt: Date.now(),
  })

  try {
    for (let offset = 0; offset < candidates.length; offset += BATCH_SIZE) {
      if (controller.signal.aborted) throw new Error('已停止生成。')
      const batch = candidates.slice(offset, offset + BATCH_SIZE)
      const result = await runTitlesBatch(sessionId, batch, style, controller.signal)
      const titles = Array.isArray(result?.titles) ? result.titles : []
      const byTurn = new Map(batch.map((entry) => [entry.turn, entry]))
      for (const item of titles) {
        const entry = byTurn.get(Number(item.turn))
        if (!entry) continue
        if (applyGeneratedTitle(sessionId, entry.turn, item.title, entry)) created += 1
      }
      setProgress(sessionId, {
        done: Math.min(candidates.length, offset + batch.length),
      })
    }
    autoErrors.delete(sessionId)
    setProgress(sessionId, {
      busy: false,
      phase: '',
      notice: created > 0 ? `已补齐 ${created} 个小标题。已有标题没有被改写。` : '模型没有返回新的可用标题。',
      done: candidates.length,
      total: candidates.length,
    })
    return { started: true, created }
  } catch (error) {
    const aborted = controller.signal.aborted
    if (!aborted) {
      autoErrors.set(sessionId, Date.now())
      // A transport/API failure did not really receive an automatic attempt's
      // answer. Clearing the ledger lets a later outline change try again; the
      // error cooldown still prevents an immediate retry storm.
      if (attempted) {
        for (const turn of attemptedThisRun) attempted.delete(turn)
      }
    }
    setProgress(sessionId, {
      busy: false,
      phase: '',
      error: aborted ? '' : clip(error instanceof Error ? error.message : String(error), 300),
      notice: aborted ? '已停止生成。' : '',
    })
    return { started: true, created, error }
  } finally {
    if (controllers.get(sessionId) === controller) controllers.delete(sessionId)
  }
}

async function regenerateOne(sessionId, entry) {
  if (controllers.has(sessionId)) return
  const annotation = annotationOf(getSessionState(sessionId), entry.turn)
  if (isProtected(annotation)) return
  const controller = new AbortController()
  controllers.set(sessionId, controller)
  setProgress(sessionId, {
    busy: true,
    phase: 'single',
    done: 0,
    total: 1,
    error: '',
    notice: '',
    startedAt: Date.now(),
  })
  try {
    const result = await runTitlesBatch(sessionId, [entry], stylePayload(), controller.signal)
    const title = result?.titles?.find((item) => Number(item.turn) === entry.turn)?.title
    if (!title) throw new Error('模型没有返回这一段的标题。')
    replaceAiTitle(sessionId, entry.turn, title, entry)
    setProgress(sessionId, {
      busy: false,
      phase: '',
      done: 1,
      total: 1,
      notice: '这一段的标题已由你手动触发重写。',
    })
  } catch (error) {
    setProgress(sessionId, {
      busy: false,
      phase: '',
      error: controller.signal.aborted ? '' : clip(error instanceof Error ? error.message : String(error), 300),
      notice: controller.signal.aborted ? '已停止生成。' : '',
    })
  } finally {
    if (controllers.get(sessionId) === controller) controllers.delete(sessionId)
  }
}

async function applyAllTitles(sessionId, entries) {
  if (controllers.has(sessionId)) return
  const style = stylePayload()
  if (style === undefined) {
    setProgress(sessionId, { error: '还没有可用的标题格式，请先一键学习或和模型讨论格式。', busy: false })
    return
  }
  const targets = entries.filter((entry) => {
    const annotation = entry.annotation
    return Boolean(annotation && hasTitle(annotation) && !annotation.locked)
  })
  if (targets.length === 0) {
    setProgress(sessionId, { busy: false, notice: '没有可改写的 AI 标题；手改标题始终保留。', error: '' })
    return
  }

  const controller = new AbortController()
  controllers.set(sessionId, controller)
  let applied = 0
  setProgress(sessionId, {
    busy: true,
    phase: 'apply',
    done: 0,
    total: targets.length,
    error: '',
    notice: '',
    startedAt: Date.now(),
  })
  try {
    for (let offset = 0; offset < targets.length; offset += BATCH_SIZE) {
      if (controller.signal.aborted) throw new Error('已停止生成。')
      const batch = targets.slice(offset, offset + BATCH_SIZE)
      const expected = new Map(batch.map((entry) => [entry.turn, entry.annotation.updatedAt]))
      const result = await runTitlesBatch(sessionId, batch, style, controller.signal)
      const byTurn = new Map(batch.map((entry) => [entry.turn, entry]))
      for (const item of result?.titles || []) {
        const entry = byTurn.get(Number(item.turn))
        if (!entry) continue
        if (replaceAiTitle(sessionId, entry.turn, item.title, entry, expected.get(entry.turn))) applied += 1
      }
      setProgress(sessionId, { done: Math.min(targets.length, offset + batch.length) })
    }
    const protectedCount = entries.filter((entry) => entry.annotation?.locked && hasTitle(entry.annotation)).length
    setProgress(sessionId, {
      busy: false,
      phase: '',
      notice: `已按当前格式改写 ${applied} 个 AI 标题；${protectedCount} 个手改标题保持不变。`,
      done: targets.length,
      total: targets.length,
    })
  } catch (error) {
    setProgress(sessionId, {
      busy: false,
      phase: '',
      error: controller.signal.aborted ? '' : clip(error instanceof Error ? error.message : String(error), 300),
      notice: controller.signal.aborted ? '已停止应用。' : '',
    })
  } finally {
    if (controllers.get(sessionId) === controller) controllers.delete(sessionId)
  }
}

async function learnFormat(sessionId, entries) {
  if (controllers.has(sessionId)) return
  const samples = userEditedEntries(entries)
  if (samples.length === 0) {
    setProgress(sessionId, { busy: false, error: '请先手动修改至少一个小标题，再点击“一键学习”。' })
    return
  }
  const controller = new AbortController()
  controllers.set(sessionId, controller)
  setProgress(sessionId, {
    busy: true,
    phase: 'learn',
    done: 0,
    total: 1,
    error: '',
    notice: '',
    startedAt: Date.now(),
  })
  const style = stylePayload()
  try {
    const value = await callEndpoint({
      action: 'learn',
      sessionId,
      sessionTitle: sessionTitleOf(sessionId),
      turns: samples.slice(0, 40).map(modelTurn),
      ...style ? { style } : {},
    }, controller.signal)
    if (!value?.style?.instructions) throw new Error('模型没有总结出可用的格式。')
    setStyleState(value.style, 'learn')
    setProgress(sessionId, {
      busy: false,
      phase: '',
      done: 1,
      total: 1,
      notice: `已从 ${samples.length} 个手改标题中学习格式。现有标题没有变化，需要时可点“全部应用”。`,
    })
  } catch (error) {
    setProgress(sessionId, {
      busy: false,
      phase: '',
      error: controller.signal.aborted ? '' : clip(error instanceof Error ? error.message : String(error), 300),
      notice: controller.signal.aborted ? '已停止学习。' : '',
    })
  } finally {
    if (controllers.get(sessionId) === controller) controllers.delete(sessionId)
  }
}

async function sendFormatChat(sessionId, entries, message, signal) {
  const text = clip(message, 2000)
  if (text === '') return
  appendChat(sessionId, { role: 'user', content: text })
  const state = getSessionState(sessionId)
  const messages = state.chat.map((item) => ({ role: item.role, content: item.content }))
  const style = stylePayload()
  const titled = entries.filter((entry) => hasTitle(entry.annotation)).slice(0, 20)
  const value = await callEndpoint({
    action: 'chat',
    sessionId,
    sessionTitle: sessionTitleOf(sessionId),
    messages,
    turns: titled.map(modelTurn),
    ...style ? { style } : {},
  }, signal)
  if (value?.style?.instructions) setStyleState(value.style, 'chat')
  appendChat(sessionId, {
    role: 'assistant',
    content: value?.reply || '已记录。',
    styleUpdated: Boolean(value?.style?.instructions),
  })
  return value
}

/* ------------------------------------------------------------------ */
/* DOM navigation                                                     */
/* ------------------------------------------------------------------ */

function waitFrame() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve())
    else setTimeout(resolve, 16)
  })
}

function turnElement(turn) {
  return document.querySelector(`[data-chat-turn="${String(turn).replace(/"/g, '\\"')}"]`)
}

async function revealTurn(sessionId, entry) {
  closeDirectory()
  await waitFrame()
  await waitFrame()

  let element = turnElement(entry.turn)
  if (!element && entry.seq !== null && entry.seq !== undefined) {
    try {
      const binding = appCtx?.sessions?.binding?.(sessionId)
      await binding?.session?.loadThrough?.(entry.seq)
    } catch {
      // A failed paging attempt falls through to the visible-locate failure.
    }
    for (let attempt = 0; attempt < 50 && !element; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      element = turnElement(entry.turn)
    }
  }

  if (!element) {
    setProgress(sessionId, {
      busy: false,
      error: '这一段还没有出现在已加载的对话里，暂时无法定位。',
    })
    openDirectory(sessionId)
    return false
  }

  element.scrollIntoView({ behavior: 'smooth', block: 'center' })
  element.classList.remove('cbk-jump-target')
  void element.offsetWidth
  element.classList.add('cbk-jump-target')
  setTimeout(() => element.classList.remove('cbk-jump-target'), 2000)
  return true
}

/* ------------------------------------------------------------------ */
/* Icons                                                              */
/* ------------------------------------------------------------------ */

function iconPath(path, extra) {
  return h('path', { d: path, ...extra })
}

function BookmarkIcon({ filled = false, size = 14 }) {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: filled ? 'currentColor' : 'none',
    stroke: 'currentColor',
    strokeWidth: filled ? 0 : 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
  }, iconPath('M6.5 4.2A1.7 1.7 0 0 1 8.2 2.5h7.6a1.7 1.7 0 0 1 1.7 1.7v17l-5.5-3.7-5.5 3.7v-17Z'))
}

function SearchIcon({ size = 14 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, focusable: false,
  }, h('circle', { cx: 11, cy: 11, r: 6.6 }), iconPath('m16 16 4.2 4.2'))
}

function CloseIcon({ size = 15 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round',
    'aria-hidden': true, focusable: false,
  }, iconPath('M6 6l12 12'), iconPath('M18 6 6 18'))
}

function PencilIcon({ size = 14 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, focusable: false,
  }, iconPath('M4 20h4.2L19 9.2a2.1 2.1 0 0 0-3-3L5.2 16.8 4 20Z'), iconPath('m13.8 8.4 3 3'))
}

function SparkleIcon({ size = 14 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, focusable: false,
  }, iconPath('M12 3.5 13.7 9l5.5 1.7-5.5 1.7L12 18l-1.7-5.6L4.8 10.7 10.3 9 12 3.5Z'), iconPath('M19 17.5l.7 2.2 2.2.7-2.2.7-.7 2.2-.7-2.2-2.2-.7 2.2-.7.7-2.2Z'))
}

function ListIcon({ size = 15 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, focusable: false,
  }, iconPath('M9 6h11'), iconPath('M9 12h11'), iconPath('M9 18h11'), iconPath('M4 6h.01'), iconPath('M4 12h.01'), iconPath('M4 18h.01'))
}

function LockIcon({ size = 11 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
    stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, focusable: false,
  }, h('rect', { x: 5, y: 10, width: 14, height: 10, rx: 2 }), iconPath('M8 10V7a4 4 0 0 1 8 0v3'))
}

function ArrowIcon({ size = 14 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, focusable: false,
  }, iconPath('M5 12h13'), iconPath('m13 6 6 6-6 6'))
}

function RefreshIcon({ size = 14 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, focusable: false,
  }, iconPath('M20 11a8 8 0 1 0-2.3 5.7'), iconPath('M20 4v7h-7'))
}

function SendIcon({ size = 14 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, focusable: false,
  }, iconPath('m4 4 17 8-17 8 3-8-3-8Z'), iconPath('M7 12h14'))
}

function CheckIcon({ size = 14 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
    stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, focusable: false,
  }, iconPath('m5 12.5 4.5 4.5L19 6.5'))
}

function StopIcon({ size = 13 }) {
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'currentColor',
    'aria-hidden': true, focusable: false,
  }, h('rect', { x: 6, y: 6, width: 12, height: 12, rx: 2 }))
}

function Portal({ children }) {
  if (ReactDOM?.createPortal && typeof document !== 'undefined') {
    return ReactDOM.createPortal(children, document.body)
  }
  return children
}

/* ------------------------------------------------------------------ */
/* Shared hook wrappers                                               */
/* ------------------------------------------------------------------ */

function useSessionSnapshot(sessionId) {
  const subscribe = useCallback((listener) => subscribeSession(sessionId, listener), [sessionId])
  const snapshot = useCallback(() => getSessionState(sessionId), [sessionId])
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

function useStyleSnapshot() {
  return useSyncExternalStore(subscribeStyle, getStyleState, getStyleState)
}

function useProgressSnapshot(sessionId) {
  const subscribe = useCallback((listener) => subscribeProgress(sessionId, listener), [sessionId])
  const snapshot = useCallback(() => getProgress(sessionId), [sessionId])
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

function useUiSnapshot() {
  return useSyncExternalStore(subscribeUi, getUiState, getUiState)
}

function useNoopProjection() {
  return undefined
}

function useNoopSession(selector) {
  return typeof selector === 'function' ? selector({ running: false }) : { running: false }
}

function useAutoDismissNotice(setNotice, notice) {
  useEffect(() => {
    if (!notice) return undefined
    const timer = setTimeout(() => setNotice(''), 5000)
    return () => clearTimeout(timer)
  }, [notice, setNotice])
}

/* ------------------------------------------------------------------ */
/* Turn annotation row                                                */
/* ------------------------------------------------------------------ */

function TurnBookmark({ sessionId, turn, seq }) {
  const state = useSessionSnapshot(sessionId)
  const progress = useProgressSnapshot(sessionId)
  const annotation = state.active ? annotationOf(state, turn) : null

  useEffect(() => {
    if (!state.active) return
    rememberSeenTurn(sessionId, turn, seq)
  }, [sessionId, turn, seq, state.active])

  if (!state.active) return null

  const title = annotation?.title || ''
  const note = annotation?.note || ''
  const busy = progress.busy && (progress.phase === 'auto' || progress.phase === 'fill')

  const open = () => openDirectory(sessionId, { editTurn: turn })
  const onKeyDown = (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      open()
    }
  }

  return h('div', {
    className: cx('cbk-turn', title || note ? 'cbk-turn-has-content' : 'cbk-turn-empty-row'),
    'data-cbk-turn': turn,
  },
    h('button', {
      type: 'button',
      className: 'cbk-turn-main',
      onClick: open,
      onKeyDown,
      title: title ? `${title}${note ? ` · ${note}` : ''}（点击打开目录）` : '为这一段添加书签',
    },
      h('span', { className: 'cbk-turn-pin', 'aria-hidden': true }, h(BookmarkIcon, { filled: Boolean(title || note), size: 12 })),
      h('span', { className: 'cbk-turn-turn' }, `#${turn}`),
      title
        ? h('span', { className: 'cbk-turn-title' }, title)
        : note
          ? h('span', { className: 'cbk-turn-title cbk-turn-title-soft' }, note.replace(/\s+/g, ' '))
          : h('span', { className: 'cbk-turn-placeholder' }, busy ? '正在拟小标题…' : '添加书签'),
      title && note ? h('span', { className: 'cbk-turn-note' }, `· ${note.replace(/\s+/g, ' ')}`) : null,
      annotation?.locked ? h('span', { className: 'cbk-turn-lock', title: '手改标题，不会被自动改写' }, h(LockIcon, { size: 10 })) : null,
      busy && !title ? h('span', { className: 'cbk-mini-spinner', 'aria-hidden': true }) : null,
    ),
    h('button', {
      type: 'button',
      className: 'cbk-turn-edit',
      onClick: open,
      title: title ? '编辑这一段的小标题和笔记' : '添加书签',
      'aria-label': title ? '编辑书签' : '添加书签',
    }, title || note ? h(PencilIcon, { size: 12 }) : h('span', { className: 'cbk-turn-plus' }, '+')),
  )
}

const seenTurns = new Map()
function rememberSeenTurn(sessionId, turn, seq) {
  let map = seenTurns.get(sessionId)
  if (!map) {
    map = new Map()
    seenTurns.set(sessionId, map)
  }
  map.set(turn, safeInt(seq))
}

/* ------------------------------------------------------------------ */
/* Header entry                                                       */
/* ------------------------------------------------------------------ */

function BookmarkHeader(props) {
  const sessionId = props.sessionId
  const state = useSessionSnapshot(sessionId)
  const progress = useProgressSnapshot(sessionId)
  const ui = useUiSnapshot()
  const [armed, setArmed] = useState(() => isArmed(sessionId))

  const useProjectionHook = typeof props.useProjection === 'function' ? props.useProjection : useNoopProjection
  const useSessionHook = typeof props.useSession === 'function' ? props.useSession : useNoopSession
  const outlineRaw = useProjectionHook('turnOutline')
  const running = useSessionHook((snapshot) => Boolean(snapshot?.running))

  const entries = useMemo(
    () => buildEntries(sessionId, outlineRaw),
    [sessionId, outlineRaw, state.annotations],
  )

  const markedCount = entries.filter((entry) => entry.annotation && (entry.annotation.title || entry.annotation.note)).length
  const isOpen = ui.open && ui.sessionId === sessionId

  useEffect(() => {
    if (!state.active || !armed) return undefined
    const cooldown = autoErrors.get(sessionId) || 0
    if (Date.now() - cooldown < AUTO_ERROR_COOLDOWN_MS) return undefined
    const timer = setTimeout(() => {
      const current = getSessionState(sessionId)
      if (!current.active || !isArmed(sessionId)) return
      if (controllers.has(sessionId)) return
      if (Date.now() - (autoErrors.get(sessionId) || 0) < AUTO_ERROR_COOLDOWN_MS) return
      void autoFillTitles(sessionId, buildEntries(sessionId, outlineRaw), { running })
    }, AUTOFILL_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [sessionId, state.active, armed, outlineRaw, running, progress.busy])

  useEffect(() => {
    setArmed(isArmed(sessionId))
    return () => {
      abortWork(sessionId)
    }
  }, [sessionId])

  const toggle = () => {
    if (!state.active) {
      setActive(sessionId, true)
      armSession(sessionId)
      setArmed(true)
      openDirectory(sessionId)
      return
    }
    armSession(sessionId)
    setArmed(true)
    if (isOpen) closeDirectory()
    else openDirectory(sessionId)
  }

  const runningLabel = progress.busy ? formatPhase(progress.phase) : state.active ? '对话书签' : '开启对话书签'

  return h(React.Fragment, null,
    h('button', {
      type: 'button',
      className: cx('cbk-header-trigger', state.active && 'cbk-header-trigger-active'),
      'data-active': state.active ? 'true' : 'false',
      'aria-pressed': state.active,
      'aria-expanded': isOpen,
      'aria-label': state.active ? '打开对话书签目录' : '开启对话书签',
      title: runningLabel,
      onClick: toggle,
    },
      h('span', { className: 'cbk-header-icon', 'aria-hidden': true },
        progress.busy ? h('span', { className: 'cbk-spinner' }) : h(BookmarkIcon, { filled: state.active, size: 14 }),
      ),
      h('span', { className: 'cbk-header-label' }, state.active ? '书签' : '开启书签'),
      state.active && markedCount > 0 ? h('span', { className: 'cbk-header-count' }, markedCount) : null,
    ),
    isOpen ? h(Portal, null, h(BookmarkDrawer, {
      sessionId,
      entries,
      running,
      onClose: closeDirectory,
    })) : null,
  )
}

/* ------------------------------------------------------------------ */
/* The rest of the UI                                                 */
/* ------------------------------------------------------------------ */

// UI components are appended below.

/* ------------------------------------------------------------------ */
/* Directory drawer                                                   */
/* ------------------------------------------------------------------ */

function BookmarkDrawer({ sessionId, entries, running, onClose }) {
  const state = useSessionSnapshot(sessionId)
  const style = useStyleSnapshot()
  const progress = useProgressSnapshot(sessionId)
  const ui = useUiSnapshot()
  const [query, setQuery] = useState('')
  const [editingTurn, setEditingTurn] = useState(() => safeInt(ui.editTurn))
  const [formatOpen, setFormatOpen] = useState(ui.focusFormat === true)
  const [confirm, setConfirm] = useState(null)
  const [localNotice, setLocalNotice] = useState('')
  const [closing, setClosing] = useState(false)
  const searchRef = useRef(null)
  const closeRef = useRef(null)
  const listRef = useRef(null)

  useAutoDismissNotice(setLocalNotice, localNotice)

  useEffect(() => {
    if (ui.editTurn !== null) {
      setEditingTurn(ui.editTurn)
      setFormatOpen(false)
    }
  }, [ui.editTurn])

  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
    }
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => {
      if (editingTurn !== null) return
      const target = searchRef.current || closeRef.current
      target?.focus?.({ preventScroll: true })
    }, 60)
    return () => clearTimeout(timer)
  }, [editingTurn])

  useEffect(() => {
    if (editingTurn === null) return undefined
    const timer = setTimeout(() => {
      const editor = document.querySelector(`[data-cbk-editor="${String(editingTurn)}"]`)
      editor?.scrollIntoView?.({ block: 'nearest' })
    }, 40)
    return () => clearTimeout(timer)
  }, [editingTurn])

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      if (confirm) {
        event.preventDefault()
        event.stopPropagation()
        setConfirm(null)
        return
      }
      if (editingTurn !== null) {
        event.preventDefault()
        event.stopPropagation()
        setEditingTurn(null)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [confirm, editingTurn, onClose])

  const counts = useMemo(() => {
    let marked = 0
    let ai = 0
    let user = 0
    for (const entry of entries) {
      const annotation = entry.annotation
      if (!annotation) continue
      if (annotation.title || annotation.note) marked += 1
      if (annotation.locked) user += 1
      else if (hasTitle(annotation)) ai += 1
    }
    return { total: entries.length, marked, ai, user }
  }, [entries])

  const missing = useMemo(() => allMissingEntries(entries), [entries])
  const samples = useMemo(() => userEditedEntries(entries), [entries])
  const aiTargets = useMemo(() => entries.filter((entry) => {
    const annotation = entry.annotation
    return Boolean(annotation && hasTitle(annotation) && !annotation.locked)
  }), [entries])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return entries
    return entries.filter((entry) => {
      const annotation = entry.annotation
      const haystack = [
        annotation?.title || '',
        annotation?.note || '',
        entry.prompt,
        entry.response,
        String(entry.turn),
      ].join('\n').toLowerCase()
      return haystack.includes(needle)
    })
  }, [entries, query])

  const notice = localNotice || progress.notice
  const visibleError = progress.error

  const fillMissing = () => {
    setEditingTurn(null)
    setLocalNotice('')
    void autoFillTitles(sessionId, entries, { manual: true, running })
  }

  const learn = () => {
    setLocalNotice('')
    void learnFormat(sessionId, entries)
  }

  const applyAll = () => {
    if (!style.instructions) {
      setLocalNotice('请先点击“一键学习”或通过下方对话设定格式。')
      setFormatOpen(true)
      return
    }
    if (aiTargets.length === 0) {
      setLocalNotice('没有可改写的 AI 标题；手改标题始终保留。')
      return
    }
    setConfirm({ kind: 'apply' })
  }

  const confirmAction = () => {
    if (!confirm) return
    const kind = confirm.kind
    setConfirm(null)
    if (kind === 'close') {
      setClosing(true)
      setActive(sessionId, false)
      onClose()
      return
    }
    if (kind === 'apply') {
      setFormatOpen(true)
      setLocalNotice('')
      void applyAllTitles(sessionId, entries)
    }
  }

  const saveEditing = (entry, title, note) => {
    saveUserAnnotation(sessionId, entry.turn, title, note)
    setEditingTurn(null)
    setLocalNotice('已保存你的手改标题。它已被锁定，不会被自动改写。')
  }

  const regenerate = (entry) => {
    if (progress.busy) return
    setLocalNotice('')
    setEditingTurn(null)
    void regenerateOne(sessionId, entry)
  }

  const jump = (entry) => {
    void revealTurn(sessionId, entry)
  }

  const subtitleParts = [sessionTitleOf(sessionId) || '当前对话']
  subtitleParts.push(`${counts.total} 段`)
  if (counts.marked > 0) subtitleParts.push(`${counts.marked} 个书签`)

  const confirmDialog = confirm ? h(ConfirmDialog, {
    title: confirm.kind === 'apply' ? '全部应用标题格式？' : '关闭本对话的书签？',
    body: confirm.kind === 'apply'
      ? `将按当前格式改写 ${aiTargets.length} 个 AI 标题。${counts.user} 个手改标题和所有笔记保持不变。`
      : '自动生成会停止；已经保存的标题和笔记会保留。下次点击顶部“书签”即可继续。',
    confirmLabel: confirm.kind === 'apply' ? '全部应用' : '关闭书签',
    danger: confirm.kind === 'close',
    onCancel: () => setConfirm(null),
    onConfirm: confirmAction,
  }) : null

  return h('div', {
    className: 'cbk-overlay',
    onMouseDown: (event) => {
      if (event.target === event.currentTarget) onClose()
    },
  },
    h('aside', {
      className: 'cbk-drawer',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '对话目录',
      ref: closeRef,
      onMouseDown: (event) => event.stopPropagation(),
    },
      h('div', { className: 'cbk-drawer-head' },
        h('div', { className: 'cbk-drawer-title-wrap' },
          h('span', { className: 'cbk-drawer-mark', 'aria-hidden': true }, h(ListIcon, { size: 16 })),
          h('div', { className: 'cbk-drawer-heading' },
            h('div', { className: 'cbk-drawer-title' }, '对话目录'),
            h('div', { className: 'cbk-drawer-subtitle', title: subtitleParts.join(' · ') }, subtitleParts.join(' · ')),
          ),
        ),
        h('button', {
          type: 'button',
          className: 'cbk-icon-btn',
          onClick: onClose,
          title: '关闭目录（Esc）',
          'aria-label': '关闭目录',
        }, h(CloseIcon, { size: 16 })),
      ),

      h('div', { className: 'cbk-toolbar' },
        h('label', { className: 'cbk-search' },
          h('span', { className: 'cbk-search-icon', 'aria-hidden': true }, h(SearchIcon, { size: 14 })),
          h('input', {
            ref: searchRef,
            type: 'search',
            value: query,
            onChange: (event) => setQuery(event.target.value),
            placeholder: '搜索标题、笔记或对话内容',
            'aria-label': '搜索对话目录',
          }),
        ),
        h('button', {
          type: 'button',
          className: 'cbk-btn cbk-btn-compact',
          onClick: fillMissing,
          disabled: progress.busy || missing.length === 0,
          title: '为缺少标题的段落调用模型；已有标题不会改变',
        },
          h(SparkleIcon, { size: 13 }),
          missing.length > 0 ? `补全 ${missing.length}` : '已补全',
        ),
      ),

      progress.busy ? h('div', { className: 'cbk-banner cbk-banner-progress', role: 'status' },
        h('span', { className: 'cbk-spinner cbk-spinner-dark', 'aria-hidden': true }),
        h('span', { className: 'cbk-banner-text' }, `${formatPhase(progress.phase)}${progress.total > 0 ? ` ${progress.done}/${progress.total}` : ''}`),
        h('button', {
          type: 'button',
          className: 'cbk-banner-action',
          onClick: () => abortWork(sessionId),
          title: '停止当前生成',
        }, h(StopIcon, { size: 12 }), '停止'),
      ) : null,

      visibleError ? h('div', { className: 'cbk-banner cbk-banner-error', role: 'alert' },
        h('span', { className: 'cbk-banner-text' }, visibleError),
        h('button', {
          type: 'button',
          className: 'cbk-banner-close',
          onClick: () => setProgress(sessionId, { error: '' }),
          'aria-label': '关闭错误提示',
        }, h(CloseIcon, { size: 12 })),
      ) : null,

      notice ? h('div', { className: 'cbk-banner cbk-banner-ok', role: 'status' },
        h('span', { className: 'cbk-banner-check', 'aria-hidden': true }, h(CheckIcon, { size: 12 })),
        h('span', { className: 'cbk-banner-text' }, notice),
        h('button', {
          type: 'button',
          className: 'cbk-banner-close',
          onClick: () => {
            setLocalNotice('')
            setProgress(sessionId, { notice: '' })
          },
          'aria-label': '关闭提示',
        }, h(CloseIcon, { size: 12 })),
      ) : null,

      h('div', { className: 'cbk-list-wrap', ref: listRef },
        filtered.length === 0
          ? h('div', { className: 'cbk-empty' },
            h('span', { className: 'cbk-empty-icon', 'aria-hidden': true }, h(BookmarkIcon, { size: 22 })),
            h('div', { className: 'cbk-empty-title' }, query.trim() !== '' ? '没有匹配的段落' : '还没有可标注的段落'),
            h('div', { className: 'cbk-empty-text' }, query.trim() !== ''
              ? '换个关键词试试，或者清空搜索框。'
              : '发出一条消息后，每一轮对话都会自动出现在这里；开启书签后也可以在这里添加笔记。'),
          )
          : h('div', { className: 'cbk-list', role: 'list' },
            filtered.map((entry) => editingTurn === entry.turn
              ? h(BookmarkEditor, {
                key: `edit-${entry.turn}`,
                entry,
                onSave: (title, note) => saveEditing(entry, title, note),
                onCancel: () => setEditingTurn(null),
              })
              : h(TurnEntry, {
                key: entry.turn,
                entry,
                busy: progress.busy,
                onJump: () => jump(entry),
                onEdit: () => {
                  setEditingTurn(entry.turn)
                  setFormatOpen(false)
                },
                onRegenerate: () => regenerate(entry),
              }),
            ),
          ),
      ),

      formatOpen ? h(FormatStudio, {
        sessionId,
        entries,
        style,
        progress,
        samples,
        aiTargets,
        onLearn: learn,
        onApply: applyAll,
        onNotice: (message) => setLocalNotice(message),
      }) : null,

      h('div', { className: 'cbk-drawer-foot' },
        h('div', { className: 'cbk-foot-meta' },
          counts.total > 0 ? `${counts.ai} 个 AI · ${counts.user} 个手改` : '等待对话内容',
        ),
        h('div', { className: 'cbk-foot-actions' },
          h('button', {
            type: 'button',
            className: 'cbk-text-btn cbk-text-btn-danger',
            onClick: () => setConfirm({ kind: 'close' }),
            disabled: closing,
          }, '关闭书签'),
          h('button', {
            type: 'button',
            className: cx('cbk-btn cbk-btn-compact', formatOpen && 'cbk-btn-active'),
            onClick: () => setFormatOpen((value) => !value),
            'aria-expanded': formatOpen,
          },
            h(SparkleIcon, { size: 13 }),
            '标题格式',
            style.instructions ? h('span', { className: 'cbk-foot-dot', 'aria-label': '已设定格式' }) : null,
          ),
        ),
      ),
    ),
    confirmDialog,
  )
}

/* ------------------------------------------------------------------ */
/* One turn row in the directory                                      */
/* ------------------------------------------------------------------ */

function TurnEntry({ entry, busy, onJump, onEdit, onRegenerate }) {
  const annotation = entry.annotation
  const title = annotation?.title || ''
  const note = annotation?.note || ''
  const hasAny = title !== '' || note !== ''
  const displayTitle = title || note

  return h('div', {
    className: cx('cbk-entry', annotation?.locked && 'cbk-entry-locked'),
    role: 'listitem',
    'data-cbk-entry': entry.turn,
  },
    h('div', { className: 'cbk-entry-top' },
      h('span', { className: 'cbk-entry-num', 'aria-hidden': true }, String(entry.turn).padStart(2, '0')),
      h('button', {
        type: 'button',
        className: 'cbk-entry-title-btn',
        onClick: onJump,
        title: '定位到这一段对话',
      },
        h('span', { className: cx('cbk-entry-title', !displayTitle && 'cbk-entry-title-empty') }, displayTitle || '待生成小标题'),
        hasAny ? null : h('span', { className: 'cbk-entry-wait' }, busy ? '生成中' : '等待生成'),
      ),
      annotation?.locked
        ? h('span', { className: 'cbk-badge cbk-badge-user', title: '你手动改过，自动生成不会覆盖' }, h(LockIcon, { size: 9 }), '手改')
        : title
          ? h('span', { className: 'cbk-badge cbk-badge-ai' }, 'AI')
          : null,
      h('span', { className: 'cbk-entry-actions' },
        h('button', {
          type: 'button',
          className: 'cbk-icon-btn cbk-icon-btn-sm',
          onClick: onEdit,
          title: '编辑小标题和笔记',
          'aria-label': '编辑这一段',
        }, h(PencilIcon, { size: 13 })),
        !annotation?.locked && title
          ? h('button', {
            type: 'button',
            className: 'cbk-icon-btn cbk-icon-btn-sm',
            onClick: onRegenerate,
            disabled: busy,
            title: '让模型重新生成这一条',
            'aria-label': '重新生成这一条',
          }, h(RefreshIcon, { size: 13 }))
          : null,
        h('button', {
          type: 'button',
          className: 'cbk-icon-btn cbk-icon-btn-sm',
          onClick: onJump,
          title: '定位到这一段对话',
          'aria-label': '定位到这一段对话',
        }, h(ArrowIcon, { size: 13 })),
      ),
    ),
    entry.prompt || entry.response
      ? h('div', { className: 'cbk-entry-preview' },
        entry.prompt ? h('div', { className: 'cbk-entry-line' },
          h('span', { className: 'cbk-entry-k' }, '问'),
          h('span', { className: 'cbk-entry-v' }, entry.prompt),
        ) : null,
        entry.response ? h('div', { className: 'cbk-entry-line' },
          h('span', { className: 'cbk-entry-k' }, '答'),
          h('span', { className: 'cbk-entry-v' }, entry.response),
        ) : null,
      )
      : null,
    note ? h('div', { className: 'cbk-entry-note' },
      h('span', { className: 'cbk-entry-note-k' }, '书签'),
      h('span', { className: 'cbk-entry-note-v' }, note),
    ) : null,
  )
}

/* ------------------------------------------------------------------ */
/* Inline annotation editor                                           */
/* ------------------------------------------------------------------ */

function BookmarkEditor({ entry, onSave, onCancel }) {
  const annotation = entry.annotation
  const [title, setTitle] = useState(annotation?.title || '')
  const [note, setNote] = useState(annotation?.note || '')
  const [error, setError] = useState('')
  const titleRef = useRef(null)

  useEffect(() => {
    const timer = setTimeout(() => {
      titleRef.current?.focus?.()
      titleRef.current?.select?.()
    }, 30)
    return () => clearTimeout(timer)
  }, [])

  const save = () => {
    if (title.trim() === '' && note.trim() === '') {
      setError('小标题和笔记至少填写一项。')
      return
    }
    setError('')
    onSave(title, note)
  }

  const submit = (event) => {
    event.preventDefault()
    save()
  }

  const onTitleKeyDown = (event) => {
    if (event.key === 'Enter' && !event.nativeEvent?.isComposing) {
      event.preventDefault()
      save()
    }
  }

  return h('form', {
    className: 'cbk-editor',
    onSubmit: submit,
    role: 'listitem',
    'data-cbk-editor': entry.turn,
  },
    h('div', { className: 'cbk-editor-head' },
      h('span', { className: 'cbk-entry-num' }, String(entry.turn).padStart(2, '0')),
      h('span', { className: 'cbk-editor-label' }, '编辑书签'),
      h('button', {
        type: 'button',
        className: 'cbk-icon-btn cbk-icon-btn-sm',
        onClick: onCancel,
        title: '取消编辑',
        'aria-label': '取消编辑',
      }, h(CloseIcon, { size: 13 })),
    ),
    h('input', {
      ref: titleRef,
      className: 'cbk-input cbk-input-title',
      value: title,
      maxLength: 80,
      onChange: (event) => setTitle(event.target.value),
      onKeyDown: onTitleKeyDown,
      placeholder: '小标题，例如：确认插件运行方式',
      'aria-label': '小标题',
    }),
    h('textarea', {
      className: 'cbk-input cbk-textarea',
      value: note,
      maxLength: 400,
      rows: 2,
      onChange: (event) => setNote(event.target.value),
      onKeyDown: (event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent?.isComposing) {
          event.preventDefault()
          save()
        }
      },
      placeholder: '可选：一句书签笔记，方便以后检索',
      'aria-label': '书签笔记',
    }),
    error ? h('div', { className: 'cbk-editor-error' }, error) : null,
    h('div', { className: 'cbk-editor-hint' }, '保存后，此标题会被锁定；自动生成不会覆盖它。'),
    h('div', { className: 'cbk-editor-actions' },
      h('button', { type: 'button', className: 'cbk-text-btn', onClick: onCancel }, '取消'),
      h('button', { type: 'submit', className: 'cbk-btn cbk-btn-primary cbk-btn-compact' }, h(CheckIcon, { size: 13 }), '保存'),
    ),
  )
}

/* ------------------------------------------------------------------ */
/* Format learning and format conversation                            */
/* ------------------------------------------------------------------ */

function FormatStudio({ sessionId, entries, style, progress, samples, aiTargets, onLearn, onApply, onNotice }) {
  const state = useSessionSnapshot(sessionId)
  const [draft, setDraft] = useState('')
  const [chatBusy, setChatBusy] = useState(false)
  const [chatError, setChatError] = useState('')
  const [detailsOpen, setDetailsOpen] = useState(false)
  const controllerRef = useRef(null)
  const aliveRef = useRef(true)
  const chatEndRef = useRef(null)
  const inputRef = useRef(null)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      try {
        controllerRef.current?.abort()
      } catch {
        // Ignore.
      }
    }
  }, [])

  useEffect(() => {
    chatEndRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [state.chat.length, chatBusy])

  const send = async () => {
    const message = draft.trim()
    if (message === '' || chatBusy) return
    setDraft('')
    setChatError('')
    setChatBusy(true)
    const controller = new AbortController()
    controllerRef.current = controller
    try {
      const result = await sendFormatChat(sessionId, entries, message, controller.signal)
      if (result?.style?.instructions) {
        onNotice('格式已记录。现有标题没有变化；点“全部应用”才会改写 AI 标题。')
      } else {
        onNotice('已回复。本轮没有形成新的格式规则。')
      }
    } catch (error) {
      if (controller.signal.aborted) {
        appendChat(sessionId, { role: 'assistant', content: '已停止这次格式对话。' })
      } else if (aliveRef.current) {
        setChatError(clip(error instanceof Error ? error.message : String(error), 300))
      }
    } finally {
      if (aliveRef.current) {
        setChatBusy(false)
        setTimeout(() => inputRef.current?.focus?.({ preventScroll: true }), 30)
      }
      controllerRef.current = null
    }
  }

  const onInputKeyDown = (event) => {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.nativeEvent?.isComposing) return
    event.preventDefault()
    void send()
  }

  const styleSource = style.source === 'chat' ? '来自格式对话' : style.source === 'learn' ? '来自一键学习' : '本机通用格式'
  const canLearn = samples.length > 0 && !progress.busy
  const canApply = Boolean(style.instructions) && aiTargets.length > 0 && !progress.busy

  return h('section', { className: 'cbk-format', 'aria-label': '标题格式学习' },
    h('div', { className: 'cbk-format-head' },
      h('div', { className: 'cbk-format-heading' },
        h('span', { className: 'cbk-format-kicker' }, '标题格式'),
        h('span', { className: 'cbk-format-source' }, styleSource),
      ),
      h('button', {
        type: 'button',
        className: 'cbk-text-btn',
        onClick: () => setDetailsOpen((value) => !value),
        'aria-expanded': detailsOpen,
      }, detailsOpen ? '收起规则' : '查看规则'),
    ),

    h('div', { className: 'cbk-style-card' },
      h('div', { className: 'cbk-style-title' }, style.summary || '尚未设定格式'),
      style.instructions
        ? (detailsOpen
          ? h('div', { className: 'cbk-style-details' }, style.instructions)
          : h('div', { className: 'cbk-style-hint' }, '模型会按这套规则生成新标题；已有标题不会自动改变。'))
        : h('div', { className: 'cbk-style-hint' }, '先手动改一个小标题，再点“一键学习”；也可以在下方直接告诉模型你想要的格式。'),
      style.examples?.length > 0
        ? h('div', { className: 'cbk-style-examples' },
          style.examples.slice(0, 4).map((example, index) => h('span', { className: 'cbk-example-chip', key: `${example}-${index}` }, example)),
        )
        : null,
    ),

    h('div', { className: 'cbk-format-actions' },
      h('button', {
        type: 'button',
        className: 'cbk-btn cbk-btn-primary cbk-btn-compact',
        onClick: onLearn,
        disabled: !canLearn,
        title: samples.length === 0 ? '先手动修改至少一个标题' : '从你的手改标题中总结格式；不改写现有标题',
      }, h(SparkleIcon, { size: 13 }), '一键学习'),
      h('button', {
        type: 'button',
        className: 'cbk-btn cbk-btn-compact',
        onClick: onApply,
        disabled: !canApply,
        title: !style.instructions ? '先学习或设定格式' : aiTargets.length === 0 ? '没有可改写的 AI 标题' : '按当前格式改写 AI 标题；手改标题保留',
      }, '全部应用'),
    ),

    h('div', { className: 'cbk-format-note' },
      samples.length > 0
        ? `已手动修改 ${samples.length} 个小标题，可从中学习格式。`
        : '还没有手改样本。直接修改任意小标题后，“一键学习”就可以分析你的偏好。',
    ),

    h('div', { className: 'cbk-divider' }),

    h('div', { className: 'cbk-chat-head' },
      h('span', { className: 'cbk-chat-title' }, '和模型聊聊标题格式'),
      h('span', { className: 'cbk-chat-sub' }, '只讨论格式，不会直接改标题'),
    ),

    h('div', { className: 'cbk-chat-log', 'aria-live': 'polite' },
      state.chat.length === 0
        ? h('div', { className: 'cbk-chat-empty' },
          h('div', null, '例如：'),
          h('div', { className: 'cbk-chat-example' }, '“用 6 到 10 个字，动宾短语，不要编号。”'),
          h('div', { className: 'cbk-chat-example' }, '“保留英文技术名词，标题以动词开头。”'),
        )
        : state.chat.map((message, index) => h('div', {
          key: `${message.at}-${index}`,
          className: cx('cbk-chat-message', message.role === 'user' ? 'cbk-chat-user' : 'cbk-chat-assistant'),
        },
          h('div', { className: 'cbk-chat-bubble' }, message.content),
          message.role === 'assistant' && message.styleUpdated
            ? h('div', { className: 'cbk-chat-updated' }, h(CheckIcon, { size: 10 }), '格式已记录，尚未自动应用')
            : null,
        )),
      chatBusy ? h('div', { className: 'cbk-chat-message cbk-chat-assistant' },
        h('div', { className: 'cbk-chat-bubble cbk-chat-thinking' },
          h('span', { className: 'cbk-spinner cbk-spinner-dark', 'aria-hidden': true }),
          '正在整理格式…',
        ),
      ) : null,
      chatError ? h('div', { className: 'cbk-chat-error' }, chatError) : null,
      h('div', { ref: chatEndRef }),
    ),

    h('div', { className: 'cbk-chat-composer' },
      h('textarea', {
        ref: inputRef,
        className: 'cbk-input cbk-chat-input',
        value: draft,
        rows: 2,
        maxLength: 2000,
        onChange: (event) => setDraft(event.target.value),
        onKeyDown: onInputKeyDown,
        placeholder: '描述你想要的标题格式…（Enter 发送，Shift+Enter 换行）',
        'aria-label': '给模型发送标题格式要求',
      }),
      h('button', {
        type: 'button',
        className: 'cbk-send-btn',
        onClick: () => void send(),
        disabled: draft.trim() === '' || chatBusy,
        title: '发送格式要求',
        'aria-label': '发送格式要求',
      }, h(SendIcon, { size: 14 })),
    ),
    h('div', { className: 'cbk-format-footnote' },
      '“一键学习”和格式对话都只更新格式规则；在你明确点击“全部应用”之前，已经生成的标题不会被改写。',
    ),
  )
}

/* ------------------------------------------------------------------ */
/* Confirmation dialog                                                */
/* ------------------------------------------------------------------ */

function ConfirmDialog({ title, body, confirmLabel, danger, onCancel, onConfirm }) {
  const cancelRef = useRef(null)
  useEffect(() => {
    const timer = setTimeout(() => cancelRef.current?.focus?.({ preventScroll: true }), 30)
    return () => clearTimeout(timer)
  }, [])

  return h('div', {
    className: 'cbk-confirm-layer',
    onMouseDown: (event) => {
      if (event.target === event.currentTarget) onCancel()
    },
  },
    h('div', {
      className: 'cbk-confirm',
      role: 'alertdialog',
      'aria-modal': 'true',
      'aria-label': title,
      onMouseDown: (event) => event.stopPropagation(),
    },
      h('div', { className: 'cbk-confirm-title' }, title),
      h('div', { className: 'cbk-confirm-body' }, body),
      h('div', { className: 'cbk-confirm-actions' },
        h('button', {
          type: 'button',
          className: 'cbk-text-btn',
          onClick: onCancel,
          ref: cancelRef,
        }, '取消'),
        h('button', {
          type: 'button',
          className: cx('cbk-btn cbk-btn-compact', danger ? 'cbk-btn-danger' : 'cbk-btn-primary'),
          onClick: onConfirm,
        }, confirmLabel),
      ),
    ),
  )
}

/* ------------------------------------------------------------------ */
/* Plugin entry                                                       */
/* ------------------------------------------------------------------ */

function apply(ctx) {
  appCtx = ctx
  ensureStyles()

  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'dsh-chat-bookmarks-header',
    order: 5,
    inject: (sessionId) => ({ sessionId }),
  }, BookmarkHeader))

  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail',
    id: 'dsh-chat-bookmarks-turn-tail',
    order: 20,
    inject: (sessionId) => ({ sessionId }),
  }, TurnBookmark))
}

/* ------------------------------------------------------------------ */
/* Styles                                                             */
/* ------------------------------------------------------------------ */

const CSS = String.raw`
.cbk-header-trigger {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #5f6673);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color .14s ease, border-color .14s ease, color .14s ease;
}
.cbk-header-trigger:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .1));
  color: var(--dsw-alias-label-primary, #15171c);
}
.cbk-header-trigger:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary, #4d6bfe));
  outline-offset: 2px;
}
.cbk-header-trigger-active {
  color: var(--dsw-alias-brand-primary, #4d6bfe);
  background: rgba(77, 107, 254, .08);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 9%, transparent);
  border-color: rgba(77, 107, 254, .18);
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 18%, transparent);
}
.cbk-header-trigger-active:hover {
  background: rgba(77, 107, 254, .13);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 14%, transparent);
  color: var(--dsw-alias-brand-primary, #4d6bfe);
}
.cbk-header-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.cbk-header-label {
  display: inline-block;
  font-weight: 550;
  letter-spacing: .01em;
}
.cbk-header-count {
  display: inline-grid;
  place-items: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  box-sizing: border-box;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary, #4d6bfe);
  color: var(--dsw-alias-label-primary-foreground, #fff);
  font-size: 9.5px;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  opacity: .9;
}

.cbk-turn {
  display: flex;
  align-items: center;
  gap: 1px;
  width: fit-content;
  max-width: 100%;
  min-height: 24px;
  border-radius: 8px;
  color: var(--dsw-alias-label-tertiary, #8b93a1);
  font-size: 12px;
  line-height: 18px;
  transition: background-color .14s ease, opacity .14s ease;
}
.cbk-turn:hover,
.cbk-turn:focus-within {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .08));
}
.cbk-turn-empty-row {
  opacity: .56;
}
.cbk-turn-empty-row:hover,
.cbk-turn-empty-row:focus-within {
  opacity: 1;
}
.cbk-turn-main {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  height: 22px;
  padding: 0 3px 0 2px;
  overflow: hidden;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.cbk-turn-main:focus-visible,
.cbk-turn-edit:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary, #4d6bfe));
  outline-offset: 1px;
}
.cbk-turn-pin {
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-brand-primary, #4d6bfe);
  opacity: .9;
  flex: none;
}
.cbk-turn-empty-row .cbk-turn-pin {
  color: currentColor;
  opacity: .8;
}
.cbk-turn-turn {
  flex: none;
  font-size: 9.5px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary, #8b93a1);
  font-variant-numeric: tabular-nums;
  letter-spacing: .02em;
}
.cbk-turn-title {
  min-width: 0;
  max-width: min(56vw, 430px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-secondary, #5f6673);
  font-weight: 550;
}
.cbk-turn-title-soft {
  font-weight: 450;
  color: var(--dsw-alias-label-tertiary, #8b93a1);
}
.cbk-turn-placeholder {
  white-space: nowrap;
}
.cbk-turn-note {
  min-width: 0;
  max-width: min(30vw, 260px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: .82;
}
.cbk-turn-lock {
  display: inline-flex;
  color: var(--dsw-alias-state-warn-primary, #b45309);
  opacity: .9;
  flex: none;
}
.cbk-turn-edit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  opacity: 0;
  flex: none;
  transition: opacity .12s ease, background-color .12s ease;
}
.cbk-turn:hover .cbk-turn-edit,
.cbk-turn:focus-within .cbk-turn-edit {
  opacity: 1;
}
.cbk-turn-edit:hover {
  background: var(--dsw-alias-interactive-bg-hover-solid, rgba(127, 127, 127, .13));
}
.cbk-turn-plus {
  font-size: 14px;
  line-height: 1;
}

.cbk-overlay {
  --cbk-bg: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #fff));
  --cbk-bg-soft: var(--dsw-alias-bg-base, #f6f7f9);
  --cbk-border: var(--dsw-alias-border-l2, rgba(127, 127, 127, .22));
  --cbk-border-soft: var(--dsw-alias-border-l1, rgba(127, 127, 127, .14));
  --cbk-text: var(--dsw-alias-label-primary, #15171c);
  --cbk-text-2: var(--dsw-alias-label-secondary, #5f6673);
  --cbk-text-3: var(--dsw-alias-label-tertiary, #8b93a1);
  --cbk-brand: var(--dsw-alias-brand-primary, #4d6bfe);
  --cbk-danger: var(--dsw-alias-state-error-primary, #dc2626);
  --cbk-warn: var(--dsw-alias-state-warn-primary, #b45309);
  --cbk-ok: var(--dsw-alias-state-success-primary, #15803d);
  --cbk-hover: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .08));
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  justify-content: flex-end;
  background: rgba(11, 14, 22, .4);
  backdrop-filter: blur(3px);
  animation: cbk-fade-in .16s ease-out;
}
.cbk-drawer {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(470px, 100vw);
  height: 100dvh;
  max-height: 100dvh;
  overflow: hidden;
  background: var(--cbk-bg);
  color: var(--cbk-text);
  border-left: 1px solid var(--cbk-border);
  box-shadow: -18px 0 60px rgba(12, 16, 28, .2);
  animation: cbk-slide-in .2s cubic-bezier(.22, .8, .3, 1);
  font-family: inherit;
}
.cbk-drawer *,
.cbk-overlay *,
.cbk-confirm-layer * {
  box-sizing: border-box;
}
.cbk-drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 16px 12px;
  flex: none;
}
.cbk-drawer-title-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.cbk-drawer-mark {
  display: inline-grid;
  place-items: center;
  width: 32px;
  height: 32px;
  flex: none;
  border-radius: 10px;
  color: var(--cbk-brand);
  background: rgba(77, 107, 254, .09);
  background: color-mix(in srgb, var(--cbk-brand) 10%, transparent);
  border: 1px solid rgba(77, 107, 254, .12);
  border-color: color-mix(in srgb, var(--cbk-brand) 16%, transparent);
}
.cbk-drawer-heading {
  min-width: 0;
}
.cbk-drawer-title {
  font-size: 15px;
  line-height: 21px;
  font-weight: 650;
  letter-spacing: .01em;
  color: var(--cbk-text);
}
.cbk-drawer-subtitle {
  max-width: 310px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--cbk-text-3);
  font-size: 11px;
  line-height: 16px;
  margin-top: 2px;
}
.cbk-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 16px 12px;
  flex: none;
}
.cbk-search {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  height: 32px;
  padding: 0 9px;
  border: 1px solid var(--cbk-border);
  border-radius: 9px;
  background: var(--cbk-bg-soft);
  color: var(--cbk-text-3);
  transition: border-color .14s ease, background-color .14s ease;
}
.cbk-search:focus-within {
  border-color: var(--cbk-brand);
  background: var(--cbk-bg);
}
.cbk-search-icon {
  display: inline-flex;
  flex: none;
}
.cbk-search input {
  width: 100%;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--cbk-text);
  font: inherit;
  font-size: 12px;
}
.cbk-search input::placeholder {
  color: var(--cbk-text-3);
}
.cbk-search input::-webkit-search-cancel-button {
  opacity: .55;
}
.cbk-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  box-sizing: border-box;
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--cbk-border);
  border-radius: 9px;
  background: var(--cbk-bg);
  color: var(--cbk-text);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color .14s ease, border-color .14s ease, color .14s ease, opacity .14s ease;
}
.cbk-btn:hover:not(:disabled) {
  background: var(--cbk-hover);
}
.cbk-btn:focus-visible,
.cbk-text-btn:focus-visible,
.cbk-icon-btn:focus-visible,
.cbk-send-btn:focus-visible,
.cbk-banner-action:focus-visible,
.cbk-banner-close:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--cbk-brand));
  outline-offset: 2px;
}
.cbk-btn:disabled {
  opacity: .42;
  cursor: not-allowed;
}
.cbk-btn-compact {
  height: 32px;
  padding: 0 10px;
  font-size: 11.5px;
}
.cbk-btn-primary {
  color: #fff;
  background: var(--cbk-brand);
  border-color: var(--cbk-brand);
}
.cbk-btn-primary:hover:not(:disabled) {
  filter: brightness(1.05);
  background: var(--cbk-brand);
}
.cbk-btn-danger {
  color: #fff;
  background: var(--cbk-danger);
  border-color: var(--cbk-danger);
}
.cbk-btn-danger:hover:not(:disabled) {
  filter: brightness(1.05);
  background: var(--cbk-danger);
}
.cbk-btn-active {
  color: var(--cbk-brand);
  border-color: color-mix(in srgb, var(--cbk-brand) 32%, var(--cbk-border));
  background: color-mix(in srgb, var(--cbk-brand) 8%, var(--cbk-bg));
}
.cbk-text-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 5px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--cbk-text-2);
  font: inherit;
  font-size: 11.5px;
  line-height: 18px;
  cursor: pointer;
}
.cbk-text-btn:hover {
  background: var(--cbk-hover);
  color: var(--cbk-text);
}
.cbk-text-btn-danger {
  color: var(--cbk-danger);
}
.cbk-text-btn-danger:hover {
  color: var(--cbk-danger);
}
.cbk-icon-btn {
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  flex: none;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--cbk-text-2);
  font: inherit;
  cursor: pointer;
}
.cbk-icon-btn:hover {
  background: var(--cbk-hover);
  color: var(--cbk-text);
}
.cbk-icon-btn-sm {
  width: 24px;
  height: 24px;
  border-radius: 6px;
}
.cbk-icon-btn:disabled {
  opacity: .42;
  cursor: not-allowed;
}

.cbk-banner {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0 16px 8px;
  padding: 7px 9px;
  flex: none;
  border-radius: 8px;
  font-size: 11.5px;
  line-height: 17px;
  border: 1px solid transparent;
}
.cbk-banner-text {
  flex: 1;
  min-width: 0;
}
.cbk-banner-progress {
  color: var(--cbk-brand);
  background: color-mix(in srgb, var(--cbk-brand) 8%, var(--cbk-bg));
  border-color: color-mix(in srgb, var(--cbk-brand) 16%, transparent);
}
.cbk-banner-error {
  color: var(--cbk-danger);
  background: color-mix(in srgb, var(--cbk-danger) 8%, var(--cbk-bg));
  border-color: color-mix(in srgb, var(--cbk-danger) 18%, transparent);
}
.cbk-banner-ok {
  color: var(--cbk-ok);
  background: color-mix(in srgb, var(--cbk-ok) 8%, var(--cbk-bg));
  border-color: color-mix(in srgb, var(--cbk-ok) 16%, transparent);
}
.cbk-banner-check {
  display: inline-flex;
  flex: none;
}
.cbk-banner-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 10.5px;
  cursor: pointer;
  flex: none;
}
.cbk-banner-action:hover {
  background: color-mix(in srgb, currentColor 10%, transparent);
}
.cbk-banner-close {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  opacity: .75;
  flex: none;
}
.cbk-banner-close:hover {
  opacity: 1;
  background: color-mix(in srgb, currentColor 10%, transparent);
}

.cbk-list-wrap {
  flex: 1;
  min-height: 96px;
  overflow-x: hidden;
  overflow-y: auto;
  padding: 0 10px 8px;
  scrollbar-width: thin;
  scrollbar-color: var(--cbk-border) transparent;
}
.cbk-list-wrap::-webkit-scrollbar {
  width: 8px;
}
.cbk-list-wrap::-webkit-scrollbar-thumb {
  background: var(--cbk-border);
  border-radius: 999px;
  border: 2px solid transparent;
  background-clip: padding-box;
}
.cbk-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.cbk-entry {
  position: relative;
  padding: 9px 8px 9px 9px;
  border: 1px solid transparent;
  border-radius: 10px;
  transition: background-color .12s ease, border-color .12s ease;
}
.cbk-entry:hover {
  background: var(--cbk-bg-soft);
  border-color: var(--cbk-border-soft);
}
.cbk-entry-locked:hover {
  border-color: color-mix(in srgb, var(--cbk-warn) 16%, transparent);
}
.cbk-entry-top {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 24px;
}
.cbk-entry-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex: none;
  border-radius: 6px;
  background: var(--cbk-bg-soft);
  color: var(--cbk-text-3);
  font-size: 9px;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  letter-spacing: .03em;
  border: 1px solid var(--cbk-border-soft);
}
.cbk-entry:hover .cbk-entry-num {
  background: var(--cbk-bg);
}
.cbk-entry-title-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  height: 24px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--cbk-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.cbk-entry-title-btn:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--cbk-brand));
  outline-offset: 2px;
  border-radius: 4px;
}
.cbk-entry-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  line-height: 20px;
  font-weight: 600;
  letter-spacing: .005em;
}
.cbk-entry-title-empty {
  color: var(--cbk-text-3);
  font-weight: 500;
}
.cbk-entry-wait {
  flex: none;
  font-size: 9.5px;
  color: var(--cbk-text-3);
  padding: 1px 5px;
  border-radius: 999px;
  border: 1px solid var(--cbk-border-soft);
}
.cbk-badge {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
  height: 17px;
  padding: 0 5px;
  border-radius: 999px;
  font-size: 9px;
  line-height: 1;
  letter-spacing: .02em;
}
.cbk-badge-ai {
  color: var(--cbk-brand);
  background: color-mix(in srgb, var(--cbk-brand) 8%, transparent);
}
.cbk-badge-user {
  color: var(--cbk-warn);
  background: color-mix(in srgb, var(--cbk-warn) 10%, transparent);
}
.cbk-entry-actions {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  flex: none;
  opacity: 0;
  transition: opacity .12s ease;
}
.cbk-entry:hover .cbk-entry-actions,
.cbk-entry:focus-within .cbk-entry-actions {
  opacity: 1;
}
.cbk-entry-preview {
  margin: 3px 0 0 29px;
  min-width: 0;
}
.cbk-entry-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  color: var(--cbk-text-3);
  font-size: 11px;
  line-height: 17px;
}
.cbk-entry-k {
  flex: none;
  font-size: 9px;
  opacity: .72;
}
.cbk-entry-v {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cbk-entry-note {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin: 5px 0 0 29px;
  padding: 4px 7px;
  border-radius: 5px;
  color: var(--cbk-text-2);
  background: color-mix(in srgb, var(--cbk-brand) 5%, transparent);
  border-left: 2px solid color-mix(in srgb, var(--cbk-brand) 38%, transparent);
  font-size: 10.5px;
  line-height: 16px;
}
.cbk-entry-note-k {
  flex: none;
  color: var(--cbk-brand);
  opacity: .78;
  font-size: 9px;
}
.cbk-entry-note-v {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cbk-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 220px;
  padding: 30px 26px;
  text-align: center;
  color: var(--cbk-text-3);
}
.cbk-empty-icon {
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  margin-bottom: 4px;
  border-radius: 12px;
  color: var(--cbk-text-3);
  background: var(--cbk-bg-soft);
  border: 1px solid var(--cbk-border-soft);
}
.cbk-empty-title {
  color: var(--cbk-text-2);
  font-size: 13px;
  line-height: 20px;
  font-weight: 600;
}
.cbk-empty-text {
  max-width: 290px;
  font-size: 11.5px;
  line-height: 18px;
}

.cbk-editor {
  margin: 4px 0;
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--cbk-brand) 30%, var(--cbk-border));
  border-radius: 11px;
  background: var(--cbk-bg-soft);
}
.cbk-editor-head {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 8px;
}
.cbk-editor-label {
  flex: 1;
  font-size: 11px;
  line-height: 18px;
  color: var(--cbk-text-3);
}
.cbk-input {
  width: 100%;
  min-width: 0;
  padding: 7px 9px;
  border: 1px solid var(--cbk-border);
  border-radius: 7px;
  outline: 0;
  background: var(--cbk-bg);
  color: var(--cbk-text);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  transition: border-color .14s ease, box-shadow .14s ease;
}
.cbk-input::placeholder {
  color: var(--cbk-text-3);
}
.cbk-input:focus {
  border-color: var(--cbk-brand);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--cbk-brand) 12%, transparent);
}
.cbk-input-title {
  height: 34px;
  font-weight: 550;
}
.cbk-textarea {
  height: auto;
  min-height: 54px;
  margin-top: 6px;
  resize: vertical;
  line-height: 18px;
}
.cbk-editor-error {
  margin-top: 5px;
  color: var(--cbk-danger);
  font-size: 10.5px;
  line-height: 16px;
}
.cbk-editor-hint {
  margin-top: 6px;
  color: var(--cbk-text-3);
  font-size: 10px;
  line-height: 15px;
}
.cbk-editor-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  margin-top: 8px;
}

.cbk-format {
  flex: 0 1 auto;
  max-height: 51vh;
  overflow-x: hidden;
  overflow-y: auto;
  padding: 10px 16px 12px;
  border-top: 1px solid var(--cbk-border);
  background: var(--cbk-bg-soft);
  scrollbar-width: thin;
  scrollbar-color: var(--cbk-border) transparent;
}
.cbk-format::-webkit-scrollbar {
  width: 8px;
}
.cbk-format::-webkit-scrollbar-thumb {
  background: var(--cbk-border);
  border-radius: 999px;
  border: 2px solid transparent;
  background-clip: padding-box;
}
.cbk-format-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 6px;
}
.cbk-format-heading {
  display: flex;
  align-items: baseline;
  gap: 7px;
  min-width: 0;
}
.cbk-format-kicker {
  color: var(--cbk-text);
  font-size: 11.5px;
  line-height: 18px;
  font-weight: 650;
}
.cbk-format-source {
  color: var(--cbk-text-3);
  font-size: 9.5px;
  line-height: 16px;
}
.cbk-style-card {
  padding: 9px 10px;
  border: 1px solid var(--cbk-border-soft);
  border-radius: 9px;
  background: var(--cbk-bg);
}
.cbk-style-title {
  color: var(--cbk-text);
  font-size: 11.5px;
  line-height: 17px;
  font-weight: 600;
}
.cbk-style-hint {
  margin-top: 2px;
  color: var(--cbk-text-3);
  font-size: 10px;
  line-height: 15px;
}
.cbk-style-details {
  margin-top: 5px;
  max-height: 100px;
  overflow-y: auto;
  white-space: pre-wrap;
  color: var(--cbk-text-2);
  font-size: 10.5px;
  line-height: 16px;
}
.cbk-style-examples {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 6px;
}
.cbk-example-chip {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 999px;
  color: var(--cbk-text-2);
  background: var(--cbk-bg-soft);
  border: 1px solid var(--cbk-border-soft);
  font-size: 9.5px;
  line-height: 15px;
}
.cbk-format-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}
.cbk-format-note {
  margin-top: 5px;
  color: var(--cbk-text-3);
  font-size: 9.5px;
  line-height: 14px;
}
.cbk-divider {
  height: 1px;
  margin: 10px 0 9px;
  background: var(--cbk-border-soft);
}
.cbk-chat-head {
  display: flex;
  align-items: baseline;
  gap: 7px;
  min-width: 0;
}
.cbk-chat-title {
  color: var(--cbk-text);
  font-size: 11px;
  line-height: 17px;
  font-weight: 650;
}
.cbk-chat-sub {
  color: var(--cbk-text-3);
  font-size: 9.5px;
  line-height: 14px;
}
.cbk-chat-log {
  max-height: 142px;
  overflow-y: auto;
  margin: 6px 0 4px;
  padding: 2px 1px;
  scrollbar-width: thin;
  scrollbar-color: var(--cbk-border) transparent;
}
.cbk-chat-log::-webkit-scrollbar {
  width: 7px;
}
.cbk-chat-log::-webkit-scrollbar-thumb {
  background: var(--cbk-border);
  border-radius: 999px;
  border: 2px solid transparent;
  background-clip: padding-box;
}
.cbk-chat-empty {
  padding: 7px 8px;
  border: 1px dashed var(--cbk-border);
  border-radius: 8px;
  color: var(--cbk-text-3);
  font-size: 10px;
  line-height: 16px;
}
.cbk-chat-example {
  opacity: .9;
}
.cbk-chat-message {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  margin: 4px 0;
}
.cbk-chat-user {
  align-items: flex-end;
}
.cbk-chat-bubble {
  max-width: 92%;
  padding: 6px 8px;
  border-radius: 8px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 10.5px;
  line-height: 16px;
}
.cbk-chat-user .cbk-chat-bubble {
  color: #fff;
  background: var(--cbk-brand);
  border-bottom-right-radius: 3px;
}
.cbk-chat-assistant .cbk-chat-bubble {
  color: var(--cbk-text-2);
  background: var(--cbk-bg);
  border: 1px solid var(--cbk-border-soft);
  border-bottom-left-radius: 3px;
}
.cbk-chat-updated {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-top: 3px;
  color: var(--cbk-ok);
  font-size: 9px;
  line-height: 13px;
}
.cbk-chat-error {
  margin-top: 5px;
  color: var(--cbk-danger);
  font-size: 10px;
  line-height: 15px;
}
.cbk-chat-thinking {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.cbk-chat-composer {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  margin-top: 4px;
}
.cbk-chat-input {
  flex: 1;
  min-height: 38px;
  max-height: 100px;
  resize: none;
  padding: 6px 8px;
  font-size: 11px;
  line-height: 16px;
}
.cbk-send-btn {
  display: inline-grid;
  place-items: center;
  width: 34px;
  height: 34px;
  padding: 0;
  flex: none;
  border: 0;
  border-radius: 8px;
  background: var(--cbk-brand);
  color: #fff;
  cursor: pointer;
  transition: opacity .14s ease;
}
.cbk-send-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}
.cbk-send-btn:disabled {
  opacity: .35;
  cursor: not-allowed;
}
.cbk-format-footnote {
  margin-top: 7px;
  color: var(--cbk-text-3);
  font-size: 9px;
  line-height: 14px;
}
.cbk-drawer-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex: none;
  min-height: 48px;
  padding: 8px 12px 8px 16px;
  border-top: 1px solid var(--cbk-border);
  background: var(--cbk-bg);
}
.cbk-foot-meta {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--cbk-text-3);
  font-size: 9.5px;
  line-height: 15px;
  font-variant-numeric: tabular-nums;
}
.cbk-foot-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: none;
}
.cbk-foot-dot {
  width: 5px;
  height: 5px;
  margin-left: 1px;
  border-radius: 999px;
  background: var(--cbk-ok);
}

.cbk-confirm-layer {
  position: fixed;
  inset: 0;
  z-index: 1210;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background: rgba(9, 12, 20, .42);
  backdrop-filter: blur(2px);
  animation: cbk-fade-in .12s ease-out;
}
.cbk-confirm {
  width: min(360px, 100%);
  padding: 18px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, .22));
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-1, #fff);
  color: var(--dsw-alias-label-primary, #15171c);
  box-shadow: 0 22px 70px rgba(8, 12, 22, .3);
}
.cbk-confirm-title {
  font-size: 14px;
  line-height: 21px;
  font-weight: 650;
}
.cbk-confirm-body {
  margin-top: 7px;
  color: var(--dsw-alias-label-secondary, #5f6673);
  font-size: 11.5px;
  line-height: 18px;
}
.cbk-confirm-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 5px;
  margin-top: 16px;
}
.cbk-confirm .cbk-text-btn {
  color: var(--dsw-alias-label-secondary, #5f6673);
}

.cbk-spinner {
  display: inline-block;
  width: 12px;
  height: 12px;
  border: 1.6px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: cbk-spin .75s linear infinite;
  flex: none;
}
.cbk-mini-spinner {
  display: inline-block;
  width: 9px;
  height: 9px;
  border: 1.3px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: cbk-spin .75s linear infinite;
  opacity: .65;
  flex: none;
}
.cbk-spinner-dark {
  color: var(--cbk-brand, currentColor);
}
.cbk-jump-target {
  animation: cbk-jump-flash 1.8s ease-out;
}
@keyframes cbk-spin {
  to { transform: rotate(360deg); }
}
@keyframes cbk-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes cbk-slide-in {
  from { transform: translateX(18px); opacity: .62; }
  to { transform: translateX(0); opacity: 1; }
}
@keyframes cbk-jump-flash {
  0% {
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 30%, transparent);
    background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 6%, transparent);
  }
  100% {
    box-shadow: 0 0 0 0 transparent;
    background: transparent;
  }
}

@media (max-width: 720px) {
  .cbk-drawer {
    width: 100vw;
    border-left: 0;
  }
  .cbk-drawer-head {
    padding-top: 14px;
  }
  .cbk-format {
    max-height: 47vh;
  }
}
@media (max-width: 640px) {
  .cbk-header-label {
    display: none;
  }
  .cbk-header-trigger {
    width: 28px;
    padding: 0;
  }
  .cbk-header-count {
    position: absolute;
    top: -4px;
    right: -5px;
    transform: none;
    height: 14px;
    min-width: 14px;
    font-size: 8.5px;
  }
  .cbk-header-trigger {
    position: relative;
  }
  .cbk-turn-note {
    max-width: 34vw;
  }
  .cbk-drawer-subtitle {
    max-width: 62vw;
  }
  .cbk-toolbar {
    padding-inline: 12px;
  }
  .cbk-banner {
    margin-inline: 12px;
  }
  .cbk-list-wrap {
    padding-inline: 8px;
  }
  .cbk-format {
    padding-inline: 12px;
  }
  .cbk-drawer-foot {
    padding-left: 12px;
    padding-bottom: calc(8px + env(safe-area-inset-bottom));
  }
  .cbk-entry-actions {
    opacity: 1;
  }
}
@media (hover: none) {
  .cbk-turn-edit,
  .cbk-entry-actions {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .cbk-overlay,
  .cbk-drawer,
  .cbk-confirm-layer,
  .cbk-jump-target {
    animation: none !important;
    transition: none !important;
  }
  .cbk-spinner,
  .cbk-mini-spinner {
    animation-duration: 1.6s;
  }
}
`

function ensureStyles() {
  if (typeof document === 'undefined') return
  const id = 'dsh-chat-bookmarks-styles'
  if (document.getElementById(id) !== null) return
  const style = document.createElement('style')
  style.id = id
  style.dataset.plugin = NAME
  style.textContent = CSS
  document.head.appendChild(style)
}

const __test = {
  NAME,
  INJECT,
  apply,
  ensureStyles,
  BookmarkHeader,
  TurnBookmark,
  BookmarkDrawer,
  normalizeOutline,
  buildEntries,
  getSessionState,
  getStyleState,
  getProgress,
  getUiState,
  openDirectory,
  closeDirectory,
  setActive,
  armSession,
  disarmSession,
  saveUserAnnotation,
  autoFillTitles,
  applyAllTitles,
  learnFormat,
  sendFormatChat,
  setProgress,
  setStyleState,
}

module.exports = { name: NAME, inject: INJECT, apply, __test }

    return module.exports;
  }
});
