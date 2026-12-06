import { inject } from '@angular/core';
import type { CanMatchFn } from '@angular/router';
import { SAVESPHERE } from './savesphere.token';

/** Matches only where SaveSphere exists (Hub web today): on Pages, standalone web and a desktop the `/savesphere` routes are simply not in the table. */
export const saveSphereAvailableMatch: CanMatchFn = () => inject(SAVESPHERE).available;
