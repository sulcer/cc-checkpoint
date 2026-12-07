import { expect, mock, test } from 'claude-code/testing'

import * as texts from '../hooks/texts.ts'
import { PATH, world, engine, START } from './engine.ts'

test('a tool result past the line carries the reminder', async ($, on) => {
  engine(on, world({ tokens: 290_000 }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)

  const result = await $.tool.call({ tool: 'Bash', command: 'ls' })

  expect(result).toEqual({ result: {}, context: [texts.reminder(290_000, PATH)] })
})

test('the line is absolute: the same on a 1M compaction window', async ($, on) => {
  engine(on, world({ tokens: 210_000, compactWindow: 967_000 }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)

  const result = await $.tool.call({ tool: 'Bash', command: 'ls' })

  expect(result).toEqual({ result: {}, context: [texts.reminder(210_000, PATH)] })
})

test('under the line a tool result carries no reminder', async ($, on) => {
  engine(on, world({ tokens: 190_000, compactWindow: 967_000 }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)

  const result = await $.tool.call({ tool: 'Bash', command: 'ls' })

  expect(result).toEqual({ result: {} })
})

test('remindTokens moves the line', { options: { remindTokens: 80_000 } }, async ($, on) => {
  engine(on, world({ tokens: 90_000 }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)

  const result = await $.tool.call({ tool: 'Bash', command: 'ls' })

  expect(result).toEqual({ result: {}, context: [texts.reminder(90_000, PATH)] })
})

test('the reminder comes once per crossing', async ($, on) => {
  engine(on, world({ tokens: 290_000 }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.tool.call({ tool: 'Bash', command: 'ls' })

  const second = await $.tool.call({ tool: 'Bash', command: 'ls' })

  expect(second).toEqual({ result: {} })
})

test("a subagent's tool result carries no reminder", async ($, on) => {
  engine(on, world({ tokens: 290_000 }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)

  const result = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })

  expect(result).toEqual({ result: {} })
})
