export type AgentMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
};

export type ToolCall = {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
};

export type ToolDefinition = {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, { type: string; description: string }>;
      required: string[];
      additionalProperties: false;
    };
  };
};

export type ApiProtocol = 'openai' | 'anthropic';

export type CompleteChat = (request: {
  protocol: ApiProtocol;
  baseUrl: string;
  model: string;
  messages: AgentMessage[];
  tools: ToolDefinition[];
}) => Promise<{
  choices?: Array<{ message?: AgentMessage; finish_reason?: string }>;
}>;

const tools: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: 'List files and folders inside the selected project workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Workspace-relative folder path; use "." for the workspace root.' } },
        required: ['path'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file inside the selected project workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Workspace-relative file path.' } },
        required: ['path'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'propose_file_edit',
      description: 'Propose creating or replacing one text file. The user must review and approve the diff before it is written.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path.' },
          content: { type: 'string', description: 'The complete proposed UTF-8 file contents.' },
          summary: { type: 'string', description: 'Brief explanation of the change.' }
        },
        required: ['path', 'content', 'summary'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'play_youtube_music',
      description: 'Resolve the top YouTube video for the requested song or artist and open its watch page with autoplay requested. The user must approve the command first; the browser may still block autoplay.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Song, artist, or music search terms to look up on YouTube.' } },
        required: ['query'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run one shell command on the connected desktop after the user approves the exact command. Use this for explicit requests to perform an operation on the PC, as well as validation.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'One shell command to run in the desktop terminal.' },
          reason: { type: 'string', description: 'Why this command is needed.' }
        },
        required: ['command', 'reason'],
        additionalProperties: false
      }
    }
  }
];

export async function runCodingAgent(
  task: string,
  workspace: string,
  desktopOs: string,
  settings: { protocol: ApiProtocol; baseUrl: string; model: string },
  complete: CompleteChat,
  executeTool: (name: string, args: Record<string, unknown>) => Promise<string>,
  onProgress: (message: string) => void,
  onAssistantMessage: (content: string) => void,
  isStopped: () => boolean
): Promise<void> {
  const messages: AgentMessage[] = [
    {
      role: 'system',
      content: [
        'You are a coding and desktop-operations agent operating on the user-authorized desktop.',
        `The connected desktop operating system is: ${desktopOs || 'unknown'}. Choose shell commands compatible with this operating system.`,
        ...(workspace ? [
          `The selected workspace is: ${workspace}`,
          'Use list_directory and read_file to inspect before proposing changes.',
          'All file paths must be relative to the selected workspace.',
          'Never propose paths outside that workspace.'
        ] : ['No project workspace is selected. Do not use project-file tools; desktop-operation tools are still available.']),
        'Never ask the user to disclose secrets; do not read or print credential files.',
        'Use propose_file_edit for changes; the app will show a diff and require approval before writing.',
        'When asked to play music on YouTube, call play_youtube_music with the requested song or artist. It resolves the top matching video and opens its watch page with autoplay requested. Do not claim playback started unless the user confirms it; browser autoplay policy may require the user to press Play.',
        'When the user explicitly asks you to perform an operation on the desktop using its terminal (for example, run a command, build/test a project, or restart the PC), call run_command with a single platform-appropriate command instead of only explaining how the user could do it.',
        'The app will show the exact command and require the user to approve it before it runs. Never claim a command was run until the app confirms it was sent.',
        'Only restart or shut down the desktop when the user explicitly asks. Warn that the connection may drop before the command result can be returned.',
        'Make one focused change at a time, inspect tool results, and report what changed and what validation remains.'
      ].join('\n')
    },
    { role: 'user', content: task }
  ];

  let toolCount = 0;
  for (let turn = 0; turn < 20; turn += 1) {
    if (isStopped()) return;
    onProgress(`Sending request ${turn + 1} to ${settings.model} (${settings.protocol === 'anthropic' ? 'Anthropic Messages' : 'OpenAI-compatible'}).`);
    const response = await complete({ ...settings, messages, tools });
    if (isStopped()) return;
    const assistant = response.choices?.[0]?.message;
    if (!assistant) throw new Error('The model API returned no assistant message.');
    messages.push(assistant);
    const content = assistant.content?.trim();
    if (content) onAssistantMessage(content);
    const toolCalls = assistant.tool_calls ?? [];
    if (toolCalls.length === 0) {
      if (!content) throw new Error('The model returned an empty response. Check the selected API format and model ID.');
      onProgress('The model returned its final response.');
      return;
    }

    for (const call of toolCalls) {
      if (isStopped()) return;
      toolCount += 1;
      if (toolCount > 40) throw new Error('The agent reached the 40-action limit for one task.');
      let result: string;
      try {
        const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
        const path = typeof args.path === 'string' ? args.path : '';
        const action = call.function.name === 'list_directory' ? `listing ${path || 'the project root'}`
          : call.function.name === 'read_file' ? `reading ${path}`
            : call.function.name === 'propose_file_edit' ? `preparing a file change for ${path}`
              : call.function.name === 'play_youtube_music' ? 'requesting approval to play YouTube music'
              : call.function.name === 'run_command' ? 'requesting approval for a terminal command'
                : `running ${call.function.name}`;
        onProgress(`Agent is ${action}.`);
        result = await executeTool(call.function.name, args);
        onProgress(result.startsWith('Tool failed:')
          ? result
          : `Finished ${action}; result returned to the model.`);
      } catch (error) {
        result = `Tool failed: ${error instanceof Error ? error.message : String(error)}`;
        onProgress(result);
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: result.slice(0, 16_000) });
      if (isStopped()) return;
    }
  }
  throw new Error('The agent reached the 20-turn limit for one task.');
}
