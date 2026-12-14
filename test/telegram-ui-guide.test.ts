import { describe, expect, it } from 'vitest';
import { TELEGRAM_UI_INDEX, telegramUiGuide } from '../src/telegram-ui-guide.js';

describe('telegramUiGuide', () => {
  it('returns the index when called without a topic', () => {
    expect(telegramUiGuide()).toBe(TELEGRAM_UI_INDEX);
    expect(telegramUiGuide()).toContain('details');
    expect(telegramUiGuide()).toContain('buttons');
  });

  it('returns a copy-pasteable guide for a known topic', () => {
    const guide = telegramUiGuide('details');
    expect(guide).toContain('<details><summary>');
    expect(guide).toContain('WHEN');
  });

  it('every topic guide exists for all indexed widgets', () => {
    for (const topic of [
      'details',
      'quote',
      'spoiler',
      'table',
      'checklist',
      'pullquote',
      'footnotes',
      'anchors',
      'math',
      'map',
      'time',
      'buttons',
      'media',
      'formatting',
    ]) {
      expect(telegramUiGuide(topic), topic).not.toContain('Unknown topic');
    }
  });

  it('points unknown topics back to the index', () => {
    expect(telegramUiGuide('nonexistent')).toContain('Unknown topic');
    expect(telegramUiGuide('nonexistent')).toContain('details');
  });

  it('documents verified platform gotchas, not wishful thinking', () => {
    // tg-time: format param required despite the docs claiming empty is valid,
    // and clients do not render it in rich messages yet — the fallback text
    // is what users see today.
    const time = telegramUiGuide('time');
    expect(time).toContain('format parameter is REQUIRED');
    expect(time).toContain('fallback');
    // buttons: callback_data renders but nothing routes the tap — forbidden.
    const buttons = telegramUiGuide('buttons');
    expect(buttons).toContain('NOT YET AVAILABLE');
    expect(buttons).toContain('callback_data');
  });
});
