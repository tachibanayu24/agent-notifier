/** その状況になったときに、Claude Code がフックに渡す入力 */
export function hookInput({ turn, background }) {
  const background_tasks = background.map((type) => ({ type, status: 'running' }))
  if (turn === 'running') return { hook_event_name: 'UserPromptSubmit', prompt: '続けて', background_tasks }
  if (turn === 'waiting') return { hook_event_name: 'Notification', notification_type: 'permission_prompt', background_tasks }
  return { hook_event_name: 'Stop', background_tasks }
}
