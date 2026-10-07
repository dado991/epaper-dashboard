import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';

const SESSION_SECRET = 'test-secret-at-least-32-characters-long';

function setupApp(): { app: FastifyInstance; cleanup: () => void } {
  const { db, cleanup } = createTestDb();
  const app = buildApp({ listener: 'admin', db, sessionSecret: SESSION_SECRET });
  return { app, cleanup };
}

/**
 * Helper: run setup + login and return the session cookie for subsequent
 * authenticated requests.
 */
async function authenticatedCookie(app: FastifyInstance): Promise<string> {
  await app.inject({
    method: 'POST',
    url: '/api/setup',
    payload: {
      username: 'admin',
      password: 'super-secret-password',
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
    },
  });

  const loginResponse = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username: 'admin', password: 'super-secret-password' },
  });

  const header = Array.isArray(loginResponse.headers['set-cookie'])
    ? loginResponse.headers['set-cookie'][0]
    : loginResponse.headers['set-cookie'];
  return header?.split(';')[0] ?? '';
}

describe('widget routes', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('CRUD: creates, reads, updates, and deletes a widget', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    const cookie = await authenticatedCookie(app);

    // Create
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/widgets',
      headers: { cookie },
      payload: {
        name: 'My Static Text',
        type: 'static_text',
        config: { text: 'Hello, world!' },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.name).toBe('My Static Text');
    expect(created.type).toBe('static_text');
    expect(created.config).toEqual({ text: 'Hello, world!' });
    expect(created.refreshIntervalMinutes).toBe(0);
    expect(created.lastFetchStatus).toBe('pending');

    // Read
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/widgets/${created.id}`,
      headers: { cookie },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().name).toBe('My Static Text');

    // List
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/widgets',
      headers: { cookie },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json()).toHaveLength(1);

    // Update
    const updateRes = await app.inject({
      method: 'PATCH',
      url: `/api/widgets/${created.id}`,
      headers: { cookie },
      payload: { name: 'Updated Text', config: { text: 'Updated!' } },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json().name).toBe('Updated Text');
    expect(updateRes.json().config).toEqual({ text: 'Updated!' });

    // Delete
    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/widgets/${created.id}`,
      headers: { cookie },
    });
    expect(deleteRes.statusCode).toBe(204);

    // Verify gone
    const gone = await app.inject({
      method: 'GET',
      url: `/api/widgets/${created.id}`,
      headers: { cookie },
    });
    expect(gone.statusCode).toBe(404);

    await app.close();
  });

  it('rejects an unknown widget type', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    const cookie = await authenticatedCookie(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/widgets',
      headers: { cookie },
      payload: { name: 'Bad', type: 'nonexistent_type', config: {} },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('Unknown widget type');

    await app.close();
  });

  it('lists registered widget types', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    const cookie = await authenticatedCookie(app);

    const res = await app.inject({
      method: 'GET',
      url: '/api/widgets/types',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const { types } = res.json();
    expect(types).toContain('static_text');
    expect(types).toContain('static_image');
    expect(types).toContain('datetime');
    expect(types).toContain('countdown');

    await app.close();
  });

  it('POST /api/widgets/:id/preview-data runs provider fetch and returns data', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    const cookie = await authenticatedCookie(app);

    // Create a countdown widget targeting a known future date
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/widgets',
      headers: { cookie },
      payload: {
        name: 'Countdown Widget',
        type: 'countdown',
        config: { targetDate: '2099-12-31T23:59:59Z', label: 'Far Future' },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const widget = createRes.json();

    // Preview the data
    const previewRes = await app.inject({
      method: 'POST',
      url: `/api/widgets/${widget.id}/preview-data`,
      headers: { cookie },
    });
    expect(previewRes.statusCode).toBe(200);
    const { data } = previewRes.json();
    expect(data.label).toBe('Far Future');
    expect(data.isPast).toBe(false);
    expect(data.remainingMs).toBeGreaterThan(0);
    expect(data.days).toBeGreaterThan(0);
    expect(data.targetDate).toBe('2099-12-31T23:59:59.000Z');

    await app.close();
  });

  it('preview-data returns 404 for a non-existent widget', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    const cookie = await authenticatedCookie(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/widgets/999/preview-data',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);

    await app.close();
  });

  it('preview-data works for a static_text widget', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    const cookie = await authenticatedCookie(app);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/widgets',
      headers: { cookie },
      payload: {
        name: 'Hello Widget',
        type: 'static_text',
        config: { text: 'Hello e-paper!' },
      },
    });
    const widget = createRes.json();

    const previewRes = await app.inject({
      method: 'POST',
      url: `/api/widgets/${widget.id}/preview-data`,
      headers: { cookie },
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.json().data).toEqual({ text: 'Hello e-paper!' });

    await app.close();
  });

  it('DELETE returns 409 when the widget is assigned to a dashboard and leaves it intact', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    const cookie = await authenticatedCookie(app);

    // Create a widget
    const widgetRes = await app.inject({
      method: 'POST',
      url: '/api/widgets',
      headers: { cookie },
      payload: { name: 'In-Use Widget', type: 'static_text', config: { text: 'Hi' } },
    });
    expect(widgetRes.statusCode).toBe(201);
    const widget = widgetRes.json();

    // Resolve the seeded built-in `single` layout id via the API.
    const layoutsRes = await app.inject({
      method: 'GET',
      url: '/api/layouts',
      headers: { cookie },
    });
    expect(layoutsRes.statusCode).toBe(200);
    const singleLayout = (layoutsRes.json() as Array<{ id: number; builtinKey: string | null }>).find(
      (l) => l.builtinKey === 'single',
    );

    // Create a dashboard
    const dashRes = await app.inject({
      method: 'POST',
      url: '/api/dashboards',
      headers: { cookie },
      payload: {
        name: 'Host Dashboard',
        layoutId: singleLayout!.id,
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorMode: 'monochrome',
      },
    });
    expect(dashRes.statusCode).toBe(201);
    const dashboard = dashRes.json();

    // Assign the widget to slot 0 of the dashboard
    const assignRes = await app.inject({
      method: 'PUT',
      url: `/api/dashboards/${dashboard.id}/widgets/0`,
      headers: { cookie },
      payload: { widgetId: widget.id },
    });
    expect(assignRes.statusCode).toBeLessThan(300);

    // Attempt to delete the in-use widget → 409 with a clear message + dashboardIds
    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/widgets/${widget.id}`,
      headers: { cookie },
    });
    expect(deleteRes.statusCode).toBe(409);
    const body = deleteRes.json();
    expect(body.error).toBe(
      'This widget is in use by one or more dashboards and cannot be deleted. Remove it from those dashboards first.',
    );
    expect(body.dashboardIds).toEqual([dashboard.id]);
    expect(body.error).not.toContain('Internal Server Error');

    // The widget must still exist (clean no-op on the in-use path)
    const stillThere = await app.inject({
      method: 'GET',
      url: `/api/widgets/${widget.id}`,
      headers: { cookie },
    });
    expect(stillThere.statusCode).toBe(200);

    await app.close();
  });

  it('DELETE returns 204 and removes a widget that is not on any dashboard', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    const cookie = await authenticatedCookie(app);

    const widgetRes = await app.inject({
      method: 'POST',
      url: '/api/widgets',
      headers: { cookie },
      payload: { name: 'Free Widget', type: 'static_text', config: { text: 'Bye' } },
    });
    const widget = widgetRes.json();

    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/widgets/${widget.id}`,
      headers: { cookie },
    });
    expect(deleteRes.statusCode).toBe(204);

    const gone = await app.inject({
      method: 'GET',
      url: `/api/widgets/${widget.id}`,
      headers: { cookie },
    });
    expect(gone.statusCode).toBe(404);

    await app.close();
  });

  it('POST /api/widgets/:id/refresh fetches and persists provider data', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    const cookie = await authenticatedCookie(app);

    // A countdown widget resolves without any external network call and has a
    // non-zero refresh interval, so it is refreshable.
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/widgets',
      headers: { cookie },
      payload: {
        name: 'Countdown Widget',
        type: 'countdown',
        config: { targetDate: '2099-12-31T23:59:59Z', label: 'Far Future' },
        refreshIntervalMinutes: 60,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const widget = createRes.json();
    // Not yet fetched.
    expect(widget.lastFetchedAt).toBeNull();

    const refreshRes = await app.inject({
      method: 'POST',
      url: `/api/widgets/${widget.id}/refresh`,
      headers: { cookie },
    });
    expect(refreshRes.statusCode).toBe(200);
    const refreshed = refreshRes.json();
    expect(refreshed.lastFetchStatus).toBe('ok');
    expect(refreshed.lastFetchedAt).toBeTruthy();
    // Data was persisted (countdown fetch returns the computed countdown).
    expect(refreshed.lastDataJson.label).toBe('Far Future');
    expect(refreshed.lastDataJson.isPast).toBe(false);

    // The persisted data is visible via a subsequent GET.
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/widgets/${widget.id}`,
      headers: { cookie },
    });
    expect(getRes.json().lastFetchStatus).toBe('ok');
    expect(getRes.json().lastDataJson.label).toBe('Far Future');

    await app.close();
  });

  it('refresh returns 404 for a non-existent widget', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    const cookie = await authenticatedCookie(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/widgets/999/refresh',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);

    await app.close();
  });

  it('refresh returns 409 for a static widget with no fetch interval', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;
    const cookie = await authenticatedCookie(app);

    // static_text is forced to a zero refresh interval — nothing to fetch.
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/widgets',
      headers: { cookie },
      payload: {
        name: 'Static',
        type: 'static_text',
        config: { text: 'Hello' },
      },
    });
    const widget = createRes.json();
    expect(widget.refreshIntervalMinutes).toBe(0);

    const res = await app.inject({
      method: 'POST',
      url: `/api/widgets/${widget.id}/refresh`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(409);

    await app.close();
  });

  it('refresh requires authentication', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;

    const res = await app.inject({ method: 'POST', url: '/api/widgets/1/refresh' });
    expect(res.statusCode).toBe(401);

    await app.close();
  });

  it('widget routes require authentication', async () => {
    const { app, cleanup: c } = setupApp();
    cleanup = c;

    // No session cookie → 401
    const res = await app.inject({ method: 'GET', url: '/api/widgets' });
    expect(res.statusCode).toBe(401);

    await app.close();
  });
});
