import { describe, expect, it } from 'vitest';
import { detectHitlPrompt, parseGwscliOutput } from '../src/output.js';

describe('gws_run output', () => {
  it('parses valid JSON stdout as structured data on exit 0', () => {
    const stdout = JSON.stringify({
      messages: [{ id: 'msg-1', subject: 'Quarterly Review' }],
    });

    const parsed = parseGwscliOutput(stdout, '', 0);

    expect(parsed.isError).toBe(false);
    expect(parsed.data).toEqual({
      messages: [{ id: 'msg-1', subject: 'Quarterly Review' }],
    });
  });

  it('returns raw Markdown stdout cleanly without JSON parse failure', () => {
    const markdown = '# Architecture Notes\n\n- Item one\n- Item two\n';

    const parsed = parseGwscliOutput(markdown, '', 0);

    expect(parsed.isError).toBe(false);
    expect(parsed.data).toBeUndefined();
    expect(parsed.text).toBe(markdown);
  });
});

describe('error handling', () => {
  it('flags backend MCP isError envelope even when exit code is 0', () => {
    const stdout = JSON.stringify({
      content: [{ type: 'text', text: 'Permission denied by admin policy' }],
      isError: true,
      resultType: 'complete',
      _meta: {
        'google.com/error': {
          code: 403,
          status: 'PERMISSION_DENIED',
          details: [{ reason: 'AdminPolicyBlock' }],
        },
      },
    });

    const parsed = parseGwscliOutput(stdout, '', 0);

    expect(parsed.isError).toBe(true);
    expect(parsed.text).toContain('PERMISSION_DENIED');
    expect(parsed.text).toContain('403');
    expect(parsed.text).toContain('AdminPolicyBlock');
  });

  it('classifies unauthenticated and insufficient-scope errors with login guidance', () => {
    const missingToken = parseGwscliOutput(
      '',
      'Error: failed to obtain token source: no valid cached token found. Run `gwscli auth login gmail list_messages` before rerunning this command',
      1,
    );

    expect(missingToken.isError).toBe(true);
    expect(missingToken.text).toMatch(/gwscli auth login/i);

    const scopeDenied = parseGwscliOutput(
      '',
      'Error: HTTP 403: Request had insufficient authentication scopes.',
      1,
    );

    expect(scopeDenied.isError).toBe(true);
    expect(scopeDenied.text).toMatch(/scope|gwscli auth login/i);
  });

  it('classifies offline service discovery errors clearly', () => {
    const offline = parseGwscliOutput(
      '',
      'Error: service "gmail" is currently unavailable; failed to generate commands from the server.',
      1,
    );

    expect(offline.isError).toBe(true);
    expect(offline.text).toMatch(/unavailable|offline/i);
  });

  it('detects HITL prompt only after buffered stderr includes approval_choice and options', () => {
    const chunk1 = 'Allow this app to use send_message?\n\n';
    expect(detectHitlPrompt(chunk1)).toBeNull();

    const full = `${chunk1}approval_choice\n(Options: Allow once, Don't allow): `;
    const hitl = detectHitlPrompt(full);

    expect(hitl).not.toBeNull();
    expect(hitl?.toolName).toBe('send_message');
    expect(hitl?.promptText).toContain('Allow this app to use send_message?');
  });
});
