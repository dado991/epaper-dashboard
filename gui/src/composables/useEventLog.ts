import { ref, watch, type Ref } from 'vue';
import { listEvents, type EventQuery, type TraceEvent } from '../api';

/**
 * Renders a Trace_Event's createdAt ISO string as an ISO-style local datetime
 * `YYYY-MM-DD HH:mm:ss` (24-hour clock, seconds included). Derived from the
 * Date's LOCAL components so it reflects the viewer's local time. The format is
 * locale-independent, so the optional `locale` argument is accepted for
 * signature compatibility but unused. Pure/deterministic and tolerant of bad
 * input (returns the original string when the date can't be parsed).
 */
export function formatDatetime(iso: string, _locale?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso; // tolerate bad input
  const pad = (n: number, len = 2): string => String(n).padStart(len, '0');
  return (
    `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/**
 * Pure, testable formatter producing exactly
 * `${datetime} [${eventType}] ${description}` (Req 11.1–11.3): the ISO-style
 * `YYYY-MM-DD HH:mm:ss` creation timestamp first, then the bracketed event
 * type, then the description.
 */
export function formatEventLine(e: TraceEvent, locale?: string): string {
  return `${formatDatetime(e.createdAt, locale)} [${e.eventType}] ${e.description}`;
}

export interface UseEventLog {
  events: Ref<TraceEvent[]>;
  loading: Ref<boolean>;
  error: Ref<unknown>;
  reload: () => Promise<void>;
}

/**
 * Shared reactive logic for fetching trace events for a given query.
 * Fetches immediately and refetches whenever the query changes.
 */
export function useEventLog(query: Ref<EventQuery>): UseEventLog {
  const events = ref<TraceEvent[]>([]);
  const loading = ref(false);
  const error = ref<unknown>(null);

  async function reload(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      events.value = await listEvents(query.value);
    } catch (err) {
      error.value = err;
      events.value = [];
    } finally {
      loading.value = false;
    }
  }

  watch(query, reload, { deep: true, immediate: true });

  return { events, loading, error, reload };
}
