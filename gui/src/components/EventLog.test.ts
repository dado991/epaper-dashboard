import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import EventLog from './EventLog.vue';
import { formatEventLine } from '../composables/useEventLog';
import type { TraceEvent } from '../api';

/**
 * Component tests for the presentational EventLog panel.
 *
 * EventLog renders each TraceEvent through formatEventLine (one line per
 * event), shows an empty-state when there are no events and it is not loading,
 * and applies terminal styling via its scoped .event-log class. Because scoped
 * CSS is not reliably computed in jsdom, styling is asserted through the class
 * hook and the component's <style> intent rather than getComputedStyle.
 *
 * Requirements: 9.7, 10.5, 11.1
 */

function makeEvent(overrides: Partial<TraceEvent> = {}): TraceEvent {
  return {
    id: 1,
    eventType: 'render',
    createdAt: '2024-01-02T03:04:05.000Z',
    description: 'rendered dashboard',
    deviceId: null,
    dashboardId: null,
    widgetId: null,
    ...overrides,
  };
}

function get(wrapper: VueWrapper, testId: string) {
  return wrapper.get(`[data-testid="${testId}"]`);
}

describe('EventLog', () => {
  it('renders one line per event in the <datetime> [eventType] description format', () => {
    const events: TraceEvent[] = [
      makeEvent({ id: 1, eventType: 'render', description: 'rendered dashboard' }),
      makeEvent({ id: 2, eventType: 'error', description: 'render failed' }),
    ];

    const wrapper = mount(EventLog, { props: { events } });

    const lines = wrapper.findAll('.event-log-line');
    expect(lines).toHaveLength(events.length);

    for (const [i, event] of events.entries()) {
      const expected = formatEventLine(event);
      expect(lines[i]!.text()).toBe(expected);
      expect(lines[i]!.text()).toContain(`[${event.eventType}]`);
      expect(lines[i]!.text()).toContain(event.description);
    }

    // No empty-state / loading indicator while events are present.
    expect(wrapper.find('[data-testid="event-log-empty"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="event-log-loading"]').exists()).toBe(false);
  });

  it('shows the empty-state with emptyText when there are no events and not loading', () => {
    const wrapper = mount(EventLog, {
      props: { events: [], loading: false, emptyText: 'Nothing tracked yet.' },
    });

    const empty = get(wrapper, 'event-log-empty');
    expect(empty.exists()).toBe(true);
    expect(empty.text()).toBe('Nothing tracked yet.');

    expect(wrapper.findAll('.event-log-line')).toHaveLength(0);
    expect(wrapper.find('[data-testid="event-log-loading"]').exists()).toBe(false);
  });

  it('falls back to the default emptyText when none is provided', () => {
    const wrapper = mount(EventLog, { props: { events: [], loading: false } });
    expect(get(wrapper, 'event-log-empty').text()).toBe('No events.');
  });

  it('shows the loading indicator instead of the empty-state while loading', () => {
    const wrapper = mount(EventLog, { props: { events: [], loading: true } });

    expect(get(wrapper, 'event-log-loading').exists()).toBe(true);
    expect(wrapper.find('[data-testid="event-log-empty"]').exists()).toBe(false);
  });

  it('applies terminal styling via the event-log root (monospace, small font)', () => {
    const wrapper = mount(EventLog, { props: { events: [makeEvent()] } });

    // Root panel exists and carries the terminal-styling class hook. The lines
    // are rendered inside it, confirming the styled panel wraps the content.
    const root = get(wrapper, 'event-log');
    expect(root.exists()).toBe(true);
    expect(root.classes()).toContain('event-log');
    expect(root.findAll('.event-log-line')).toHaveLength(1);

    // Scoped CSS is not computed by getComputedStyle in jsdom, so assert the
    // styling intent from the component's own <style> block: a small monospace
    // terminal font on the .event-log panel.
    const sfcSource = readFileSync(
      path.resolve(process.cwd(), 'src/components/EventLog.vue'),
      'utf8',
    );
    expect(sfcSource).toMatch(/font-family:[^;]*monospace/);
    expect(sfcSource).toMatch(/font-size:\s*0\.75rem/);
  });

  it('renders the icon-only refresh button and emits "refresh" on click when showRefresh is true', async () => {
    const wrapper = mount(EventLog, { props: { events: [], showRefresh: true } });

    const button = get(wrapper, 'event-log-refresh');
    expect(button.exists()).toBe(true);
    // Icon-only: the button is discoverable via aria-label/title rather than
    // a visible "Refresh" text label, and shows the circular-arrow glyph.
    expect(button.attributes('aria-label')).toBe('Refresh');
    expect(button.attributes('title')).toBe('Refresh');
    expect(button.text()).toContain('↻');

    await button.trigger('click');
    expect(wrapper.emitted('refresh')).toBeTruthy();
    expect(wrapper.emitted('refresh')).toHaveLength(1);
  });

  it('renders the title and subtitle in the header when provided with showRefresh', () => {
    const wrapper = mount(EventLog, {
      props: {
        events: [],
        showRefresh: true,
        title: 'Recent events',
        subtitle: 'Trace events scoped to this device.',
      },
    });

    const header = wrapper.find('.event-log-header');
    expect(header.exists()).toBe(true);
    expect(header.find('.event-log-title').text()).toBe('Recent events');
    expect(header.find('.event-log-subtitle').text()).toBe('Trace events scoped to this device.');
    // The refresh button still lives in the same header row.
    expect(header.find('[data-testid="event-log-refresh"]').exists()).toBe(true);
  });

  it('does not render the refresh button when showRefresh is omitted (default)', () => {
    const wrapper = mount(EventLog, { props: { events: [] } });
    expect(wrapper.find('[data-testid="event-log-refresh"]').exists()).toBe(false);
  });

  it('disables the refresh button while loading', () => {
    const wrapper = mount(EventLog, {
      props: { events: [], showRefresh: true, loading: true },
    });
    const button = get(wrapper, 'event-log-refresh');
    expect(button.attributes('disabled')).toBeDefined();
    // While loading the accessible label reflects the in-flight state.
    expect(button.attributes('aria-label')).toBe('Refreshing');
  });
});
