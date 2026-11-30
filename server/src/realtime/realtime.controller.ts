import {
  BadGatewayException,
  Body,
  Controller,
  ForbiddenException,
  InternalServerErrorException,
  Post,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BrowserService } from '../browser/browser.service';

const MAX_TOKENS_PER_SESSION = 3;

/** Speech-to-text for the on-screen transcript and logs. */
const TRANSCRIPTION = {
  model: 'gpt-4o-transcribe',
  // Conversations start in English. Without a language, the model guesses per
  // utterance and short phrases ("discard it") came out as Spanish/Polish.
  // The browser switches this when the agent calls set_language.
  language: 'en',
  // Vocabulary hint only. (Listing other languages here primed it to hear them.)
  prompt:
    'A user talks to a voice assistant about sales opportunities in a CRM, e.g. "Bulk Order #519", ' +
    '"Speaker Bulk Order #1235", "15 Tablets Purchase", "Office Equipment Repairs". Pipeline stages: ' +
    'Prospecting, Qualification, Proposal, Negotiation, Closed Won, Closed Lost. Common replies: ' +
    '"yes, save it", "discard it", "show me the board".',
};
import { AGENT_INSTRUCTIONS } from '../agent/instructions';
import { TOOL_DEFINITIONS } from '../agent/tools';
import { LoggingService } from '../logging/logging.service';

/**
 * Mints a short-lived OpenAI Realtime client secret. The browser uses it to
 * open a WebRTC call directly with OpenAI, so audio never routes through this
 * server and the real API key never reaches the client.
 */
@Controller('realtime')
export class RealtimeController {
  constructor(
    private readonly config: ConfigService,
    private readonly logs: LoggingService,
    private readonly browsers: BrowserService,
  ) {}

  /**
   * Only issued for an active browser session (which is itself rate limited),
   * a few times per session, so the public URL can't be used to farm tokens.
   */
  @Post('token')
  async token(@Body() body: { sessionId?: string }) {
    const session = body?.sessionId
      ? this.browsers.find(body.sessionId)
      : undefined;
    if (!session) throw new ForbiddenException('Start a session first.');
    if (session.tokensIssued >= MAX_TOKENS_PER_SESSION) {
      this.logs.server('warn', 'realtime.token_limit', {
        sessionId: session.id,
      });
      throw new ForbiddenException(
        'Too many voice connections for this session. Please start a new one.',
      );
    }
    session.tokensIssued++;

    const apiKey = this.config.get<string>('OPENAI_API_KEY');
    if (!apiKey)
      throw new InternalServerErrorException(
        'OPENAI_API_KEY is not configured',
      );
    const model =
      this.config.get<string>('OPENAI_REALTIME_MODEL') ?? 'gpt-realtime';

    const res = await fetch(
      'https://api.openai.com/v1/realtime/client_secrets',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          // Only needed to open the call, which happens within seconds.
          expires_after: { anchor: 'created_at', seconds: 120 },
          session: {
            type: 'realtime',
            model,
            instructions: AGENT_INSTRUCTIONS,
            tools: TOOL_DEFINITIONS,
            tool_choice: 'auto',
            audio: {
              input: {
                // Transcripts are only for display and logs (the model hears
                // the audio itself), but reviewers see them on screen.
                transcription: TRANSCRIPTION,
                noise_reduction: { type: 'near_field' },
                // Semantic VAD waits for the user to finish their thought, and
                // still cancels the agent's speech as soon as they barge in.
                turn_detection: {
                  type: 'semantic_vad',
                  eagerness: 'medium',
                  interrupt_response: true,
                  create_response: true,
                },
              },
              output: {
                voice: this.config.get<string>('OPENAI_VOICE') ?? 'marin',
              },
            },
          },
        }),
      },
    );

    if (!res.ok) {
      const body = await res.text();
      this.logs.server('error', 'realtime.token_failed', {
        status: res.status,
        model,
        body,
      });
      throw new BadGatewayException(`OpenAI rejected the session: ${body}`);
    }
    const data = (await res.json()) as { value: string; expires_at: number };
    this.logs.server('info', 'realtime.token_issued', { model });
    // The browser re-sends the transcription settings with a language hint
    // when the agent switches language (session.update needs the full object).
    return {
      clientSecret: data.value,
      expiresAt: data.expires_at,
      model,
      transcription: TRANSCRIPTION,
    };
  }
}
