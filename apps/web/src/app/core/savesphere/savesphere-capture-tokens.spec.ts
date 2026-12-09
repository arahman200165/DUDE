import { describe, expect, it } from 'vitest';
import {
  BOOKMARKLET_NOTE, CAPTURE_TOKEN_SCOPE_OPTIONS, EMPTY_CAPTURE_TOKEN_FORM, ORIGIN_FORMAT_MESSAGE, TOKEN_PLACEHOLDER, checkOriginToAdd, curlExample, normalizeOriginInput, powershellExample, scopeLabel,
  toCreateRequest, toggleScope, validateCaptureTokenForm,
} from './savesphere-capture-tokens';

const CHROME = `chrome-extension://${'a'.repeat(32)}`;
const MOZ = 'moz-extension://0a1b2c3d-0000-4000-8000-0123456789ab';

describe('capture token form', () => {
  it('offers the capture, upload and mail scopes, never ping', () => {
    expect(CAPTURE_TOKEN_SCOPE_OPTIONS.map((o) => o.scope)).toEqual(['ingest:capture', 'ingest:upload', 'ingest:mail']);
    expect(scopeLabel('ingest:ping')).toBe('Ping');
    expect(scopeLabel('ingest:mail')).toBe('Mail');
    expect(scopeLabel('ingest:future')).toBe('ingest:future');
  });

  it('needs a name, at least one scope and a sane expiry', () => {
    expect(validateCaptureTokenForm(EMPTY_CAPTURE_TOKEN_FORM)).toMatch(/name/);
    expect(validateCaptureTokenForm({ label: 'Phone', scopes: [], expiresInDays: 30 })).toMatch(/scope/);
    expect(validateCaptureTokenForm({ label: 'x'.repeat(65), scopes: ['ingest:capture'], expiresInDays: 30 })).toMatch(/64/);
    expect(validateCaptureTokenForm({ label: 'Phone', scopes: ['ingest:capture'], expiresInDays: 400 })).toMatch(/365/);
    expect(validateCaptureTokenForm({ label: 'Phone', scopes: ['ingest:capture'], expiresInDays: null })).toBeNull();
    expect(validateCaptureTokenForm({ label: ' Phone ', scopes: ['ingest:capture', 'ingest:upload'], expiresInDays: 90 })).toBeNull();
    expect(validateCaptureTokenForm({ label: 'Email Worker', scopes: ['ingest:mail'], expiresInDays: 365 })).toBeNull();
    expect(validateCaptureTokenForm({ label: 'Email Worker', scopes: ['ingest:capture', 'ingest:mail'], expiresInDays: 365 })).toMatch(/mail token/);
  });

  it('toggles scopes in the offered order and builds the request', () => {
    let form = { ...EMPTY_CAPTURE_TOKEN_FORM, label: ' Phone ' };
    form = toggleScope(form, 'ingest:upload', true);
    expect(form.scopes).toEqual(['ingest:capture', 'ingest:upload']);
    form = toggleScope(form, 'ingest:capture', false);
    expect(form.scopes).toEqual(['ingest:upload']);
    expect(toCreateRequest(form)).toEqual({ label: 'Phone', scopes: ['ingest:upload'], expiresInDays: 90 });
    expect(toCreateRequest({ ...form, expiresInDays: null })).toEqual({ label: 'Phone', scopes: ['ingest:upload'] });
  });
});

describe('extension origin validation', () => {
  it('accepts the two exact origin shapes, normalized', () => {
    expect(checkOriginToAdd(CHROME, [])).toEqual({ ok: true, origin: CHROME });
    expect(checkOriginToAdd(`  ${MOZ.toUpperCase()}/ `, [])).toEqual({ ok: true, origin: MOZ });
    expect(normalizeOriginInput(` ${CHROME}/ `)).toBe(CHROME);
  });

  it('refuses wildcards, web origins, paths, ports, bad ids and empty input with fixed sentences', () => {
    for (const bad of ['chrome-extension://*', 'https://example.com', `${CHROME}/popup.html`, `${CHROME}:8080`, 'chrome-extension://short', `chrome-extension://${'q'.repeat(32)}`, 'moz-extension://not-a-uuid', 'moz-extension://*', '*']) {
      expect(checkOriginToAdd(bad, [])).toEqual({ ok: false, message: ORIGIN_FORMAT_MESSAGE });
    }
    expect(checkOriginToAdd('   ', [])).toMatchObject({ ok: false, message: expect.stringContaining('Enter') });
  });

  it('refuses a duplicate and a list over 25', () => {
    expect(checkOriginToAdd(CHROME, [CHROME])).toMatchObject({ ok: false, message: expect.stringContaining('already') });
    const full = Array.from({ length: 25 }, (_, i) => `chrome-extension://${String.fromCharCode(97 + (i % 16)).repeat(31)}${String.fromCharCode(97 + Math.floor(i / 16))}`);
    expect(new Set(full).size).toBe(25);
    expect(checkOriginToAdd(MOZ, full)).toMatchObject({ ok: false, message: expect.stringContaining('25') });
    expect(checkOriginToAdd(MOZ, full.slice(0, 24))).toEqual({ ok: true, origin: MOZ });
  });
});

describe('copyable examples', () => {
  it('carry the placeholder and the Hub capture URL, never a real token', () => {
    for (const text of [curlExample('https://hub.example/'), powershellExample('https://hub.example')]) {
      expect(text).toContain('https://hub.example/api/v1/ingest/captures');
      expect(text).toContain(TOKEN_PLACEHOLDER);
      expect(text).toContain('Bearer');
      expect(text).not.toMatch(/dit_[A-Za-z0-9_-]{20}/);
    }
    expect(BOOKMARKLET_NOTE).toMatch(/no token/);
  });
});
