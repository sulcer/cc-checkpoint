import { expect, test } from 'claude-code/testing'

import { fit, sections } from '../hooks/tracker.ts'

const line = (tag: string, length: number) => `- ${tag} ${'z'.repeat(Math.max(0, length - tag.length - 3))}`

// The shape of a real orchestrator tracker that was cut at 12,000 characters: a long "Where I am" log, one line of
// 2,300 characters among it, and Next, Running children and Dead ends after it.
const GOAL = ['# Goal', 'Land the billing stack.']
const DECISIONS = ['# Decisions', line('d1', 200), line('d2', 200), line('d3', 200)]
const WHERE = ['# Where I am', ...Array.from({ length: 14 }, (_, i) => line(`w${i}`, 600)), line('w-long', 2_300)]
const NEXT = ['# Next', line('n1', 150), line('n2', 150)]
const CHILDREN = ['# Running children', line('c1', 150)]
const DEAD = ['# Dead ends', line('x1', 200), line('x2', 200)]
const TRACKER = [...GOAL, ...DECISIONS, ...WHERE, ...NEXT, ...CHILDREN, ...DEAD].join('\n')

test('the fixture is the size of the tracker that was cut', () => {
  expect(TRACKER.length > 12_000).toBe(true)
})

test('sections splits a tracker at its headings', () => {
  expect(sections('intro\n# Goal\nship it\n## Next\nopen the PR')).toEqual([
    { heading: null, body: ['intro'] },
    { heading: '# Goal', body: ['ship it'] },
    { heading: '## Next', body: ['open the PR'] },
  ])
})

test('a tracker within the limit is kept as it is', () => {
  expect(fit('# Goal\nship it', 100)).toEqual({ text: '# Goal\nship it', cut: false })
})

test('a long tracker keeps every heading and the sections that steer the work whole', () => {
  const { text } = fit(TRACKER, 6_000)
  expect(
    [GOAL, DECISIONS, NEXT, CHILDREN, DEAD].every((part) => text.includes(part.join('\n'))) &&
      text.includes('# Where I am'),
  ).toBe(true)
})

test('a long tracker trims "Where I am" oldest first, with a marker, to fit', () => {
  const { text, cut } = fit(TRACKER, 6_000)
  const where = text.split('# Where I am\n')[1]?.split('\n# Next')[0]
  expect({ cut, fits: text.length <= 6_000, where: where?.split('\n').slice(0, 1) }).toEqual({
    cut: true,
    fits: true,
    where: ['[trimmed 11 lines of history: see git and PRs]'],
  })
})

test('the newest "Where I am" lines are the ones kept', () => {
  const { text } = fit(TRACKER, 6_000)
  expect([text.includes(line('w13', 600)), text.includes(line('w-long', 2_300)), text.includes(line('w0', 600))]).toEqual([
    true,
    true,
    false,
  ])
})
