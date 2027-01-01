#!/usr/bin/env node
import assert from 'node:assert/strict'
import { load } from './ai-runtime-test-harness.mjs'

const { runAiTextStream, AiTextStreamError } = load('src/workspace/ai/textStream.ts', {})

const request = {
  providerId: 'prov-1',
  agentId: 'agent-1',
  capabilities: ['text.generate'],
  input: [{ type: 'text', text: 'hello' }],
}

function makeAi(streamFn) {
  const cancelled = []
  const signals = []
  return {
    cancelled,
    signals,
    ai: {
      providers: async () => [],
      preflight: async () => ({ status: 'ready' }),
      usage: async () => [],
      cancel: async (runId) => { cancelled.push(runId) },
      stream(req) {
        signals.push(req.signal)
        return streamFn(req)
      },
    },
  }
}

// 1. Happy path: streams deltas, ignores post-terminal events, never cancels after completed
{
  const previews = []
  const { ai, cancelled } = makeAi(async function* () {
    yield { type: 'run.started', runId: 'r1', providerId: 'prov-1', agentId: 'agent-1' }
    yield { type: 'text.delta', runId: 'r1', delta: 'Hello ' }
    yield { type: 'text.delta', runId: 'r1', delta: 'world' }
    yield { type: 'completed', runId: 'r1', status: 'completed' }
    yield { type: 'error', runId: 'r1', message: 'should never be consumed' }
  })
  const text = await runAiTextStream({ ai, request, requireRunStarted: true, onDelta: (v) => previews.push(v) })
  assert.equal(text, 'Hello world')
  assert.deepEqual(previews, ['Hello ', 'Hello world'])
  assert.deepEqual(cancelled, [])
}

// 2. Mismatched run.started cancels the mismatched event.runId before failing
{
  const { ai, cancelled } = makeAi(async function* () {
    yield { type: 'run.started', runId: 'rogue-run', providerId: 'other-prov', agentId: 'agent-1' }
  })
  await assert.rejects(
    runAiTextStream({ ai, request, requireRunStarted: true }),
    (err) => err instanceof AiTextStreamError && err.code === 'binding',
  )
  assert.deepEqual(cancelled, ['rogue-run'])
}

// 3. Duplicate run.started cancels BOTH original and duplicate runIds
{
  const { ai, cancelled } = makeAi(async function* () {
    yield { type: 'run.started', runId: 'r1', providerId: 'prov-1', agentId: 'agent-1' }
    yield { type: 'run.started', runId: 'r2', providerId: 'prov-1', agentId: 'agent-1' }
  })
  await assert.rejects(
    runAiTextStream({ ai, request, requireRunStarted: true }),
    (err) => err instanceof AiTextStreamError && err.code === 'binding',
  )
  assert.deepEqual(cancelled, ['r1', 'r2'])
}

// 4. Subsequent event with mismatched runId cancels active runId and fails protocol
{
  const { ai, cancelled } = makeAi(async function* () {
    yield { type: 'run.started', runId: 'r1', providerId: 'prov-1', agentId: 'agent-1' }
    yield { type: 'text.delta', runId: 'r-other', delta: 'bad' }
  })
  await assert.rejects(
    runAiTextStream({ ai, request, requireRunStarted: true }),
    (err) => err instanceof AiTextStreamError && err.code === 'protocol',
  )
  assert.deepEqual(cancelled, ['r1'])
}

// 5. Terminal error or non-completed status never triggers spurious ai.cancel
{
  const errCase = makeAi(async function* () {
    yield { type: 'run.started', runId: 'r1', providerId: 'prov-1', agentId: 'agent-1' }
    yield { type: 'error', runId: 'r1', message: 'quota exceeded' }
  })
  await assert.rejects(
    runAiTextStream({ ai: errCase.ai, request }),
    (err) => err instanceof AiTextStreamError && err.code === 'provider' && err.message === 'quota exceeded',
  )
  assert.deepEqual(errCase.cancelled, [])

  const failedStatus = makeAi(async function* () {
    yield { type: 'run.started', runId: 'r1', providerId: 'prov-1', agentId: 'agent-1' }
    yield { type: 'completed', runId: 'r1', status: 'failed' }
  })
  await assert.rejects(
    runAiTextStream({ ai: failedStatus.ai, request }),
    (err) => err instanceof AiTextStreamError && err.code === 'provider',
  )
  assert.deepEqual(failedStatus.cancelled, [])

  const cancelledStatus = makeAi(async function* () {
    yield { type: 'run.started', runId: 'r1', providerId: 'prov-1', agentId: 'agent-1' }
    yield { type: 'completed', runId: 'r1', status: 'cancelled' }
  })
  await assert.rejects(
    runAiTextStream({ ai: cancelledStatus.ai, request }),
    (err) => err instanceof AiTextStreamError && err.code === 'cancelled' && err.name === 'AbortError',
  )
  assert.deepEqual(cancelledStatus.cancelled, [])
}

// 6. maxLength aborts stream and cancels active runId
{
  const { ai, cancelled, signals } = makeAi(async function* () {
    yield { type: 'run.started', runId: 'r-big', providerId: 'prov-1', agentId: 'agent-1' }
    yield { type: 'text.delta', runId: 'r-big', delta: '123456' }
  })
  await assert.rejects(
    runAiTextStream({ ai, request, maxLength: 5 }),
    (err) => err instanceof AiTextStreamError && err.code === 'maxLength',
  )
  assert.equal(signals[0].aborted, true)
  assert.deepEqual(cancelled, ['r-big'])
}

// 7. timeoutMs & late run.started cancellation even if provider ignores abort
{
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { ai, cancelled, signals } = makeAi(async function* () {
    await gate
    yield { type: 'run.started', runId: 'r-late', providerId: 'prov-1', agentId: 'agent-1' }
  })
  await assert.rejects(
    runAiTextStream({ ai, request, timeoutMs: 10 }),
    (err) => err instanceof AiTextStreamError && err.code === 'timeout',
  )
  assert.equal(signals[0].aborted, true)
  release()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(cancelled, ['r-late'])
}

// 8. allowedItemTypes and rejectNonTextOutputs
{
  const badItem = makeAi(async function* () {
    yield { type: 'run.started', runId: 'r1', providerId: 'prov-1', agentId: 'agent-1' }
    yield { type: 'item.started', runId: 'r1', item: { type: 'commandExecution' } }
  })
  await assert.rejects(
    runAiTextStream({ ai: badItem.ai, request, allowedItemTypes: ['message'] }),
    (err) => err instanceof AiTextStreamError && err.code === 'protocol',
  )
  assert.deepEqual(badItem.cancelled, ['r1'])

  const badMedia = makeAi(async function* () {
    yield { type: 'run.started', runId: 'r2', providerId: 'prov-1', agentId: 'agent-1' }
    yield { type: 'image.completed', runId: 'r2', base64: 'x' }
  })
  await assert.rejects(
    runAiTextStream({ ai: badMedia.ai, request, rejectNonTextOutputs: true }),
    (err) => err instanceof AiTextStreamError && err.code === 'protocol',
  )
  assert.deepEqual(badMedia.cancelled, ['r2'])
}

console.log('test-ai-text-stream: all edge cases passed')
