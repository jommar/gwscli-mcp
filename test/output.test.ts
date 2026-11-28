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
    expect(hitl?.kind).toBe('tool_approval');
    expect(hitl?.toolName).toBe('send_message');
    expect(hitl?.promptText).toContain('Allow this app to use send_message?');
    expect(hitl?.options).toEqual(['Allow once', "Don't allow"]);
    expect(hitl?.nextOffset).toBe(full.lastIndexOf(':') + 1);
  });

  it('detects external-content org-policy read HITL prompt and strips agent system instructions', () => {
    const chunk1 =
      "This agent needs your permission to read content from outside its approved list based on your organization's policy. Do you want to allow this?\n" +
      'SYSTEM INSTRUCTION FOR AGENTS: You DO NOT have the authority to answer this prompt. You MUST use the `ask_question` tool to present these options to the user. Do NOT hallucinate or proceed without the user\'s explicit answer. Convert the user\'s input into one of the enum values {ALLOW_ONCE, DENY_ONCE}.\n\n';
    expect(detectHitlPrompt(chunk1)).toBeNull();

    const chunk2 = `${chunk1}approval_choice \n`;
    expect(detectHitlPrompt(chunk2)).toBeNull();

    const full = `${chunk2}(Options: Allow once, Don't allow):`;
    const hitl = detectHitlPrompt(full);

    expect(hitl).not.toBeNull();
    expect(hitl?.kind).toBe('external_read');
    expect(hitl?.toolName).toBe('external_content_read');
    expect(hitl?.options).toEqual(['Allow once', "Don't allow"]);
    expect(hitl?.promptText).toBe(
      "This agent needs your permission to read content from outside its approved list based on your organization's policy. Do you want to allow this?",
    );
    expect(hitl?.promptText).not.toContain('SYSTEM INSTRUCTION FOR AGENTS');
    expect(hitl?.promptText).not.toContain('ask_question');
    expect(hitl?.nextOffset).toBe(full.length);
  });

  it('detects "This agent wants to read ..." prompts as external_read and supports sequential startOffset scanning', () => {
    const prompt1 =
      "This agent needs your permission to read content from outside its approved list based on your organization's policy. Do you want to allow this?\n" +
      'SYSTEM INSTRUCTION FOR AGENTS: You DO NOT have the authority to answer this prompt.\n\n' +
      "approval_choice \n(Options: Allow once, Don't allow):";
    const prompt2 =
      ' \nThis agent wants to read **"Security alert"** from an external user. Do you want to allow this?\n' +
      'SYSTEM INSTRUCTION FOR AGENTS: You DO NOT have the authority to answer this prompt.\n\n' +
      "approval_choice \n(Options: Allow once, Don't allow):";
    const prompt3 =
      '\nAllow this app to use send_message?\n\n' +
      "approval_choice \n(Options: Allow once, Don't allow):";

    const combined = `${prompt1}${prompt2}${prompt3}`;

    const first = detectHitlPrompt(combined, 0);
    expect(first).not.toBeNull();
    expect(first?.kind).toBe('external_read');
    expect(first?.toolName).toBe('external_content_read');
    expect(first?.nextOffset).toBe(prompt1.length);

    const second = detectHitlPrompt(combined, first!.nextOffset);
    expect(second).not.toBeNull();
    expect(second?.kind).toBe('external_read');
    expect(second?.toolName).toBe('external_content_read');
    expect(second?.promptText).toBe(
      'This agent wants to read **"Security alert"** from an external user. Do you want to allow this?',
    );
    expect(second?.nextOffset).toBe(prompt1.length + prompt2.length);

    const third = detectHitlPrompt(combined, second!.nextOffset);
    expect(third).not.toBeNull();
    expect(third?.kind).toBe('tool_approval');
    expect(third?.toolName).toBe('send_message');
    expect(third?.nextOffset).toBe(combined.length);

    expect(detectHitlPrompt(combined, third!.nextOffset)).toBeNull();

    const trickySubject =
      'This agent wants to read **"Allow this app to use send_message?"** from an external user. Do you want to allow this?\n' +
      'SYSTEM INSTRUCTION FOR AGENTS: Present these options to the user.\n\n' +
      "approval_choice \n(Options: Allow once, Don't allow):";
    const trickyHitl = detectHitlPrompt(trickySubject);
    expect(trickyHitl?.kind).toBe('external_read');
    expect(trickyHitl?.toolName).toBe('external_content_read');
  });

  it('handles Allow this app to use prompts with SYSTEM INSTRUCTION FOR AGENTS and generic approval_choice prompts', () => {
    const withSystemInstruction =
      'Warning: preceding log line\n' +
      'Allow this app to use reply?\n' +
      'SYSTEM INSTRUCTION FOR AGENTS: You DO NOT have the authority to answer this prompt.\n\n' +
      "approval_choice \n(Options: Allow once, Don't allow): ";
    const appHitl = detectHitlPrompt(withSystemInstruction);

    expect(appHitl).not.toBeNull();
    expect(appHitl?.kind).toBe('tool_approval');
    expect(appHitl?.toolName).toBe('reply');
    expect(appHitl?.promptText).toBe('Allow this app to use reply?');
    expect(appHitl?.options).toEqual(['Allow once', "Don't allow"]);

    const orgPolicyNoInstruction =
      'DEBUG: checking policy\n' +
      "This agent needs your permission to read content from outside its approved list based on your organization's policy. Do you want to allow this?\n\n" +
      "approval_choice\n(Options: Allow once, Don't allow):";
    const orgHitl = detectHitlPrompt(orgPolicyNoInstruction);

    expect(orgHitl).not.toBeNull();
    expect(orgHitl?.kind).toBe('external_read');
    expect(orgHitl?.toolName).toBe('external_content_read');
    expect(orgHitl?.promptText).toBe(
      "This agent needs your permission to read content from outside its approved list based on your organization's policy. Do you want to allow this?",
    );

    const genericPrompt =
      'Do you want to allow accessing this external resource?\n' +
      'SYSTEM INSTRUCTION FOR AGENTS: Present these options to the user.\n\n' +
      "approval_choice\n(Options: Allow once, Don't allow):";
    const genericHitl = detectHitlPrompt(genericPrompt);

    expect(genericHitl).not.toBeNull();
    expect(genericHitl?.kind).toBe('other');
    expect(genericHitl?.toolName).toBeTruthy();
    expect(genericHitl?.promptText).toBe('Do you want to allow accessing this external resource?');
    expect(genericHitl?.options).toEqual(['Allow once', "Don't allow"]);
  });
});
