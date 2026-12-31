// Unit tests for the shadow-degradation fingerprint verdict on real `gen_metadata` replays.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RouteHealth } from '../lib/route-health.js'
import { slotDisablesModel } from '../lib/slots.js'
import { evaluateDegradeFingerprint, isGemini4Flagship } from '../lib/usage-db.js'

// Replayed steps of one real ACP session (effort=high, model=gemini-4-argon). The 2048-token
// block-quantized cache hit stays constant at 18432 across the tail of the session, so every
// step from idx2 onward accumulates the consecutive `block_cache` bonus alone.
const replayedSteps = [
  {
    idx: 2,
    priorBlockAlignedCount: 1,
    prevCacheRead: 18432,
    prevTotalInput: 21323,
    step: {
      inputTokens: 3157, cachedReadTokens: 18432, outputTokens: 141, thoughtTokens: 73,
      textOutTokens: 68, ttftSeconds: 1.2973, streamSeconds: 0.0543, wallSeconds: 1.3516,
    },
    cwmEstTokens: 27824,
  },
  {
    idx: 3,
    priorBlockAlignedCount: 2,
    prevCacheRead: 18432,
    prevTotalInput: 21589,
    step: {
      inputTokens: 3432, cachedReadTokens: 18432, outputTokens: 82, thoughtTokens: 14,
      textOutTokens: 68, ttftSeconds: 1.0698, streamSeconds: 0.0578, wallSeconds: 1.1276,
    },
    cwmEstTokens: 28076,
  },
  {
    idx: 4,
    priorBlockAlignedCount: 3,
    prevCacheRead: 18432,
    prevTotalInput: 21889,
    step: {
      inputTokens: 3648, cachedReadTokens: 18432, outputTokens: 205, thoughtTokens: 128,
      textOutTokens: 77, ttftSeconds: 1.8615, streamSeconds: 0.00085, wallSeconds: 1.8624,
    },
    cwmEstTokens: 28269,
  },
]

test('consecutive block_cache alone never degrades while keeping its accumulated score', () => {
  for (const replayed of replayedSteps) {
    const result = evaluateDegradeFingerprint({
      model: 'gemini-4-argon',
      effort: 'high',
      isToolStep: true,
      priorBlockAlignedCount: replayed.priorBlockAlignedCount,
      prevCacheRead: replayed.prevCacheRead,
      prevTotalInput: replayed.prevTotalInput,
      cwmEstTokens: replayed.cwmEstTokens,
      step: replayed.step,
    })

    assert.equal(result.evaluated, true)
    // The score is unchanged: the consecutive block bonus still adds 3 points and is surfaced in the UI.
    assert.equal(result.score, 3, `idx${replayed.idx} keeps score 3`)
    assert.deepEqual(result.signals.map(signal => signal.kind), ['block_cache'], `idx${replayed.idx} only matches block_cache`)
    assert.equal(result.signals[0].points, 3)
    assert.equal(result.signals[0].consecutiveBlocks, replayed.priorBlockAlignedCount + 1)
    // ...but a granularity artifact on its own must not be diagnosed as upstream degradation.
    assert.equal(result.degraded, false, `idx${replayed.idx} is not degraded`)
  }
})

test('consecutive block_cache degrades once a corroborating signal matches', () => {
  const corroborated = evaluateDegradeFingerprint({
    model: 'gemini-4-argon',
    effort: 'high',
    isToolStep: true,
    priorBlockAlignedCount: 2,
    prevCacheRead: 18432,
    prevTotalInput: 21589,
    cwmEstTokens: 27824,
    // Same shape as idx2 but with zero thinking under high effort and TTFT < 6s.
    step: {
      inputTokens: 3157, cachedReadTokens: 18432, outputTokens: 141, thoughtTokens: 0,
      textOutTokens: 68, ttftSeconds: 1.2973, streamSeconds: 0.0543, wallSeconds: 1.3516,
    },
  })

  assert.equal(corroborated.evaluated, true)
  assert.equal(corroborated.degraded, true)
  assert.equal(corroborated.score, 6)
  assert.deepEqual(corroborated.signals.map(signal => signal.kind), ['block_cache', 'shallow_thought'])
  assert.equal(corroborated.signals[1].points, 3)
})

test('hard 128K head-slice truncation still degrades', () => {
  const truncated = evaluateDegradeFingerprint({
    model: 'gemini-4-argon',
    effort: 'high',
    cwmEstTokens: 378_421,
    step: {
      inputTokens: 3069, cachedReadTokens: 124928, outputTokens: 90, thoughtTokens: 15,
      textOutTokens: 75, ttftSeconds: 3.1, streamSeconds: 0.4, wallSeconds: 3.5,
    },
  })

  assert.equal(truncated.evaluated, true)
  assert.equal(truncated.contextTokens, 127_997)
  assert.equal(truncated.degraded, true)
  assert.ok(truncated.signals.some(signal => signal.kind === 'context_truncated'))
  assert.equal(truncated.signals.find(signal => signal.kind === 'context_truncated').points, 5)
})

test('a cold-start fast decode is recorded but needs a second signal to degrade', () => {
  // Session a9eef35e, first step: nothing cached, 1708 output tokens in 6.4s (267 tok/s wall).
  const coldStep = {
    inputTokens: 17_688, cachedReadTokens: 0, outputTokens: 1_708, thoughtTokens: 989,
    textOutTokens: 719, ttftSeconds: 3.64, streamSeconds: 2.76, wallSeconds: 6.4,
  }
  const cold = evaluateDegradeFingerprint({ model: 'gemini-4-argon', effort: 'high', cwmEstTokens: 23_719, step: coldStep })

  assert.equal(cold.evaluated, true)
  assert.deepEqual(cold.signals.map(signal => signal.kind), ['fast_decode'])
  assert.equal(cold.signals[0].points, 2)
  assert.equal(cold.signals[0].detail, '267 tok/s')
  assert.equal(cold.degraded, false, 'one fast step alone is not a verdict')

  const corroborated = evaluateDegradeFingerprint({
    model: 'gemini-4-argon', effort: 'high', cwmEstTokens: 23_719, step: { ...coldStep, thoughtTokens: 0 },
  })
  assert.deepEqual(corroborated.signals.map(signal => signal.kind), ['fast_decode', 'shallow_thought'])
  assert.equal(corroborated.degraded, true)
})

test('fast_decode uses each family wall-clock ceiling and ignores text-only stream bursts', () => {
  // 1708 output tokens in 6.4s: 267 tok/s is above Argon (120) and Carbon (130) but normal for Hydrogen (330).
  const step = {
    inputTokens: 4_000, cachedReadTokens: 25_159, outputTokens: 1_708, thoughtTokens: 900,
    textOutTokens: 719, ttftSeconds: 3.64, streamSeconds: 2.76, wallSeconds: 6.4,
  }
  const fastFor = model => evaluateDegradeFingerprint({ model, effort: 'high', step }).signals.some(signal => signal.kind === 'fast_decode')
  assert.equal(fastFor('gemini-4-argon'), true)
  assert.equal(fastFor('gemini-4-carbon'), true)
  assert.equal(fastFor('gemini-4-neon'), true)
  assert.equal(fastFor('gemini-4-hydrogen'), false)
  assert.equal(fastFor('Gemini 4 Hydrogen (XHigh)'), false)

  // 600 text tokens delivered in 0.2s after a long think: 3000 tok/s stream, 75 tok/s wall.
  const burst = evaluateDegradeFingerprint({
    model: 'gemini-4-argon',
    effort: 'high',
    step: {
      inputTokens: 4_000, cachedReadTokens: 25_159, outputTokens: 900, thoughtTokens: 2_400,
      textOutTokens: 600, ttftSeconds: 11.8, streamSeconds: 0.2, wallSeconds: 12,
    },
  })
  assert.equal(burst.streamTps, 3000)
  assert.deepEqual(burst.signals, [], 'a stream burst is not a fast decode')
})

test('configured fast_decode ceilings override the defaults, and 0 disables the signal', () => {
  const step = {
    inputTokens: 4_000, cachedReadTokens: 25_159, outputTokens: 1_708, thoughtTokens: 900,
    textOutTokens: 719, ttftSeconds: 3.64, streamSeconds: 2.76, wallSeconds: 6.4,
  }
  const kinds = (model, fastDecodeWallTps) => evaluateDegradeFingerprint({ model, effort: 'high', step, fastDecodeWallTps }).signals.map(signal => signal.kind)
  assert.deepEqual(kinds('gemini-4-hydrogen', { hydrogen: 250 }), ['fast_decode'])
  assert.deepEqual(kinds('gemini-4-argon', { argon: 300 }), [])
  assert.deepEqual(kinds('gemini-4-argon', { argon: 0 }), [])
  assert.deepEqual(kinds('gemini-4-argon', { hydrogen: 400 }), ['fast_decode'], 'other families keep their defaults')

  const health = new RouteHealth(true, () => ({ argon: 0 }))
  const verdict = health.observeEvaluatedStep({
    model: 'gemini-4-argon', effort: 'high', step, cwmEstTokens: undefined, isToolStep: false, recordUninterceptedHit: true,
  })
  assert.deepEqual(verdict.signals, [], 'RouteHealth reads its ceiling source on every step')
  assert.deepEqual(health.reset().observeEvaluatedStep({
    model: 'gemini-4-argon', effort: 'high', step, cwmEstTokens: undefined, isToolStep: false, recordUninterceptedHit: true,
  }).signals, [], 'reset keeps the ceiling source')
})

test('Gemini 4 Carbon is judged by the same fingerprint as Argon', () => {
  assert.equal(isGemini4Flagship('gemini-4-carbon'), true)
  assert.equal(isGemini4Flagship('Gemini 4 Carbon (High)'), true)
  assert.equal(isGemini4Flagship('gemini-4-argon-high'), true)
  assert.equal(isGemini4Flagship('gemini-3.8-flash'), false)
  assert.equal(isGemini4Flagship('claude-opus-5-5'), false)

  const step = {
    inputTokens: 3069, cachedReadTokens: 124928, outputTokens: 90, thoughtTokens: 15,
    textOutTokens: 75, ttftSeconds: 3.1, streamSeconds: 0.4, wallSeconds: 3.5,
  }
  const carbon = evaluateDegradeFingerprint({ model: 'gemini-4-carbon', effort: 'high', cwmEstTokens: 378_421, step })
  const argon = evaluateDegradeFingerprint({ model: 'gemini-4-argon', effort: 'high', cwmEstTokens: 378_421, step })
  assert.equal(carbon.evaluated, true)
  assert.equal(carbon.degraded, true)
  assert.deepEqual(carbon.signals, argon.signals, 'Carbon and Argon produce identical verdicts')
  assert.equal(carbon.score, argon.score)

  const flash = evaluateDegradeFingerprint({ model: 'gemini-3.8-flash', effort: 'high', cwmEstTokens: 378_421, step })
  assert.equal(flash.evaluated, false, 'non-flagship families are never judged')
})

test('a Carbon route-health verdict survives the end of its turn', () => {
  const health = new RouteHealth(true)
  health.beginTurn()
  health.observeEvaluatedStep({
    model: 'gemini-4-carbon',
    effort: 'high',
    step: {
      inputTokens: 3069, cachedReadTokens: 124928, outputTokens: 90, thoughtTokens: 15,
      textOutTokens: 75, ttftSeconds: 3.1, streamSeconds: 0.4, wallSeconds: 3.5,
    },
    cwmEstTokens: 378_421,
    isToolStep: false,
    recordUninterceptedHit: true,
  })
  health.finalizeTurnHealth('gemini-4-carbon')
  const snapshot = health.snapshot()
  assert.equal(snapshot?.degraded, true, 'finalizeTurnHealth keeps the Carbon verdict instead of clearing it')
  assert.equal(snapshot?.model, 'gemini-4-carbon')
  assert.equal(health.consecutiveDegradedTurns, 1)

  health.beginTurn()
  health.finalizeTurnHealth('gemini-3.8-flash')
  assert.equal(health.snapshot(), undefined, 'a non-flagship turn clears the live state')
})

test('slotDisablesModel covers every Carbon and Argon variant through its family entry', () => {
  const slot = { disabledModels: ['gemini-4-carbon'] }
  assert.equal(slotDisablesModel(slot, 'gemini-4-carbon'), true)
  assert.equal(slotDisablesModel(slot, 'gemini-4-carbon-high'), true)
  assert.equal(slotDisablesModel(slot, 'gemini-4-argon'), false, 'a disabled Carbon leaves Argon alone')
  assert.equal(slotDisablesModel({ disabledModels: ['gemini-4-carbon-disabled'] }, 'gemini-4-carbon'), true)
  assert.equal(slotDisablesModel({ disabledModels: ['gemini-4-argon'] }, 'gemini-4-carbon'), false)
  assert.equal(slotDisablesModel({ disabledModels: ['gemini-4-argon'] }, 'gemini-4-argon-low'), true)
  assert.equal(slotDisablesModel({ disabledModels: undefined }, 'gemini-4-carbon'), false)
})

test('Gemini 4 Hydrogen and Neon use the same flagship fingerprint and judge XHigh/Max shallow thought', () => {
  assert.equal(isGemini4Flagship('gemini-4-hydrogen'), true)
  assert.equal(isGemini4Flagship('Gemini 4 Hydrogen (XHigh)'), true)
  assert.equal(isGemini4Flagship('gemini-4-neon'), true)
  assert.equal(isGemini4Flagship('Gemini 4 Neon (XHigh)'), true)

  const zeroThoughtStep = {
    inputTokens: 3157, cachedReadTokens: 18432, outputTokens: 141, thoughtTokens: 0,
    textOutTokens: 68, ttftSeconds: 1.2973, streamSeconds: 0.0543, wallSeconds: 1.3516,
  }
  const hydrogenXhigh = evaluateDegradeFingerprint({
    model: 'gemini-4-hydrogen',
    effort: 'xhigh',
    isToolStep: true,
    priorBlockAlignedCount: 2,
    step: zeroThoughtStep,
  })
  assert.equal(hydrogenXhigh.evaluated, true)
  assert.equal(hydrogenXhigh.degraded, true)
  assert.ok(hydrogenXhigh.signals.some(s => s.kind === 'shallow_thought' && s.points === 3))

  const neonMax = evaluateDegradeFingerprint({
    model: 'gemini-4-neon',
    effort: 'max',
    isToolStep: true,
    priorBlockAlignedCount: 2,
    step: zeroThoughtStep,
  })
  assert.equal(neonMax.evaluated, true)
  assert.equal(neonMax.degraded, true)
  assert.ok(neonMax.signals.some(s => s.kind === 'shallow_thought' && s.points === 3))
})
