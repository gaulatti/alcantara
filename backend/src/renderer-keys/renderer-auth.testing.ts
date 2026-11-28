import { UnauthorizedException } from '@nestjs/common';
import type { RendererAuthService } from './renderer-auth.service';

/**
 * A stand-in for the renderer credential check that takes one key, for any program and for the router list, and
 * refuses anything else with 401. For the calls specs, which test what happens once a renderer is let in; the check
 * itself is tested in renderer-auth.service.spec and renderer-auth.http.spec. No key: everything is refused.
 */
export function acceptingKey(key: string | undefined): RendererAuthService {
  const check = (presented: string | undefined) => {
    if (!key || presented !== key)
      throw new UnauthorizedException('Renderer credential required.');
  };
  return {
    // The real check is async: a refusal is a rejected promise, as there.
    authorizeProgram: (_endpoint: unknown, presented: string | undefined) => {
      try {
        check(presented);
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(error as Error);
      }
    },
    authorizeFleet: (presented: string | undefined) => check(presented),
  } as unknown as RendererAuthService;
}
