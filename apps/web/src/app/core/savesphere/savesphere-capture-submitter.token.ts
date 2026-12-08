import { InjectionToken, inject } from '@angular/core';
import type { CaptureSubmitter } from './savesphere-capture';
import { SAVESPHERE } from './savesphere.token';

/**
 * The submitter surfaces use. The default is the direct `PortCaptureSubmitter`, loaded on the first submit (it and the capture rules it imports are a lazy chunk, not part of the initial bundle,
 * Milestone 904); one instance serves the injector, so a retry finds the upload progress of the attempt before it. The Hub web build overrides the token with the encrypted durable queue (Milestone 900).
 * The token lives here, apart from the submitter, so the Hub web providers and the rest of the shell can name it without importing the submitter.
 */
export const CAPTURE_SUBMITTER = new InjectionToken<CaptureSubmitter>('CAPTURE_SUBMITTER', {
  providedIn: 'root',
  factory: () => {
    const port = inject(SAVESPHERE);
    let direct: Promise<CaptureSubmitter> | null = null;
    return {
      submit: async (draft, files, options) => {
        direct ??= import('./savesphere-capture-submitter').then(({ PortCaptureSubmitter }) => new PortCaptureSubmitter(port));
        return (await direct).submit(draft, files, options);
      },
    };
  },
});
