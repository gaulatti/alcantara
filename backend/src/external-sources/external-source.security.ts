import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { unsafeAddress } from '../outbound/address-policy';
import {
  OutboundRefusal,
  safeFetch,
  type SafeFetchDeps,
} from '../outbound/safe-fetch';

const HLS_PLAYLIST_MAX_BYTES = 4 * 1024 * 1024;
/** The most a variant may ask when its playlist gives no height. */
const HLS_BANDWIDTH_FOR_HEIGHT = (height: number) =>
  height >= 1080 ? 8_000_000 : 4_000_000;

/**
 * The one variant of a multi-quality HLS playlist to pull: the best that is no
 * taller than `maxHeight` (or, without heights, within that quality's
 * bandwidth), else the smallest. Null for a playlist of segments, one without a
 * picture, or one whose audio is a separate rendition.
 */
export function chooseHlsVariant(
  playlist: string,
  base: string,
  maxHeight: number,
): string | null {
  const lines = playlist.split(/\r?\n/).map((line) => line.trim());
  if (!lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'))) return null;
  if (
    lines.some(
      (line) =>
        line.startsWith('#EXT-X-MEDIA:') &&
        /TYPE=AUDIO/.test(line) &&
        /[:,]URI=/.test(line),
    )
  )
    return null;
  const variants: { url: string; height: number; bandwidth: number }[] = [];
  lines.forEach((line, index) => {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) return;
    const height = Number(/RESOLUTION=\d+x(\d+)/.exec(line)?.[1] ?? 0);
    const codecs = /CODECS="([^"]*)"/.exec(line)?.[1];
    // An audio-only variant is not a picture to put on Program.
    if (!height && codecs && !/avc|hvc|hev|vp0?9|av01/i.test(codecs)) return;
    const uri = lines
      .slice(index + 1)
      .find((next) => next && !next.startsWith('#'));
    if (!uri || !URL.canParse(uri, base)) return;
    variants.push({
      url: new URL(uri, base).toString(),
      height,
      bandwidth: Number(/[:,]BANDWIDTH=(\d+)/.exec(line)?.[1] ?? 0),
    });
  });
  if (!variants.length) return null;
  const fits = variants.filter((variant) =>
    variant.height
      ? variant.height <= maxHeight
      : variant.bandwidth <= HLS_BANDWIDTH_FOR_HEIGHT(maxHeight),
  );
  const order = (
    left: (typeof variants)[number],
    right: (typeof variants)[number],
  ) => left.height - right.height || left.bandwidth - right.bandwidth;
  return (fits.length ? fits.sort(order).at(-1)! : variants.sort(order)[0]).url;
}

export type SourceTransport = 'rtmp' | 'whip' | 'hls' | 'srt' | 'mp4';
export type PullTransport = Extract<SourceTransport, 'hls' | 'srt' | 'mp4'>;

@Injectable()
export class ExternalSourceSecurity {
  constructor(private readonly config: ConfigService) {}

  encrypt(teamId: number, sourceId: string, value: Record<string, unknown>) {
    const { version, key } = this.currentKey();
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(`alcantara-source-v1\0${teamId}\0${sourceId}`));
    const content = Buffer.concat([
      cipher.update(JSON.stringify(value)),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return {
      ciphertext: content.toString('base64'),
      nonce: nonce.toString('base64'),
      keyVersion: version,
    };
  }

  decrypt(
    teamId: number,
    sourceId: string,
    ciphertext: string,
    nonce: string,
    version: number,
  ): Record<string, unknown> {
    const key = this.keys().get(version);
    if (!key) throw new Error('External source configuration key unavailable');
    try {
      const content = Buffer.from(ciphertext, 'base64');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(nonce, 'base64'),
      );
      decipher.setAAD(
        Buffer.from(`alcantara-source-v1\0${teamId}\0${sourceId}`),
      );
      decipher.setAuthTag(content.subarray(content.length - 16));
      return JSON.parse(
        Buffer.concat([
          decipher.update(content.subarray(0, content.length - 16)),
          decipher.final(),
        ]).toString('utf8'),
      ) as Record<string, unknown>;
    } catch {
      throw new Error('External source configuration is unreadable');
    }
  }

  hashCredential(secret: string): string {
    const salt = randomBytes(16);
    const digest = scryptSync(secret, salt, 32);
    return `scrypt$${salt.toString('base64')}$${digest.toString('base64')}`;
  }

  fingerprint(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 16);
  }

  async validateTransportConfig(
    transport: SourceTransport,
    raw: unknown,
  ): Promise<Record<string, unknown>> {
    const config =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? { ...(raw as Record<string, unknown>) }
        : {};
    if (transport === 'rtmp' || transport === 'whip') {
      if (Object.keys(config).length) {
        throw new BadRequestException(
          'Push sources do not accept transport URLs',
        );
      }
      return {};
    }
    if (Object.keys(config).some((key) => key !== 'url')) {
      throw new BadRequestException(
        'Transport configuration contains unsupported fields',
      );
    }
    const url = await this.validatePullUrl(config.url, transport);
    return { url };
  }

  async validatePullUrl(value: unknown, transport: PullTransport) {
    if (typeof value !== 'string' || value.length > 2048)
      throw new BadRequestException('Source URL is invalid');
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new BadRequestException('Source URL is invalid');
    }
    const expected = transport === 'srt' ? 'srt:' : 'https:';
    if (
      url.protocol !== expected ||
      url.username ||
      url.password ||
      url.hash ||
      !url.hostname
    ) {
      throw new BadRequestException('Source URL is not permitted');
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(hostname)
      ? [{ address: hostname }]
      : await lookup(hostname, { all: true, verbatim: true }).catch(() => {
          throw new BadRequestException('Source hostname cannot be resolved');
        });
    if (
      !addresses.length ||
      addresses.some(({ address }) => unsafeAddress(address))
    ) {
      throw new BadRequestException('Source address is not permitted');
    }
    return url.toString();
  }

  /**
   * The address Ingress is to pull: the source's address with every redirect
   * followed and checked here, because Ingress follows redirects without
   * asking. SRT has no redirects. An MP4 is read one byte. An HLS playlist is
   * read: Ingress fails when a stream changes quality, so of a playlist that
   * offers several, one is chosen (at most `maxHeight`), and that address is
   * followed and checked the same way. A playlist whose audio is a rendition of
   * its own is left whole, or the sound would be lost.
   */
  async resolvePullUrl(
    value: unknown,
    transport: PullTransport,
    deps: SafeFetchDeps = {},
    maxHeight = 720,
  ): Promise<string> {
    const url = await this.validatePullUrl(value, transport);
    if (transport === 'srt') return url;
    const first = await this.follow(url, transport === 'hls', deps);
    if (transport !== 'hls') return first.url;
    const variant = chooseHlsVariant(first.body, first.url, maxHeight);
    if (!variant) return first.url;
    return (
      await this.follow(
        await this.validatePullUrl(variant, transport),
        false,
        deps,
      )
    ).url;
  }

  /** Where an address leads, and, when asked, what it answers. */
  private async follow(url: string, read: boolean, deps: SafeFetchDeps) {
    let final = url;
    try {
      const response = await safeFetch(
        url,
        {
          path: 'source_pull',
          headers: read ? {} : { range: 'bytes=0-0' },
          maxBytes: read ? HLS_PLAYLIST_MAX_BYTES : 1,
          timeoutMs: 10_000,
          maxRedirects: 3,
          // Any type: servers label playlists and media loosely.
          allowContentType: () => true,
          readBody: read,
          abandonBody: !read,
          onFinalUrl: (resolved) => (final = resolved),
        },
        deps,
      );
      return { url: final, body: read ? response.body.toString('utf8') : '' };
    } catch (error) {
      throw new BadRequestException((error as OutboundRefusal).message);
    }
  }

  private currentKey() {
    const version = Number(
      this.config.get<string>('EXTERNAL_SOURCE_CONFIG_CURRENT_VERSION'),
    );
    const key = this.keys().get(version);
    if (!Number.isSafeInteger(version) || version < 1 || !key)
      throw new Error('External source current encryption key is unavailable');
    return { version, key };
  }

  private keys(): Map<number, Buffer> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        this.config.get<string>('EXTERNAL_SOURCE_CONFIG_KEYS') ?? '',
      );
    } catch {
      throw new Error('External source encryption keyring is malformed');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('External source encryption keyring is malformed');
    const keys = new Map<number, Buffer>();
    for (const [rawVersion, encoded] of Object.entries(parsed)) {
      const version = Number(rawVersion);
      if (
        typeof encoded !== 'string' ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
      )
        throw new Error('External source encryption keyring is malformed');
      const key = Buffer.from(encoded, 'base64');
      if (!Number.isSafeInteger(version) || version < 1 || key.length !== 32)
        throw new Error('External source encryption keyring is malformed');
      keys.set(version, key);
    }
    return keys;
  }
}
