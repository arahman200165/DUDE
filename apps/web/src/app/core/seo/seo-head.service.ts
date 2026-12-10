import { DOCUMENT } from '@angular/common';
import { Injectable, inject } from '@angular/core';
import { Meta, Title } from '@angular/platform-browser';
import { SEO_OG_IMAGE, SEO_SITE_NAME, seoUrl, type SeoHeadData } from './seo-head';

/** The one JSON-LD element the service owns. */
export const SEO_JSONLD_ID = 'seo-jsonld';
/** Attribute recording which canonical URL the JSON-LD element describes, so a client navigation never leaves another page's data behind. */
const JSONLD_URL_ATTR = 'data-seo-url';

/**
 * Writes a page's `SeoHeadData` into the document head: `<title>`, description, canonical, Open Graph, Twitter and JSON-LD (PD-207).
 * Server-safe (only `DOCUMENT`, `Title` and `Meta`), so the prerender app and the browser app share it. Exactly one canonical link and one
 * JSON-LD element ever exist: tags are updated in place, never appended twice.
 */
@Injectable({ providedIn: 'root' })
export class SeoHeadService {
  private readonly document = inject(DOCUMENT);
  private readonly titleService = inject(Title);
  private readonly meta = inject(Meta);

  apply(head: SeoHeadData): void {
    const url = head.path === null ? null : seoUrl(head.path);
    this.titleService.setTitle(head.title);
    this.meta.updateTag({ name: 'description', content: head.description });

    this.setCanonical(url);
    this.setProperty('og:type', 'website');
    this.setProperty('og:site_name', SEO_SITE_NAME);
    this.setProperty('og:title', head.title);
    this.setProperty('og:description', head.description);
    this.setProperty('og:url', url);
    this.setProperty('og:image', SEO_OG_IMAGE);
    this.setName('twitter:card', 'summary_large_image');
    this.setName('twitter:title', head.title);
    this.setName('twitter:description', head.description);
    this.setName('twitter:image', SEO_OG_IMAGE);
    this.setName('robots', url === null ? 'noindex' : null);

    this.setJsonLd(head, url);
  }

  private setName(name: string, content: string | null): void {
    if (content === null) this.meta.removeTag(`name="${name}"`);
    else this.meta.updateTag({ name, content });
  }

  private setProperty(property: string, content: string | null): void {
    if (content === null) this.meta.removeTag(`property="${property}"`);
    else this.meta.updateTag({ property, content });
  }

  private setCanonical(url: string | null): void {
    const links = Array.from(this.document.head.querySelectorAll('link[rel="canonical"]'));
    if (url === null) {
      for (const link of links) link.remove();
      return;
    }
    const [link, ...duplicates] = links;
    for (const duplicate of duplicates) duplicate.remove();
    if (link) {
      link.setAttribute('href', url);
      return;
    }
    const created = this.document.createElement('link');
    created.setAttribute('rel', 'canonical');
    created.setAttribute('href', url);
    this.document.head.appendChild(created);
  }

  private setJsonLd(head: SeoHeadData, url: string | null): void {
    const existing = this.document.getElementById(SEO_JSONLD_ID);
    if (head.jsonLd === undefined) {
      // No data for this page: keep JSON-LD the document already carries for this very URL (a prerendered page the browser just loaded), drop any other.
      if (existing && existing.getAttribute(JSONLD_URL_ATTR) !== url) existing.remove();
      return;
    }
    const element = existing ?? this.document.createElement('script');
    element.setAttribute('type', 'application/ld+json');
    element.setAttribute('id', SEO_JSONLD_ID);
    element.setAttribute(JSONLD_URL_ATTR, url ?? '');
    // `<` is escaped so the data can never close the script element early.
    element.textContent = JSON.stringify(head.jsonLd).replace(/</g, '\\u003c');
    if (!existing) this.document.head.appendChild(element);
  }
}
