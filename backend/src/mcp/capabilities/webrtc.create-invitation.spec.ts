import { ConflictException } from '@nestjs/common';
import type { McpContext } from '../contract';
import { guestLinkOrigin, MCP_GUEST_LINK_ORIGIN } from '../mcp.constants';
import { WebrtcMcpTools } from './webrtc';

// gaulatti/alcantara#908: the calls desk's Invite as an MCP capability. The
// guest link is answered to the caller only, and is in no plan or confirm.

const ctx = {
  principal: { subject: 'agent', principalId: 'prn_fictional' },
} as unknown as McpContext;

const TOKEN = '11111111-2222-3333-4444-555555555555.fictional-secret';

function setup() {
  const invitations = [
    { id: 'a', programId: 'main', slotNumber: 1, status: 'available' },
    { id: 'b', programId: 'main', slotNumber: 2, status: 'active' },
    { id: 'c', programId: 'main', slotNumber: 3, status: 'revoked' },
    { id: 'd', programId: 'main', slotNumber: null, status: 'available' },
    { id: 'e', programId: 'other', slotNumber: 1, status: 'available' },
  ];
  const webrtc = {
    listInvitations: jest.fn().mockResolvedValue(invitations),
    createInvitation: jest.fn().mockResolvedValue({
      id: '11111111-2222-3333-4444-555555555555',
      programId: 'main',
      displayName: 'Ada',
      slotNumber: 3,
      status: 'available',
      invitation: TOKEN,
      invitationPath: `/guest/${encodeURIComponent(TOKEN)}`,
    }),
  };
  const tool = new WebrtcMcpTools(webrtc as never, {} as never, {} as never)
    .specs()
    .find((spec) => spec.name === 'webrtc_create_invitation')!;
  return { webrtc, tool };
}

describe('webrtc_create_invitation', () => {
  it('is an A-tier operate capability with a dry run and a confirm target', () => {
    const { tool } = setup();
    expect(tool.tier).toBe('A');
    expect(tool.permission).toBe('alcantara:webrtc:operate');
    expect(tool.dryRun).toBeDefined();
    expect(tool.confirmTarget).toBeDefined();
  });

  it('plans from the open slots of the program, never naming the guest or a link', async () => {
    const { tool, webrtc } = setup();
    const args = { program_id: 'main', display_name: 'Ada' } as never;
    const plan = await tool.dryRun!(args, ctx);
    expect(plan.summary).toContain('the first free slot');
    expect(plan.summary).toContain('2 of 6 slots in use');
    expect(plan.summary).toContain('valid 24 hour(s)');
    expect(plan.summary).not.toContain('Ada');
    expect(plan.affects).toEqual([
      { kind: 'program', id: 'main', name: 'main' },
    ]);
    expect(plan.recoverable).toBe(true);
    await expect(tool.confirmTarget!(args, ctx)).resolves.toEqual({
      id: 'main',
      name: 'guest slots in use:2',
    });
    expect(webrtc.createInvitation).not.toHaveBeenCalled();

    const chosen = await tool.dryRun!(
      { ...(args as object), slot_number: 4, expires_in_hours: 2 } as never,
      ctx,
    );
    expect(chosen.summary).toContain('slot 4');

    // createInvitation keeps a program id's case (validProgramId only trims).
    const cased = await tool.dryRun!(
      { program_id: 'MAIN', display_name: 'Ada' } as never,
      ctx,
    );
    expect(cased.summary).toContain('0 of 6 slots in use');
    expect(chosen.summary).toContain('valid 2 hour(s)');
  });

  it('creates the invitation as the console does and answers the guest link, not the bare token', async () => {
    const { tool, webrtc } = setup();
    const outcome = await tool.run(
      {
        program_id: 'main',
        display_name: 'Ada',
        expires_in_hours: 2,
        return_video: 'none',
      } as never,
      ctx,
    );
    expect(webrtc.createInvitation).toHaveBeenCalledWith(
      expect.objectContaining({ principalId: 'prn_fictional' }),
      {
        programId: 'main',
        displayName: 'Ada',
        expiresInHours: 2,
        returnVideo: 'none',
      },
    );
    const result = outcome.result as Record<string, unknown>;
    expect(result.guest_link).toBe(
      `${MCP_GUEST_LINK_ORIGIN}/guest/${encodeURIComponent(TOKEN)}`,
    );
    expect(result).not.toHaveProperty('invitation');
    expect(result).not.toHaveProperty('invitationPath');
    // The guest's typed name is isolated as user text.
    expect(result.untrusted).toEqual({ displayName: 'Ada' });
    // A replay of the same idempotency key answers the invitation, never its link.
    expect(outcome.replay).toMatchObject({
      id: '11111111-2222-3333-4444-555555555555',
      slotNumber: 3,
      guest_link_withheld: expect.stringContaining('Revoke'),
    });
    expect(JSON.stringify(outcome.replay)).not.toContain('fictional-secret');
    // The audit carries the program id only: never the link.
    expect(outcome.audit).toEqual({ target: 'main' });
    expect(JSON.stringify(outcome.audit)).not.toContain('fictional-secret');
  });

  it('reports a full program as the console does', async () => {
    const { tool, webrtc } = setup();
    webrtc.createInvitation.mockRejectedValueOnce(
      new ConflictException('All six guest slots are assigned.'),
    );
    await expect(
      tool.run({ program_id: 'main', display_name: 'Ada' } as never, ctx),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('builds the link on the configured console origin', async () => {
    const { tool } = setup();
    const previous = process.env.GUEST_LINK_ORIGIN;
    process.env.GUEST_LINK_ORIGIN = 'http://localhost:5173';
    try {
      const outcome = await tool.run(
        { program_id: 'main', display_name: 'Ada' } as never,
        ctx,
      );
      expect((outcome.result as { guest_link: string }).guest_link).toMatch(
        /^http:\/\/localhost:5173\/guest\//,
      );
    } finally {
      if (previous === undefined) delete process.env.GUEST_LINK_ORIGIN;
      else process.env.GUEST_LINK_ORIGIN = previous;
    }
  });
});

describe('guestLinkOrigin', () => {
  it('defaults to the production console', () => {
    expect(guestLinkOrigin({})).toBe(MCP_GUEST_LINK_ORIGIN);
    expect(guestLinkOrigin({ GUEST_LINK_ORIGIN: '  ' })).toBe(
      MCP_GUEST_LINK_ORIGIN,
    );
  });

  it('takes a configured http or https origin, with or without a trailing slash', () => {
    expect(
      guestLinkOrigin({ GUEST_LINK_ORIGIN: 'https://staging.example.test/' }),
    ).toBe('https://staging.example.test');
    expect(
      guestLinkOrigin({ GUEST_LINK_ORIGIN: 'http://localhost:5173' }),
    ).toBe('http://localhost:5173');
  });

  it.each(['not a url', 'ftp://example.test', 'https://example.test/guest'])(
    'refuses %s',
    (value) => {
      expect(() => guestLinkOrigin({ GUEST_LINK_ORIGIN: value })).toThrow(
        'GUEST_LINK_ORIGIN is not an http or https origin',
      );
    },
  );
});
