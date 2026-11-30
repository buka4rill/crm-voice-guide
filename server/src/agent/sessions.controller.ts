import { Body, Controller, Delete, HttpCode, Param, Post } from '@nestjs/common';
import { BrowserService } from '../browser/browser.service';
import { EspoService } from '../crm/espo.service';
import { ToolRunnerService } from './tool-runner.service';

@Controller('sessions')
export class SessionsController {
  constructor(
    private readonly browsers: BrowserService,
    private readonly espo: EspoService,
    private readonly tools: ToolRunnerService,
  ) {}

  /** Starts a browser for this visitor, logged in and on the Opportunities board. */
  @Post()
  async create() {
    const session = await this.browsers.create();
    try {
      await this.espo.openOpportunities(session.page);
    } catch (e) {
      await this.browsers.close(session.id);
      throw e;
    }
    return { sessionId: session.id, liveViewUrl: session.liveViewUrl };
  }

  @Post(':id/tools/:name')
  @HttpCode(200)
  runTool(
    @Param('id') id: string,
    @Param('name') name: string,
    @Body() body: { args?: Record<string, unknown> },
  ) {
    return this.tools.run(id, name, body?.args ?? {});
  }

  @Delete(':id')
  @HttpCode(204)
  async close(@Param('id') id: string) {
    this.tools.forget(id);
    await this.browsers.close(id);
  }
}
