import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Page } from 'playwright-core';

export const STAGES = [
  'Prospecting',
  'Qualification',
  'Proposal',
  'Negotiation',
  'Closed Won',
  'Closed Lost',
] as const;
export type Stage = (typeof STAGES)[number];

export interface OpportunitySummary {
  id: string;
  name: string;
  stage: string | null;
}

export interface ScreenState {
  view:
    | 'login'
    | 'opportunity-list'
    | 'opportunity-detail'
    | 'opportunity-edit'
    | 'other';
  url: string;
  /** Text of a pop-up dialog covering the page, if any. */
  dialog?: string;
  opportunity?: {
    id: string;
    name: string;
    /** Stage currently shown. In edit mode this may be an unsaved value. */
    stage: string | null;
    account: string | null;
    amount: string | null;
    unsavedChanges: boolean;
  };
}

/** Thrown when the screen doesn't match what an action expected. */
export class CrmActionError extends Error {}

/**
 * UI-level automation of the EspoCRM demo. Every action is done through the
 * visible interface (no API shortcuts) and verified against the DOM afterwards,
 * so the agent never reports success it can't see on screen.
 */
@Injectable()
export class EspoService {
  private readonly baseUrl: string;
  /** Pause after highlighting, so a person watching can follow the cursor. */
  private readonly paceMs: number;
  /** Stage shown when the edit form was opened, to detect unsaved changes. */
  private readonly stageAtEditStart = new WeakMap<
    Page,
    { id: string; stage: string | null }
  >();

  private readonly logger = new Logger(EspoService.name);

  constructor(config: ConfigService) {
    this.baseUrl = (
      config.get<string>('ESPO_URL') ?? 'https://demo.us.espocrm.com'
    ).replace(/\/$/, '');
    this.paceMs = Number(config.get('ACTION_PACE_MS') ?? 450);
  }

  // ---------- navigation ----------

  async ensureLoggedIn(page: Page): Promise<void> {
    if (!page.url().startsWith(this.baseUrl)) {
      await page.goto(this.baseUrl, { waitUntil: 'domcontentloaded' });
    } else {
      // Fast path (one round trip): already logged in and the app is up.
      const loggedIn = await page
        .evaluate(
          () =>
            document.body?.classList.contains('has-navbar') &&
            !document.querySelector('#btn-login'),
        )
        .catch(() => false);
      if (loggedIn) return;
    }
    const loginBtn = page.locator('#btn-login');
    // Espo adds this class to <body> once the logged-in app shell renders.
    const appShell = page.locator('body.has-navbar');
    const ready = () =>
      loginBtn
        .or(appShell)
        .first()
        .waitFor({ state: 'attached', timeout: 5_000 })
        .then(() => true)
        .catch(() => false);
    if (!(await ready())) {
      // E.g. Espo's "not found" page drops the app shell. Reload to recover.
      await page.goto(`${this.baseUrl}/#Opportunity`, {
        waitUntil: 'domcontentloaded',
      });
      if (!(await ready())) {
        throw new CrmActionError(
          'The CRM did not load. It may be temporarily unavailable.',
        );
      }
    }
    if (await loginBtn.isVisible()) {
      // The public demo pre-selects "Administrator" and needs no password.
      await this.click(page, '#btn-login');
      await appShell.waitFor({ state: 'attached', timeout: 20_000 });
    }
  }

  async openOpportunities(page: Page): Promise<OpportunitySummary[]> {
    await this.ensureLoggedIn(page);
    await this.ensureFormClosed(page);
    // Decide from what's on screen, not the URL (see readScreen).
    const alreadyThere =
      (await this.readScreen(page)).view === 'opportunity-list';
    if (!alreadyThere) await this.goHash(page, '#Opportunity');

    // One round trip: wait (in the page) for the search box, return its value.
    // Espo may render the board from cache without a request, so we wait on
    // the DOM rather than the network.
    const remembered = await page.evaluate(async () => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const box = document.querySelector<HTMLInputElement>(
          'input[data-name="textFilter"]',
        );
        if (box && box.getBoundingClientRect().width > 0) return box.value;
        if (Date.now() > deadline) return null;
        await new Promise((r) => setTimeout(r, 100));
      }
    });
    if (remembered === null)
      throw new CrmActionError('The Opportunities board did not load.');

    // Espo remembers the last search, so clear it to show the whole board.
    if (remembered) {
      const box = page.locator('input[data-name="textFilter"]');
      await box.fill('');
      await this.afterListLoad(page, () => box.press('Enter'));
    }
    return this.readVisibleOpportunities(page, 15_000);
  }

  async searchOpportunities(
    page: Page,
    query: string,
  ): Promise<OpportunitySummary[]> {
    if (!(await this.isOnList(page))) await this.openOpportunities(page);
    const box = page.locator('input[data-name="textFilter"]');
    await this.highlight(page, 'input[data-name="textFilter"]');
    // Espo's text filter matches from the start of the name; a leading % makes
    // it a "contains" search, so "tablets" also finds "15 Tablets Purchase".
    const term = query.startsWith('%') ? query : `%${query}`;
    await box.fill(term);
    await this.afterListLoad(page, () => box.press('Enter'));
    const results = await this.readVisibleOpportunities(page);
    if (results.length > 0) return results;
    // Seen live: a search reported 0 results that a later identical search
    // found. Give the board a moment to render before saying "nothing found".
    const retried = await this.readVisibleOpportunities(page, 2_000);
    this.logger.warn(
      `Search "${query}" showed 0 results at first; ${retried.length} after waiting up to 2s`,
    );
    return retried;
  }

  async openOpportunity(page: Page, idOrName: string): Promise<ScreenState> {
    await this.ensureLoggedIn(page);
    await this.ensureFormClosed(page);
    const id = await this.resolveOpportunityId(page, idOrName.trim());

    const cardSelector = `a.link[data-id="${id}"]`;
    const viewHash = `#Opportunity/view/${id}`;
    if (
      await page
        .locator(cardSelector)
        .first()
        .isVisible()
        .catch(() => false)
    ) {
      // Click the card like a user would; if the click doesn't navigate
      // (e.g. it landed on an overlapping element), go there directly.
      await this.click(page, cardSelector);
      const navigated = await page
        .waitForURL((u) => u.hash === viewHash, { timeout: 4_000 })
        .then(() => true)
        .catch(() => false);
      if (!navigated) {
        this.logger.warn(
          `Card click for ${id} did not open the record within 4s (now at ${new URL(page.url()).hash}); navigating directly`,
        );
        await this.goHash(page, viewHash);
      }
    } else {
      await this.goHash(page, viewHash);
    }
    await page
      .locator('.record .field[data-name="stage"]')
      .first()
      .waitFor({ timeout: 8_000 })
      .catch(async () => {
        // Don't leave the browser on an error page for the next action.
        await page
          .goto(`${this.baseUrl}/#Opportunity`, {
            waitUntil: 'domcontentloaded',
          })
          .catch(() => undefined);
        throw new CrmActionError(
          `Opportunity ${id} didn't open; it may have been deleted. Search for it again and use an id from the results.`,
        );
      });
    const state = await this.readScreen(page);
    if (state.opportunity?.id !== id) {
      throw new CrmActionError(
        `Expected to open opportunity ${id} but the screen shows ${state.url}`,
      );
    }
    return state;
  }

  /**
   * The model sometimes passes a deal name (or a mangled id) instead of an id
   * from search results. Espo ids are 17 hex chars; anything else is treated
   * as a name and resolved by searching, so a slip doesn't become dead air.
   */
  private async resolveOpportunityId(
    page: Page,
    idOrName: string,
  ): Promise<string> {
    if (/^[a-f0-9]{17}$/i.test(idOrName)) return idOrName;
    const matches = await this.searchOpportunities(page, idOrName);
    const exact = matches.filter(
      (m) => m.name.toLowerCase() === idOrName.toLowerCase(),
    );
    const pick = exact.length === 1 ? exact : matches;
    if (pick.length === 1) return pick[0].id;
    throw new CrmActionError(
      pick.length === 0
        ? `"${idOrName}" is not an opportunity id and no opportunity matches that name.`
        : `"${idOrName}" is not an id and matches ${pick.length} opportunities: ${pick
            .slice(0, 5)
            .map((m) => `${m.name} (id ${m.id})`)
            .join('; ')}. Ask the user which one, then pass its id.`,
    );
  }

  // ---------- editing ----------

  async startEdit(page: Page): Promise<ScreenState> {
    const state = await this.readScreen(page);
    if (state.view === 'opportunity-edit') return state;
    await this.clickEdit(page, state);
    await page
      .locator('.field[data-name="stage"] .selectize-input')
      .waitFor({ timeout: 10_000 });
    return this.readScreen(page);
  }

  /** Remembers the current stage (for unsaved-change detection) and clicks Edit. */
  private async clickEdit(page: Page, state: ScreenState) {
    if (state.view !== 'opportunity-detail') {
      throw new CrmActionError('Open an opportunity before editing it.');
    }
    this.stageAtEditStart.set(page, {
      id: state.opportunity!.id,
      stage: state.opportunity!.stage,
    });
    await this.click(
      page,
      '.detail-button-container button[data-action="edit"]',
    );
  }

  /** Picks a stage in the edit form. Does NOT save. */
  async setStage(page: Page, stage: Stage): Promise<ScreenState> {
    await this.dismissLeaveDialog(page);
    const state = await this.readScreen(page);
    if (state.view === 'opportunity-detail') {
      await this.clickEdit(page, state);
    } else if (state.view !== 'opportunity-edit') {
      throw new CrmActionError(
        'Open an opportunity before changing its stage.',
      );
    }
    // click() waits for each element, so the edit form and the dropdown
    // option are both awaited as part of the click.
    await this.click(page, '.field[data-name="stage"] .selectize-input');
    await this.click(
      page,
      `.field[data-name="stage"] .selectize-dropdown-content .option[data-value="${stage}"]`,
      5_000,
    );

    const after = await this.readScreen(page);
    if (after.opportunity?.stage !== stage) {
      throw new CrmActionError(
        `Tried to select "${stage}" but the form shows "${after.opportunity?.stage}".`,
      );
    }
    return after;
  }

  /** Clicks Save and confirms the saved detail view shows the expected stage. */
  async save(page: Page): Promise<ScreenState> {
    await this.dismissLeaveDialog(page);
    const before = await this.readScreen(page);
    if (before.view !== 'opportunity-edit') {
      throw new CrmActionError('There is no open edit form to save.');
    }
    const expectedStage = before.opportunity?.stage;
    await this.click(
      page,
      '.detail-button-container button[data-action="save"]',
    );

    // Back in detail mode once the Edit button is visible again.
    await page
      .locator('.detail-button-container button[data-action="edit"]')
      .waitFor({ state: 'visible', timeout: 15_000 })
      .catch(async () => {
        const msg = await page
          .locator('.validation-popover, .alert-danger, #notification .alert')
          .first()
          .innerText()
          .catch(() => '');
        throw new CrmActionError(
          `Save did not complete${msg ? `: ${msg.trim()}` : ''}.`,
        );
      });

    const after = await this.readScreen(page);
    if (after.opportunity?.stage !== expectedStage) {
      throw new CrmActionError(
        `Saved, but the record shows stage "${after.opportunity?.stage}" instead of "${expectedStage}".`,
      );
    }
    return after;
  }

  async cancelEdit(page: Page): Promise<ScreenState> {
    // A "leave the form?" dialog may be covering the form; close it first.
    await this.dismissLeaveDialog(page);
    const state = await this.readScreen(page);
    if (state.view !== 'opportunity-edit') return state;
    await this.click(
      page,
      '.detail-button-container button[data-action="cancelEdit"]',
    );
    // Espo may ask to confirm discarding changes.
    const confirmSelector =
      '.modal.dialog-confirm.in button[data-name="confirm"]';
    if (
      await page
        .locator(confirmSelector)
        .isVisible()
        .catch(() => false)
    ) {
      await this.click(page, confirmSelector);
    }
    await page
      .locator('.detail-button-container button[data-action="edit"]')
      .waitFor({ state: 'visible' });
    return this.readScreen(page);
  }

  // ---------- reading ----------

  /**
   * Reads the current view in ONE in-page call. With a remote browser each
   * round trip costs ~100-200 ms, and this runs several times per tool.
   */
  async readScreen(page: Page): Promise<ScreenState> {
    const url = page.url();
    const hash = new URL(url).hash;
    const m = hash.match(/^#Opportunity\/(view|edit)\/([A-Za-z0-9]+)/);

    const dom = await page.evaluate(() => {
      const visible = (sel: string) => {
        const el = document.querySelector<HTMLElement>(sel);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const text = (sel: string) =>
        (document.querySelector(sel) as HTMLElement | null)?.innerText.trim() ||
        null;
      const editing = visible(
        '.detail-button-container button[data-action="save"]',
      );
      const dialog = document.querySelector<HTMLElement>('.modal.in');
      return {
        login: visible('#btn-login'),
        editing,
        dialog: dialog
          ? dialog.innerText.replace(/\s+/g, ' ').trim().slice(0, 200)
          : null,
        // Espo sets the tab title to the record name on detail/edit views.
        name: document.title.trim() || null,
        stage: editing
          ? (document
              .querySelector('.field[data-name="stage"] .selectize-input .item')
              ?.getAttribute('data-value') ?? null)
          : text('.record .field[data-name="stage"]'),
        account: text('.record .field[data-name="account"]'),
        amount: editing ? null : text('.record .field[data-name="amount"]'),
      };
    });

    if (dom.login) return { view: 'login', url };
    const dialog = dom.dialog ? { dialog: dom.dialog } : {};
    const original = this.stageAtEditStart.get(page);

    // Trust the screen over the URL: when Espo asks "leave the form?", the
    // hash has already changed to the target while the edit form is still
    // what the user sees.
    const id = m?.[2] ?? (dom.editing ? original?.id : undefined);
    if (!id) {
      return {
        view: /^#Opportunity\/?(\?.*)?$/.test(hash)
          ? 'opportunity-list'
          : 'other',
        url,
        ...dialog,
      };
    }
    const editing = dom.editing;
    const opp = dom;

    const unsavedChanges =
      editing &&
      original !== undefined &&
      original.id === id &&
      original.stage !== opp.stage;

    return {
      view: editing ? 'opportunity-edit' : 'opportunity-detail',
      url,
      ...dialog,
      opportunity: {
        id,
        name: opp.name ?? id,
        stage: opp.stage,
        account: opp.account,
        amount: opp.amount,
        unsavedChanges,
      },
    };
  }

  /**
   * Reads the opportunity cards/rows on screen. With `waitMs` > 0, polls in
   * the page until at least one appears or the time is up (one round trip).
   */
  private async readVisibleOpportunities(
    page: Page,
    waitMs = 0,
  ): Promise<OpportunitySummary[]> {
    return page.evaluate(async (wait) => {
      const read = () => {
        const seen = new Map<
          string,
          { id: string; name: string; stage: string | null }
        >();
        document
          .querySelectorAll<HTMLAnchorElement>(
            'a.link[href^="#Opportunity/view/"]',
          )
          .forEach((a) => {
            const id = a.dataset.id;
            if (!id || seen.has(id)) return;
            const column = a.closest<HTMLElement>('.group-column-list');
            const row = a.closest('tr');
            const stage =
              column?.dataset.name ??
              (
                row?.querySelector(
                  'td[data-name="stage"]',
                ) as HTMLElement | null
              )?.innerText.trim() ??
              null;
            seen.set(id, { id, name: a.title || a.innerText.trim(), stage });
          });
        return [...seen.values()].slice(0, 25);
      };
      const deadline = Date.now() + wait;
      for (;;) {
        const cards = read();
        if (cards.length > 0 || Date.now() >= deadline) return cards;
        await new Promise((r) => setTimeout(r, 100));
      }
    }, waitMs);
  }

  // ---------- helpers ----------

  private async isOnList(page: Page) {
    return (await this.readScreen(page)).view === 'opportunity-list';
  }

  private async goHash(page: Page, hash: string) {
    await this.ensureFormClosed(page);
    // Callers wait for the specific element they need; Espo polls in the
    // background, so "network idle" would only add seconds of dead air.
    await page.evaluate((h) => (window.location.hash = h), hash);
    // Safety net: if Espo still asks "leave the form?", stay on the form and
    // report it rather than silently getting stuck behind the dialog.
    const asked = await page.evaluate(async () => {
      for (let i = 0; i < 6; i++) {
        if (document.querySelector('.modal.dialog-confirm.in')) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    });
    if (asked) {
      await this.dismissLeaveDialog(page);
      throw new CrmActionError(
        'The edit form has unsaved changes, so the CRM asked whether to leave it. Ask the user whether to save (save_record) or discard (cancel_edit) first.',
      );
    }
  }

  /**
   * Before navigating away from a record: an edit form without changes is
   * closed; one WITH unsaved changes stops the action so the agent asks the
   * user (never discard someone's change silently).
   */
  private async ensureFormClosed(page: Page) {
    await this.dismissLeaveDialog(page);
    const state = await this.readScreen(page);
    if (state.view !== 'opportunity-edit') return;
    if (state.opportunity?.unsavedChanges) {
      const before = this.stageAtEditStart.get(page)?.stage;
      throw new CrmActionError(
        `"${state.opportunity.name}" is still open with an unsaved stage change (${before} -> ${state.opportunity.stage}). ` +
          'Ask the user whether to save it (save_record) or discard it (cancel_edit) before going anywhere else.',
      );
    }
    await this.cancelEdit(page);
  }

  /**
   * Espo's "Are you sure you want to leave the form?" dialog: click Cancel,
   * which keeps the form and restores the URL. Returns true if one was open.
   */
  private async dismissLeaveDialog(page: Page): Promise<boolean> {
    const open = await page
      .evaluate(
        () =>
          !!document.querySelector(
            '.modal.dialog-confirm.in button[data-name="cancel"]',
          ),
      )
      .catch(() => false);
    if (!open) return false;
    await this.click(
      page,
      '.modal.dialog-confirm.in button[data-name="cancel"]',
      3_000,
    );
    await page
      .waitForFunction(
        () => !document.querySelector('.modal.dialog-confirm.in'),
        null,
        { timeout: 3_000 },
      )
      .catch(() => undefined);
    return true;
  }

  /**
   * Runs an action that triggers an Opportunity list fetch, and resolves once
   * that response has arrived and Espo has rendered it.
   */
  private async afterListLoad(page: Page, action: () => Promise<unknown>) {
    const response = page
      // The board view loads through the Kanban endpoint, the list view directly.
      .waitForResponse(
        (r) => /\/api\/v1\/(Kanban\/)?Opportunity\?/.test(r.url()),
        { timeout: 10_000 },
      )
      .catch(() => undefined);
    await action();
    await response;
    await page.waitForTimeout(150);
  }

  /**
   * Highlights the first visible element matching `selector`, pauses so a
   * viewer can follow, then clicks its centre with the real mouse.
   *
   * Deliberately avoids Locator.click(): with a remote (Browserbase) browser,
   * its scroll + actionability checks cost ~10 round trips (~5 s per click).
   * This does the finding, scrolling and highlighting in a single in-page call.
   */
  private async click(page: Page, selector: string, timeout = 10_000) {
    const point = await this.highlight(page, selector, timeout);
    await page.mouse.click(point.x, point.y);
  }

  /** Scrolls to and outlines the element the agent is about to use. */
  private async highlight(page: Page, selector: string, timeout = 10_000) {
    // One round trip: the page itself polls for the element, then scrolls to
    // it, outlines it and returns where to click. (waitForFunction would need
    // two more round trips to fetch and release the result handle.)
    const point = await page.evaluate(
      async ({ sel, timeout }) => {
        const deadline = Date.now() + timeout;
        for (;;) {
          const el = [...document.querySelectorAll<HTMLElement>(sel)].find(
            (e) => {
              const r = e.getBoundingClientRect();
              return (
                r.width > 0 &&
                r.height > 0 &&
                getComputedStyle(e).visibility !== 'hidden'
              );
            },
          );
          if (el) {
            el.scrollIntoView({
              block: 'center',
              inline: 'nearest',
              behavior: 'instant',
            });
            const prev = el.style.outline;
            el.style.outline = '3px solid #7c5cff';
            el.style.outlineOffset = '2px';
            setTimeout(() => (el.style.outline = prev), 1200);
            // A link that wraps onto two lines has a bounding box whose centre
            // can fall between the text fragments; aim at the first line box.
            const r = el.getClientRects()[0] ?? el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          }
          if (Date.now() > deadline) return null;
          await new Promise((res) => setTimeout(res, 100));
        }
      },
      { sel: selector, timeout },
    );
    if (!point)
      throw new CrmActionError(`Couldn't find "${selector}" on screen.`);
    await new Promise((r) => setTimeout(r, this.paceMs));
    return point;
  }
}
