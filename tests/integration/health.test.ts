import { describe, expect, it } from 'vitest';
import { composeExec } from './composeHarness.js';

/**
 * Runs a small Node one-liner inside a running compose service container that
 * fetches `url` and prints `<status>|<body>` to stdout.
 */
async function fetchFrom(service: string, url: string): Promise<{ status: number; body: string }> {
  const script = `const r=await fetch('${url}');const t=await r.text();process.stdout.write(r.status+'|'+t);`;
  const output = await composeExec(service, `node -e "${script.replace(/"/g, '\\"')}"`);
  const separatorIndex = output.indexOf('|');
  const status = Number.parseInt(output.slice(0, separatorIndex), 10);
  const body = output.slice(separatorIndex + 1);
  return { status, body };
}

describe('compose network health checks', () => {
  it('backend admin listener responds healthy from within the compose network', async () => {
    const { status, body } = await fetchFrom('backend', 'http://127.0.0.1:8080/health');
    expect(status).toBe(200);
    const parsed = JSON.parse(body) as { status: string; listener: string };
    expect(parsed.status).toBe('ok');
    expect(parsed.listener).toBe('admin');
  });

  it('backend image listener responds healthy from within the compose network', async () => {
    const { status, body } = await fetchFrom('backend', 'http://127.0.0.1:8081/health');
    expect(status).toBe(200);
    const parsed = JSON.parse(body) as { status: string; listener: string };
    expect(parsed.status).toBe('ok');
    expect(parsed.listener).toBe('image');
  });

  it("render container's health endpoint responds, reachable from backend over internal-net", async () => {
    // The backend is the only other service attached to internal-net, so this
    // also proves render is reachable by its compose service name across the
    // shared internal network, not just from localhost inside its own container.
    const { status, body } = await fetchFrom('backend', 'http://render:9090/health');
    expect(status).toBe(200);
    const parsed = JSON.parse(body) as { status: string; service: string };
    expect(parsed.status).toBe('ok');
    expect(parsed.service).toBe('render');
  });
});
