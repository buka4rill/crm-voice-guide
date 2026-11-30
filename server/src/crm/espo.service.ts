import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Locator, Page } from 'playwright-core';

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
  view: 'login' | 'opportunity-list' | 'opportunity-detail' | 'opportunity-edit' | 'other';
  url: string;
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
  private readonly stageAtEditStart = new WeakMap<Page, { id: string; stage: string | null }>();

  constructor(config: ConfigService) {
    this.baseUrl = (config.get<string>('ESPO_URL') ?? 'https://demo.us.espocrm.com').replace(/\/$/, '');
    this.paceMs = Number(config.get('ACTION_PACE_MS') ?? 450);
  }

  // ---------- navigation ----------

  async ensureLoggedIn(page: Page): Promise<void> {
    if (!page.url().startsWith(this.baseUrl)) {
      await page.goto(this.baseUrl, { waitUntil: 'domcontentloaded' });
    }
    const loginBtn = page.locator('#btn-login');
    // Espo adds this class to <body> once the logged-in app shell renders.
    const appShell = page.locator('body.has-navbar');
    await loginBtn.or(appShell).first().waitFor({ state: 'attached', timeout: 20_000 });
    if (await loginBtn.isVisible()) {
      // The public demo pre-selects "Administrator" and needs no password.
      await this.click(loginBtn);
      await appShell.waitFor({ state: 'attached', timeout: 20_000 });
    }
  }

  async openOpportunities(page: Page): Promise<OpportunitySummary[]> {
    await this.ensureLoggedIn(page);
    await this.goHash(page, '#Opportunity');
    await this.waitForList(page);
    return this.readVisibleOpportunities(page);
  }

  async searchOpportunities(page: Page, query: string): Promise<OpportunitySummary[]> {
    if (!(await this.isOnList(page))) await this.openOpportunities(page);
    const box = page.locator('input[data-name="textFilter"]');
    await this.highlight(box);
    await box.fill('');
    // Espo's text filter matches from the start of the name; a leading % makes
    // it a "contains" search, so "tablets" also finds "15 Tablets Purchase".
    const term = query.startsWith('%') ? query : `%${query}`;
    await box.pressSequentially(term, { delay: 35 });
    await box.press('Enter');
    // Espo re-renders the list after the search request completes.
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await page.waitForTimeout(400);
    return this.readVisibleOpportunities(page);
  }

  async openOpportunity(page: Page, id: string): Promise<ScreenState> {
    await this.ensureLoggedIn(page);
    const cardLink = page.locator(`a.link[data-id="${id}"]`).first();
    if (await cardLink.isVisible().catch(() => false)) {
      await this.click(cardLink);
    } else {
      await this.goHash(page, `#Opportunity/view/${id}`);
    }
    await page.locator('.record .field[data-name="stage"]').first().waitFor({ timeout: 15_000 });
    const state = await this.readScreen(page);
    if (state.opportunity?.id !== id) {
      throw new CrmActionError(`Expected to open opportunity ${id} but the screen shows ${state.url}`);
    }
    return state;
  }

  // ---------- editing ----------

  async startEdit(page: Page): Promise<ScreenState> {
    const state = await this.readScreen(page);
    if (state.view === 'opportunity-edit') return state;
    if (state.view !== 'opportunity-detail') {
      throw new CrmActionError('Open an opportunity before editing it.');
    }
    this.stageAtEditStart.set(page, {
      id: state.opportunity!.id,
      stage: state.opportunity!.stage,
    });
    await this.click(page.locator('.detail-button-container button[data-action="edit"]'));
    await page.locator('.field[data-name="stage"] .selectize-input').waitFor({ timeout: 10_000 });
    return this.readScreen(page);
  }

  /** Picks a stage in the edit form. Does NOT save. */
  async setStage(page: Page, stage: Stage): Promise<ScreenState> {
    let state = await this.readScreen(page);
    if (state.view === 'opportunity-detail') state = await this.startEdit(page);
    if (state.view !== 'opportunity-edit') {
      throw new CrmActionError('Open an opportunity before changing its stage.');
    }
    await this.click(page.locator('.field[data-name="stage"] .selectize-input'));
    const option = page.locator(
      `.field[data-name="stage"] .selectize-dropdown-content .option[data-value="${stage}"]`,
    );
    await option.waitFor({ state: 'visible', timeout: 5_000 });
    await this.click(option);

    const selected = await page
      .locator('.field[data-name="stage"] .selectize-input .item')
      .getAttribute('data-value');
    if (selected !== stage) {
      throw new CrmActionError(`Tried to select "${stage}" but the form shows "${selected}".`);
    }
    return this.readScreen(page);
  }

  /** Clicks Save and confirms the saved detail view shows the expected stage. */
  async save(page: Page): Promise<ScreenState> {
    const before = await this.readScreen(page);
    if (before.view !== 'opportunity-edit') {
      throw new CrmActionError('There is no open edit form to save.');
    }
    const expectedStage = before.opportunity?.stage;
    await this.click(page.locator('.detail-button-container button[data-action="save"]'));

    // Back in detail mode once the Edit button is visible again.
    await page
      .locator('.detail-button-container button[data-action="edit"]')
      .waitFor({ state: 'visible', timeout: 15_000 })
      .catch(async () => {
        const msg = await page.locator('.validation-popover, .alert-danger, #notification .alert').first().innerText().catch(() => '');
        throw new CrmActionError(`Save did not complete${msg ? `: ${msg.trim()}` : ''}.`);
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
    const state = await this.readScreen(page);
    if (state.view !== 'opportunity-edit') return state;
    await this.click(page.locator('.detail-button-container button[data-action="cancelEdit"]'));
    // Espo may ask to confirm discarding changes.
    const confirm = page.locator('.modal-footer button[data-name="confirm"]');
    if (await confirm.isVisible({ timeout: 1_000 }).catch(() => false)) await confirm.click();
    await page.locator('.detail-button-container button[data-action="edit"]').waitFor({ state: 'visible' });
    return this.readScreen(page);
  }

  // ---------- reading ----------

  async readScreen(page: Page): Promise<ScreenState> {
    const url = page.url();
    if (await page.locator('#btn-login').isVisible().catch(() => false)) {
      return { view: 'login', url };
    }
    const hash = new URL(url).hash;
    const m = hash.match(/^#Opportunity\/(view|edit)\/([A-Za-z0-9]+)/);
    if (!m) {
      return { view: /^#Opportunity\/?(\?.*)?$/.test(hash) ? 'opportunity-list' : 'other', url };
    }

    const editing = await page
      .locator('.detail-button-container button[data-action="save"]')
      .isVisible()
      .catch(() => false);

    const opp = await page.evaluate((isEdit) => {
      const text = (sel: string) =>
        (document.querySelector(sel) as HTMLElement | null)?.innerText.trim() || null;
      // Espo sets the tab title to the record name on detail/edit views.
      const name = document.title.trim() || null;
      const stage = isEdit
        ? document.querySelector('.field[data-name="stage"] .selectize-input .item')?.getAttribute('data-value') ?? null
        : text('.record .field[data-name="stage"]');
      return {
        name,
        stage,
        account: text('.record .field[data-name="account"]'),
        amount: isEdit ? null : text('.record .field[data-name="amount"]'),
      };
    }, editing);

    const original = this.stageAtEditStart.get(page);
    const unsavedChanges =
      editing && original !== undefined && original.id === m[2] && original.stage !== opp.stage;

    return {
      view: editing ? 'opportunity-edit' : 'opportunity-detail',
      url,
      opportunity: {
        id: m[2],
        name: opp.name ?? m[2],
        stage: opp.stage,
        account: opp.account,
        amount: opp.amount,
        unsavedChanges,
      },
    };
  }

  private async readVisibleOpportunities(page: Page): Promise<OpportunitySummary[]> {
    return page.evaluate(() => {
      const seen = new Map<string, { id: string; name: string; stage: string | null }>();
      document.querySelectorAll<HTMLAnchorElement>('a.link[href^="#Opportunity/view/"]').forEach((a) => {
        const id = a.dataset.id;
        if (!id || seen.has(id)) return;
        const column = a.closest<HTMLElement>('.group-column-list');
        const row = a.closest('tr');
        const stage =
          column?.dataset.name ??
          (row?.querySelector('td[data-name="stage"]') as HTMLElement | null)?.innerText.trim() ??
          null;
        seen.set(id, { id, name: a.title || a.innerText.trim(), stage });
      });
      return [...seen.values()].slice(0, 25);
    });
  }

  // ---------- helpers ----------

  private async isOnList(page: Page) {
    return (await this.readScreen(page)).view === 'opportunity-list';
  }

  private async waitForList(page: Page) {
    await page
      .locator('th.group-header, table.table tr[data-id]')
      .first()
      .waitFor({ timeout: 15_000 });
  }

  private async goHash(page: Page, hash: string) {
    await page.evaluate((h) => (window.location.hash = h), hash);
    await page.waitForLoadState('networkidle').catch(() => undefined);
  }

  private async click(locator: Locator) {
    await locator.scrollIntoViewIfNeeded();
    await this.highlight(locator);
    await locator.click();
  }

  /** Draws a brief outline around the element the agent is about to use. */
  private async highlight(locator: Locator) {
    await locator
      .evaluate((el: HTMLElement) => {
        const prev = el.style.outline;
        el.style.outline = '3px solid #7c5cff';
        el.style.outlineOffset = '2px';
        setTimeout(() => (el.style.outline = prev), 1200);
      })
      .catch(() => undefined);
    await locator.page().waitForTimeout(this.paceMs);
  }
}
