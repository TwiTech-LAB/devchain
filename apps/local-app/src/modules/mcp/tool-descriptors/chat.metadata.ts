import {
  PROJECT_ID_PREFIX_PATTERN,
  REVIEW_EPIC_LIMIT,
  REVIEW_FINDING_LIMIT,
  SendMessageParamsSchema,
} from '../dtos/mcp.dto';
import { FINDING_REF_PATTERN } from '../../review-gates/finding-state';
import { GATE_DECISIONS } from '../../storage/models/domain.models';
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
        review: {
          type: 'object',
          additionalProperties: false,
          description:
            'Only to ask for a code review or to answer one. Give exactly one of request and reply. It works between agents of this project.',
          properties: {
            request: {
              type: 'object',
              additionalProperties: false,
              required: ['epicIds'],
              properties: {
                epicIds: {
                  type: 'array',
                  minItems: 1,
                  maxItems: REVIEW_EPIC_LIMIT,
                  items: {
                    type: 'string',
                    minLength: 8,
                    maxLength: 36,
                    pattern: '^[a-f0-9-]+$',
                  },
                  description:
                    'The finished epics. DevChain adds the epics that wait for the same approval: the phase, its other remediations, and the phases that the last review returned together. The delivered text lists them all, with the open findings.',
                },
              },
            },
            reply: {
              type: 'object',
              additionalProperties: false,
              required: ['to', 'decision'],
              properties: {
                to: {
                  type: 'string',
                  pattern: '^rv-[0-9a-f]{8}$',
                  description: 'The ref in the request text.',
                },
                decision: { type: 'string', enum: GATE_DECISIONS },
                findings: {
                  type: 'array',
                  maxItems: REVIEW_FINDING_LIMIT,
                  items: { type: 'string', pattern: FINDING_REF_PATTERN.source },
                  description:
                    'Only with changes_requested: the refs that must be fixed, like C1 (critical) or D2 (defect). Repeat the ref of an earlier finding that is not fixed. An open one that you leave out counts as fixed.',
                },
                statusName: {
                  type: 'string',
                  minLength: 1,
                  description:
                    'Moves every epic of the request to this status, for example Done with an approval.',
                },
              },
            },
          },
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
