import { expect, mock, test } from 'claude-code/testing'

test('tasks drive progress and the board', async ($, on) => {
  mock.store(on)
  const clock = mock.clock(on)
  on('session.id', async () => ({ value: 's1' }))
  on('session.cwd', async () => ({ value: '/home/me/relay' }))
  const registered: string[] = []
  on('command.register', async ($, e) => { registered.push(e.name); return { value: { command: e.name } } })
  on('ui.render', async ($, e) => $.ui.resolve(e).Box({ children: [] }) as any)
  on('ui.open', async () => ({ value: { isPlaced: false, reason: 'no pane here' } }))
  on('prompt.submit', async ($, e) => ({ text: e.text }) as any)
  on('session.start', async () => ({ cwd: '/home/me/relay' }))
  let n = 0
  on('tool.call', async ($, e) => (e.tool === 'TaskCreate' ? { result: { task: { id: String(++n), subject: e.subject } } } : { result: {} }) as any)

  await $.session.start({ cwd: '/home/me/relay' } as any)
  await $.prompt.submit({ text: 'Build the async pipeline stage' } as any)

  await $.tool.call({ tool: 'TaskCreate', subject: 'Write handshake', description: '' } as any)
  await $.tool.call({ tool: 'TaskCreate', subject: 'Test handshake', description: '' } as any)
  await clock.advance(10 * 60_000)
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' } as any)
  await $.tool.call({ tool: 'TaskUpdate', taskId: '2', status: 'in_progress' } as any)

  const board = JSON.stringify(await $.command.run({ command: 'goals', args: '' } as any))
  expect(board).toContain('relay: Build the async pipeline stage')
  expect(board).toContain('1/2')
  expect(board).toContain('~10m left')
  expect(board).toContain('now: Test handshake')

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'goal-board', surface, component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns: 100, scroll: { offset: 0, bodyRows: 4, contentRows: 1 }, view: 'expanded' } as any })
    expect(await ui.find({ text: '1/2' })).toBeDefined()
  }
})

test('a finished session stays on the board after it ends; an unfinished one drops off', async ($, on) => {
  mock.store(on)
  mock.clock(on)
  let id = 'done-session'
  on('session.id', async () => ({ value: id }))
  on('session.cwd', async () => ({ value: '/home/me/relay' }))
  const registered: string[] = []
  on('command.register', async ($, e) => { registered.push(e.name); return { value: { command: e.name } } })
  on('ui.open', async () => ({ value: { isPlaced: false, reason: 'no pane here' } }))
  on('prompt.submit', async ($, e) => ({ text: e.text }) as any)
  on('session.start', async () => ({ cwd: '/home/me/relay' }))
  on('session.end', async ($, e) => ({ sessionId: e.sessionId }))
  on('tool.call', async ($, e) => (e.tool === 'TaskCreate' ? { result: { task: { id: '1', subject: e.subject } } } : { result: {} }) as any)

  await $.session.start({ cwd: '/home/me/relay' } as any)
  await $.prompt.submit({ text: 'Ship the handshake' } as any)
  await $.tool.call({ tool: 'TaskCreate', subject: 'Write handshake', description: '' } as any)
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' } as any)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: id } as any)

  id = 'open-session'
  await $.session.start({ cwd: '/home/me/relay' } as any)
  await $.prompt.submit({ text: 'Half-finished work' } as any)
  await $.tool.call({ tool: 'TaskCreate', subject: 'Start something', description: '' } as any)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: id } as any)

  const board = JSON.stringify(await $.command.run({ command: 'goals', args: '' } as any))
  expect(board).toContain('Ship the handshake')
  expect(board).toContain('ended')
  expect(board).not.toContain('Half-finished work')
})

test("/goal stays Claude Code's own command; the board shows the goal it set", async ($, on) => {
  mock.store(on)
  mock.clock(on)
  const registered: string[] = []
  on('session.id', async () => ({ value: 's1' }))
  on('session.cwd', async () => ({ value: '/home/me/relay' }))
  on('command.register', async ($, e) => { registered.push(e.name); return { value: { command: e.name } } })
  on('ui.open', async () => ({ value: { isPlaced: false, reason: 'no pane here' } }))
  on('session.start', async () => ({ cwd: '/home/me/relay' }))
  // what Claude Code's own /goal answers
  on('command.run', { command: 'goal' }, async () => ({ text: 'Goal set.' }))

  await $.session.start({ cwd: '/home/me/relay' } as any)
  expect(registered).toEqual(['goals'])
  const r = await $.command.run({ command: 'goal', args: 'all auth tests pass' } as any)
  expect(r.text).toBe('Goal set.')
  const board = await $.command.run({ command: 'goals', args: '' } as any)
  expect(board.text).toContain('relay: all auth tests pass')
  expect(board.isTextDisplayOnly).toBe(true)
})

test("only a prompt the person typed becomes the goal, and a subagent's list stays its own", async ($, on) => {
  mock.store(on)
  mock.clock(on)
  on('session.id', async () => ({ value: 's1' }))
  on('session.cwd', async () => ({ value: '/home/me/relay' }))
  on('command.register', async ($, e) => ({ value: { command: e.name } }))
  on('ui.open', async () => ({ value: { isPlaced: false, reason: 'no pane here' } }))
  on('prompt.submit', async ($, e) => ({ text: e.text }) as any)
  on('session.start', async () => ({ cwd: '/home/me/relay' }))
  on('tool.call', async () => ({ result: {} }) as any)

  await $.session.start({ cwd: '/home/me/relay' } as any)
  await $.prompt.submit({ text: '<task-notification> agent finished', isMeta: true } as any)
  await $.prompt.submit({ text: 'Fix the login redirect' } as any)
  await $.tool.call({ tool: 'TodoWrite', agentId: 'sub1', todos: [{ content: 'subagent step', status: 'pending', activeForm: 'x' }] } as any)
  const board = await $.command.run({ command: 'goals', args: '' } as any)
  expect(board.text).toContain('relay: Fix the login redirect')
  expect(board.text).not.toContain('task-notification')
  expect(board.text).toContain('0/0')
})
