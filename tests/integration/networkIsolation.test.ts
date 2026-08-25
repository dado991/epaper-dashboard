import { describe, expect, it } from 'vitest';
import { composeExec } from './composeHarness.js';

/**
 * Verifies Requirement 10.1: the render container is attached only to
 * `internal-net`, which has no route to the internet. An outbound HTTP request
 * from inside the render container must fail (connection error/timeout), never
 * succeed.
 */
describe('render container network isolation', () => {
  it('fails to reach the public internet', async () => {
    const script =
      "fetch('http://example.com/',{signal:AbortSignal.timeout(5000)})" +
      ".then(()=>{process.stdout.write('REACHED');process.exit(0);})" +
      ".catch((e)=>{process.stdout.write('BLOCKED:'+e.message);process.exit(0);});";

    const output = await composeExec('render', `node -e "${script.replace(/"/g, '\\"')}"`);

    expect(output).not.toContain('REACHED');
    expect(output).toContain('BLOCKED');
  });

  it('fails to resolve/reach a well-known public DNS server', async () => {
    const script =
      "fetch('http://1.1.1.1/',{signal:AbortSignal.timeout(5000)})" +
      ".then(()=>{process.stdout.write('REACHED');process.exit(0);})" +
      ".catch((e)=>{process.stdout.write('BLOCKED:'+e.message);process.exit(0);});";

    const output = await composeExec('render', `node -e "${script.replace(/"/g, '\\"')}"`);

    expect(output).not.toContain('REACHED');
    expect(output).toContain('BLOCKED');
  });
});
