import { STAGES } from '../crm/espo.service';

/** Function tools exposed to the realtime model (OpenAI Realtime format). */
export const TOOL_DEFINITIONS = [
  {
    type: 'function',
    name: 'open_opportunities',
    description:
      'Navigate to the Opportunities board in the CRM. Returns the opportunities visible on screen with their current stage.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'search_opportunities',
    description:
      'Type a search term into the Opportunities search box and return the matching opportunities (id, name, current stage).',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Part of the opportunity name, e.g. "Tablets".',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'open_opportunity',
    description:
      'Open one opportunity record. Pass the exact `id` field from search_opportunities or open_opportunities results (a 17-character code like "5f630682cd9da29ef"), not the deal name. Returns what the record shows.',
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The id value from search results, copied exactly.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'set_stage',
    description:
      'In the open opportunity, click Edit (if needed) and choose a new value in the Stage dropdown. This does NOT save. Call save_record afterwards, only once the user has confirmed.',
    parameters: {
      type: 'object',
      properties: { stage: { type: 'string', enum: [...STAGES] } },
      required: ['stage'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'save_record',
    description:
      'Click Save on the open edit form. Returns the record as shown after saving, which is verified to show the chosen stage.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'cancel_edit',
    description:
      'Discard unsaved changes on the open edit form (click Cancel).',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'read_screen',
    description:
      'Report what the CRM currently shows: which view, and for an opportunity its name, stage, account and whether there are unsaved changes. Use this whenever you are unsure of the current state.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'end_session',
    description:
      'End the voice session (hang up) after saying goodbye. Use when the user says they are done, e.g. "end session", "that\'s all", "goodbye".',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'set_language',
    description:
      'Record the language you are now speaking with the user. Call it whenever you switch languages (after the user confirms), so short status updates are spoken in the same language.',
    parameters: {
      type: 'object',
      properties: {
        language: {
          type: 'string',
          enum: [
            'English',
            'German',
            'French',
            'Spanish',
            'Italian',
            'Portuguese',
            'Dutch',
            'Polish',
            'Swedish',
          ],
        },
      },
      required: ['language'],
      additionalProperties: false,
    },
  },
] as const;

export type ToolName = (typeof TOOL_DEFINITIONS)[number]['name'];

/** Tools handled in the browser; they never reach the server. */
export const CLIENT_TOOL_NAMES = ['end_session', 'set_language'] as const;
export type ServerToolName = Exclude<
  ToolName,
  (typeof CLIENT_TOOL_NAMES)[number]
>;
export const TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.name).filter(
  (n) => !(CLIENT_TOOL_NAMES as readonly string[]).includes(n),
) as ServerToolName[];
