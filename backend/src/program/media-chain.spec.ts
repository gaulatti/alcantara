import { wireTargetId } from './media-chain';
import { BadRequestException } from '@nestjs/common';
import {
  EMPTY_MEDIA_CHAIN,
  MEDIA_CHAIN_MAX_OUTPUTS,
  configuredRoles,
  mediaChainFromRow,
  parseMediaChainInput,
} from './media-chain';

const ALANA = 'https://alana.example';
const CROCCANTE = 'https://croccante.example';
const COPACABANA = 'https://copacabana.example';
const YOUTUBE = {
  id: 'youtube',
  url: 'rtmps://a.rtmp.youtube.com/live2',
  keyRef: { secretId: 'alcantara/targets/youtube', field: 'streamKey' },
};

const refusal = (input: unknown): string => {
  try {
    parseMediaChainInput(input);
  } catch (error) {
    return (error as BadRequestException).message;
  }
  throw new Error('expected a refusal');
};

describe('parseMediaChainInput (alcantara#946-2)', () => {
  it.each([
    ['only deliver', { deliverUrl: COPACABANA }, ['deliver']],
    [
      'distribute + deliver',
      { distributeUrl: CROCCANTE, deliverUrl: COPACABANA },
      ['distribute', 'deliver'],
    ],
    [
      'render + distribute + deliver',
      {
        renderService: 'alana',
        renderUrl: ALANA,
        distributeUrl: CROCCANTE,
        deliverUrl: COPACABANA,
      },
      ['render', 'distribute', 'deliver'],
    ],
    [
      'render + deliver',
      {
        renderService: 'palazzo',
        renderUrl: 'https://palazzo.example',
        deliverUrl: COPACABANA,
      },
      ['render', 'deliver'],
    ],
  ])(
    'accepts the %s subset and returns its canonical chain',
    (_name, input, roles) => {
      const chain = parseMediaChainInput(input);
      expect(configuredRoles(chain)).toEqual(roles);
      expect(chain.leaseSeconds).toBe(90);
      expect(chain.externalTargets).toEqual([]);
    },
  );

  it.each([
    ['no role at all', {}],
    ['render alone', { renderService: 'alana', renderUrl: ALANA }],
    ['distribute alone', { distributeUrl: CROCCANTE }],
    [
      'render + distribute',
      { renderService: 'alana', renderUrl: ALANA, distributeUrl: CROCCANTE },
    ],
  ])(
    'refuses the subset %s, which the issue does not allow',
    (_name, input) => {
      expect(refusal(input)).toMatch(/role subset .* is not allowed/);
    },
  );

  it('accepts the full external target shape and stores only references', () => {
    const chain = parseMediaChainInput({
      distributeUrl: CROCCANTE,
      deliverUrl: COPACABANA,
      externalTargets: [YOUTUBE],
      leaseSeconds: 3600,
    });
    expect(chain.externalTargets).toEqual([YOUTUBE]);
    expect(chain.leaseSeconds).toBe(3600);
  });

  it('defaults the lease to 90 seconds and bounds it to 30..3600 integers', () => {
    expect(
      parseMediaChainInput({ deliverUrl: COPACABANA, leaseSeconds: null })
        .leaseSeconds,
    ).toBe(90);
    expect(
      parseMediaChainInput({ deliverUrl: COPACABANA, leaseSeconds: 30 })
        .leaseSeconds,
    ).toBe(30);
    for (const leaseSeconds of [29, 3601, 90.5, '90', Number.NaN]) {
      expect(refusal({ deliverUrl: COPACABANA, leaseSeconds })).toMatch(
        /leaseSeconds must be an integer from 30 to 3600/,
      );
    }
  });

  it('accepts an absent or null role and treats an absent field as unset', () => {
    const chain = parseMediaChainInput({
      deliverUrl: COPACABANA,
      distributeUrl: null,
      renderUrl: undefined,
      renderService: null,
    });
    expect(chain.distributeUrl).toBeNull();
    expect(chain.renderUrl).toBeNull();
  });

  it('refuses an unknown field, a non-object body, and an array body', () => {
    expect(refusal({ deliverUrl: COPACABANA, extra: 1 })).toBe(
      'unknown mediaChain field: extra',
    );
    expect(refusal('chain')).toBe('mediaChain must be an object');
    expect(refusal([])).toBe('mediaChain must be an object');
  });

  it('refuses a renderService that is not alana or palazzo', () => {
    expect(
      refusal({
        renderService: 'copacabana',
        renderUrl: ALANA,
        deliverUrl: COPACABANA,
      }),
    ).toBe('renderService must be alana, palazzo or null');
  });

  it('requires renderService and renderUrl together', () => {
    expect(refusal({ renderService: 'alana', deliverUrl: COPACABANA })).toBe(
      'renderUrl is required with renderService',
    );
    expect(refusal({ renderUrl: ALANA, deliverUrl: COPACABANA })).toBe(
      'renderService is required with renderUrl',
    );
  });

  it.each([
    ['not a string', 42, 'renderUrl must be an absolute http(s) URL or null'],
    ['empty', '   ', 'renderUrl must be 1 to 2048 characters'],
    [
      'too long',
      `https://a.example/${'x'.repeat(2048)}`,
      'renderUrl must be 1 to 2048 characters',
    ],
    ['not a URL', 'alana', 'renderUrl must be an absolute http(s) URL'],
    [
      'not http',
      'ftp://alana.example',
      'renderUrl must be an absolute http(s) URL',
    ],
    [
      'carrying credentials',
      'https://user:pw@alana.example',
      'renderUrl must not carry credentials',
    ],
    [
      'carrying a query',
      'https://alana.example/?token=abc',
      'renderUrl must not carry a query',
    ],
    [
      'carrying a fragment',
      'https://alana.example/#x',
      'renderUrl must not carry a query',
    ],
  ])('refuses a render endpoint that is %s', (_name, renderUrl, message) => {
    expect(
      refusal({ renderService: 'alana', renderUrl, deliverUrl: COPACABANA }),
    ).toBe(message);
  });

  it('trims an endpoint before it is stored', () => {
    expect(
      parseMediaChainInput({ deliverUrl: `  ${COPACABANA}  ` }).deliverUrl,
    ).toBe(COPACABANA);
  });

  it('refuses an endpoint that is not a string on distribute and deliver', () => {
    expect(refusal({ distributeUrl: 1, deliverUrl: COPACABANA })).toBe(
      'distributeUrl must be an absolute http(s) URL or null',
    );
    expect(refusal({ deliverUrl: { url: COPACABANA } })).toBe(
      'deliverUrl must be an absolute http(s) URL or null',
    );
  });

  it('refuses external targets with no distribute, since distribute is their output', () => {
    expect(
      refusal({ deliverUrl: COPACABANA, externalTargets: [YOUTUBE] }),
    ).toBe('externalTargets need distribute, the role that outputs to them');
  });

  it('refuses an external target that carries an inline key, in any position', () => {
    expect(
      refusal({
        distributeUrl: CROCCANTE,
        deliverUrl: COPACABANA,
        externalTargets: [{ ...YOUTUBE, key: 'live-key' }],
      }),
    ).toBe(
      'externalTargets[0] takes only id, url and keyRef; an inline key is refused',
    );
    expect(
      refusal({
        distributeUrl: CROCCANTE,
        deliverUrl: COPACABANA,
        externalTargets: [
          { ...YOUTUBE, keyRef: { ...YOUTUBE.keyRef, key: 'live-key' } },
        ],
      }),
    ).toBe(
      'externalTargets[0].keyRef takes only secretId and field; an inline key is refused',
    );
  });

  it('refuses external targets that are not an array, not objects, or too many', () => {
    const base = { distributeUrl: CROCCANTE, deliverUrl: COPACABANA };
    expect(refusal({ ...base, externalTargets: 'youtube' })).toBe(
      'externalTargets must be an array',
    );
    expect(refusal({ ...base, externalTargets: ['youtube'] })).toBe(
      'externalTargets[0] must be an object',
    );
    expect(
      refusal({
        ...base,
        externalTargets: Array.from(
          { length: MEDIA_CHAIN_MAX_OUTPUTS + 1 },
          () => YOUTUBE,
        ),
      }),
    ).toBe(`externalTargets takes at most ${MEDIA_CHAIN_MAX_OUTPUTS} entries`);
  });

  it('refuses a target id that is not in the contract pattern, or repeats', () => {
    const base = { distributeUrl: CROCCANTE, deliverUrl: COPACABANA };
    expect(
      refusal({ ...base, externalTargets: [{ ...YOUTUBE, id: 'you tube' }] }),
    ).toMatch(/must match/);
    expect(refusal({ ...base, externalTargets: [YOUTUBE, YOUTUBE] })).toBe(
      'externalTargets[1].id repeats youtube',
    );
  });

  it('refuses a target address that is not RTMP(S) or SRT, carries credentials, or carries a query', () => {
    const base = { distributeUrl: CROCCANTE, deliverUrl: COPACABANA };
    const at = (url: unknown) =>
      refusal({ ...base, externalTargets: [{ ...YOUTUBE, url }] });
    expect(at('https://youtube.example/live')).toBe(
      'externalTargets[0].url must be an rtmp, rtmps or srt address',
    );
    expect(at('not a url')).toBe(
      'externalTargets[0].url must be an rtmp, rtmps or srt address',
    );
    expect(at(7)).toBe(
      'externalTargets[0].url must be an rtmp, rtmps or srt address',
    );
    expect(at('rtmp://user:pw@a.example/live')).toBe(
      'externalTargets[0].url must not carry credentials',
    );
    expect(at('rtmp://a.example/live?key=1')).toBe(
      'externalTargets[0].url must not carry a query',
    );
    expect(
      parseMediaChainInput({
        ...base,
        externalTargets: [{ ...YOUTUBE, url: 'srt://a.example:9000' }],
      }).externalTargets[0].url,
    ).toBe('srt://a.example:9000');
  });

  it('refuses a keyRef that is not an object or lacks a secret id or field', () => {
    const base = { distributeUrl: CROCCANTE, deliverUrl: COPACABANA };
    const keyRef = (value: unknown) =>
      refusal({ ...base, externalTargets: [{ ...YOUTUBE, keyRef: value }] });
    expect(keyRef('secret')).toBe(
      'externalTargets[0].keyRef must be {secretId, field}',
    );
    expect(keyRef({ secretId: '', field: 'f' })).toBe(
      'externalTargets[0].keyRef.secretId must be 1 to 512 characters',
    );
    expect(keyRef({ secretId: 's', field: '' })).toBe(
      'externalTargets[0].keyRef.field must be 1 to 128 characters',
    );
    expect(keyRef({ secretId: 42, field: 'f' })).toBe(
      'externalTargets[0].keyRef.secretId must be 1 to 512 characters',
    );
    expect(keyRef({ secretId: 's', field: 42 })).toBe(
      'externalTargets[0].keyRef.field must be 1 to 128 characters',
    );
    expect(keyRef({ secretId: 's'.repeat(513), field: 'f' })).toMatch(
      /secretId must be 1 to 512/,
    );
    expect(keyRef({ secretId: 's', field: 'f'.repeat(129) })).toMatch(
      /field must be 1 to 128/,
    );
  });

  it('keeps the key reference trimmed', () => {
    const chain = parseMediaChainInput({
      distributeUrl: CROCCANTE,
      deliverUrl: COPACABANA,
      externalTargets: [
        {
          ...YOUTUBE,
          keyRef: {
            secretId: ' alcantara/targets/youtube ',
            field: ' streamKey ',
          },
        },
      ],
    });
    expect(chain.externalTargets[0].keyRef).toEqual({
      secretId: 'alcantara/targets/youtube',
      field: 'streamKey',
    });
  });

  it('accepts no external targets when the field is null or absent', () => {
    expect(
      parseMediaChainInput({
        distributeUrl: CROCCANTE,
        deliverUrl: COPACABANA,
        externalTargets: null,
      }).externalTargets,
    ).toEqual([]);
  });
});

describe('configuredRoles and mediaChainFromRow', () => {
  it('lists the configured roles in render, distribute, deliver order', () => {
    expect(
      configuredRoles({
        renderUrl: ALANA,
        distributeUrl: null,
        deliverUrl: COPACABANA,
      }),
    ).toEqual(['render', 'deliver']);
    expect(
      configuredRoles({
        renderUrl: null,
        distributeUrl: null,
        deliverUrl: null,
      }),
    ).toEqual([]);
  });

  it('reads a stored row back into the canonical chain', () => {
    expect(
      mediaChainFromRow({
        renderService: 'palazzo',
        renderUrl: 'https://palazzo.example',
        distributeUrl: null,
        deliverUrl: COPACABANA,
        externalTargets: [YOUTUBE],
        leaseSeconds: 120,
      }),
    ).toEqual({
      renderService: 'palazzo',
      renderUrl: 'https://palazzo.example',
      distributeUrl: null,
      deliverUrl: COPACABANA,
      externalTargets: [YOUTUBE],
      leaseSeconds: 120,
    });
  });

  it('reads a stored row with no targets, or a non-array target column, as no targets', () => {
    const row = {
      renderService: null,
      renderUrl: null,
      distributeUrl: null,
      deliverUrl: null,
      leaseSeconds: 90,
    };
    expect(
      mediaChainFromRow({ ...row, externalTargets: null }).externalTargets,
    ).toEqual([]);
    expect(
      mediaChainFromRow({ ...row, externalTargets: { not: 'a list' } })
        .externalTargets,
    ).toEqual([]);
    expect(
      mediaChainFromRow({ ...row, externalTargets: [] }).renderService,
    ).toBeNull();
  });

  it('names the empty chain as no roles and the default lease', () => {
    expect(EMPTY_MEDIA_CHAIN).toEqual({
      renderService: null,
      renderUrl: null,
      distributeUrl: null,
      deliverUrl: null,
      externalTargets: [],
      leaseSeconds: 90,
    });
  });
});

describe('reconnecting an external target', () => {
  const target = {
    id: 'youtube',
    url: 'rtmps://a.rtmps.youtube.com/live2',
    keyRef: { secretId: 'alcantara/destinations/youtube', field: 'streamKey' },
  };

  it('keeps its own id until it is reconnected, then carries the count', () => {
    expect(wireTargetId(target)).toBe('youtube');
    expect(wireTargetId({ ...target, reconnects: 3 })).toBe('youtube.r3');
  });
});
