import { SendMessageParamsSchema, PROJECT_ID_PREFIX_PATTERN } from '../dtos/mcp.dto';
import type { ToolMetadataEntry } from './types';

export const chatMetadata: ToolMetadataEntry[] = [
  {
    name: 'devchain_send_message',
    description:
      'Send a terminal message as the session agent. Choose one recipient route or omit all three to notify your whole team. Skip acknowledgments and routine updates by default. Flag blockers and decisions promptly.',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'message'],
      properties: {
        sessionId: {
          type: 'string',
          description: 'Session ID (full UUID or 8+ char prefix)',
        },
        recipientAgentNames: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'One or more agent names, matched case-insensitively.',
        },
        teamName: {
          type: 'string',
          description:
            'Team name, case-insensitive. Reaches the lead if assigned, otherwise all members.',
        },
        recipientProjectId: {
          type: 'string',
          pattern: PROJECT_ID_PREFIX_PATTERN.source,
          description:
            'Reach the Project Owner by full project UUID or a valid 8+ character UUID prefix.',
        },
        message: {
          type: 'string',
          description:
            'Lead with the result or what you need. At completion, send one brief report with next steps and an evidence link or epic ID. Expand when needed or requested.',
        },
      },
      additionalProperties: false,
    },
    paramsSchema: SendMessageParamsSchema,
  },
];
