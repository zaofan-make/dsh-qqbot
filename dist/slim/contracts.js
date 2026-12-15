export const TOOL_CONTRACTS = {
    read: { paramKeys: ['file_path', 'offset', 'limit'], required: ['file_path'] },
    write: { paramKeys: ['file_path', 'content'], required: ['file_path', 'content'], optional: ['sandbox_permissions', 'justification'] },
    edit: { paramKeys: ['file_path', 'old_string', 'new_string'], required: ['file_path', 'old_string', 'new_string'], optional: ['replace_all', 'sandbox_permissions', 'justification'] },
    apply_patch: { paramKeys: ['input'], required: ['input'], optional: ['sandbox_permissions', 'justification'] },
    read_image: { paramKeys: ['file_path'], required: ['file_path'] },
    glob: { paramKeys: ['pattern', 'path'], required: ['pattern'] },
    grep: { paramKeys: ['pattern', 'path', 'include'], required: ['pattern'] },
    bash: { paramKeys: ['description', 'command'], required: ['description', 'command'], optional: ['timeoutMs', 'workdir', 'run_in_background', 'sandbox_permissions', 'justification'] },
    pwsh: { paramKeys: ['description', 'command'], required: ['description', 'command'], optional: ['timeoutMs', 'workdir', 'run_in_background', 'sandbox_permissions', 'justification'] },
    job_output: { paramKeys: ['job_id', 'wait', 'timeout_ms'], required: ['job_id'] },
    job_list: { paramKeys: [], required: [] },
    job_kill: { paramKeys: ['job_id', 'reason'], required: ['job_id'] },
    web_search: { paramKeys: ['queries'], required: ['queries'] },
    web_fetch: { paramKeys: ['url'], required: ['url'] },
    present: { paramKeys: ['files'], required: ['files'] },
    skill: { paramKeys: ['name'], required: ['name'] },
    ask_user_question: { paramKeys: ['questions'], required: ['questions'] },
    todo_write: { paramKeys: ['todos'], required: ['todos'] },
    subagent: { paramKeys: ['description', 'prompt'], required: ['description', 'prompt'], optional: ['name', 'provider', 'model', 'reasoning_effort'] },
    send_message: { paramKeys: ['agent', 'message'], required: ['agent', 'message'] },
    list_agents: { paramKeys: [], required: [] },
    schedule_create: { paramKeys: ['title', 'prompt', 'rrule', 'target'], required: ['title', 'prompt', 'rrule', 'target'] },
};
/** L2 独立 systemPrompt.section 的元数据（宿主 section 名 → orderKey / 守卫工具） */
export const SECTION_META = [
    { sectionName: 'tool:bash', orderKey: 'TOOL_BASH', guardTools: ['bash'] },
    { sectionName: 'tool:pwsh', orderKey: 'TOOL_PWSH', guardTools: ['pwsh'] },
    { sectionName: 'tool:web_search', orderKey: 'TOOL_WEB_SEARCH', guardTools: ['web_search'] },
    { sectionName: 'tool:web_fetch', orderKey: 'TOOL_WEB_FETCH', guardTools: ['web_fetch'] },
    { sectionName: 'tool:jobs', orderKey: 'TOOL_JOBS', guardTools: ['job_output', 'job_list', 'job_kill'] },
    { sectionName: 'tool:pty', orderKey: 'TOOL_PTY', guardTools: ['terminal_open', 'terminal_send'] },
];
//# sourceMappingURL=contracts.js.map