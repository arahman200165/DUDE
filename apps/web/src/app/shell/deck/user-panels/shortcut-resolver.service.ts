import { Injectable, computed, inject } from '@angular/core';
import { Router } from '@angular/router';
import type { ShortcutTarget, ShortcutTargetKind } from "@dude-devtools/domain/core/home-layout/user-content.model";
import { PlatformService } from '../../../core/platform/platform.service';
import { ToolLauncherService } from '../../../core/registry/tool-launcher.service';
import { ToolRegistryService } from '../../../core/registry/tool-registry.service';
import { COMMAND_SOURCE, PaletteCommand } from '../../../shared/models/command-source.model';
import { SAVESPHERE } from '../../../core/savesphere/savesphere.token';
import { SHELL_DESTINATIONS } from '../../navigation-command-source';
import { CORE_SETTINGS_SECTIONS, SettingsSectionAvailability, settingsSectionAvailability } from '../../settings/settings-sections';

export interface ShortcutInfo {
  readonly title: string;
  readonly description: string;
  readonly available: boolean;
  /** Why it is unavailable (missing target or desktop-only); shown as the chip's tooltip. */
  readonly reason?: string;
}

export interface ShortcutOption {
  readonly ref: string;
  readonly title: string;
  readonly description: string;
}

/** Command kinds that can be pinned: `recent` entries are ephemeral, and tools have their own kind. */
const PINNABLE_COMMAND_KINDS: readonly PaletteCommand['kind'][] = ['navigation', 'pipeline', 'workspace', 'project', 'native', 'preference'];

/**
 * Resolves a shortcut panel's stored references to their authoritative owners: tools via the
 * registry, destinations via `SHELL_DESTINATIONS`, settings sections via the core list and the
 * registry's contributed sections, commands via the live `COMMAND_SOURCE` feed. It copies nothing
 * and **runs nothing on its own** — `run` is called only from a user's click, and commands keep
 * whatever confirmation their own `execute()` performs. A missing target resolves to an
 * unavailable chip rather than throwing.
 */
@Injectable({ providedIn: 'root' })
export class ShortcutResolverService {
  private readonly registry = inject(ToolRegistryService);
  private readonly launcher = inject(ToolLauncherService);
  private readonly router = inject(Router);
  private readonly saveSphere = inject(SAVESPHERE);
  private readonly platform = inject(PlatformService);
  private readonly sources = inject(COMMAND_SOURCE, { optional: true }) ?? [];

  private readonly commandIndex = computed(() => new Map(this.sources.flatMap((s) => s.commands()).map((c) => [c.id, c])));

  /** The shell destinations this host has (SaveSphere, exception #15, only where its port is available). */
  private destinations(): typeof SHELL_DESTINATIONS {
    return SHELL_DESTINATIONS.filter((d) => d.requires !== 'savesphere' || this.saveSphere.available);
  }

  resolve(target: ShortcutTarget): ShortcutInfo {
    switch (target.kind) {
      case 'tool': {
        const tool = this.registry.getById(target.ref);
        return tool ? this.ok(tool.title, tool.description) : this.missing('This tool is no longer available.');
      }
      case 'destination': {
        const dest = this.destinations().find((d) => d.id === target.ref);
        return dest ? this.ok(dest.title, 'App page') : this.missing('This page is no longer available.');
      }
      case 'settings': {
        const section = this.settingsSection(target.ref);
        if (!section) return this.missing('This settings section is no longer available.');
        if (section.availability === 'hidden') return this.missing('This settings section is not available here.');
        return section.availability === 'desktop-only' ? this.desktopOnly(section.title) : this.ok(section.title, 'Settings');
      }
      case 'command': {
        const command = this.commandIndex().get(target.ref);
        if (!command) return this.missing('This action is no longer available.');
        return command.desktopOnly && !this.platform.isDesktop() ? this.desktopOnly(command.title) : this.ok(command.title, command.description ?? 'Action');
      }
    }
  }

  /** Explicit user action only. Resolves to false when the target is unavailable. */
  async run(target: ShortcutTarget): Promise<boolean> {
    if (!this.resolve(target).available) return false;
    switch (target.kind) {
      case 'tool': {
        const tool = this.registry.getById(target.ref);
        if (!tool) return false;
        this.launcher.open(tool);
        return true;
      }
      case 'destination': {
        const dest = this.destinations().find((d) => d.id === target.ref);
        if (!dest) return false;
        await this.router.navigateByUrl(dest.url);
        return true;
      }
      case 'settings': {
        await this.router.navigateByUrl(`/settings/${target.ref}`);
        return true;
      }
      case 'command': {
        const command = this.commandIndex().get(target.ref);
        if (!command) return false;
        await command.execute();
        return true;
      }
    }
  }

  /** Candidates for the editor's picker, filtered by a free-text query. */
  options(kind: ShortcutTargetKind, query: string, limit = 8): readonly ShortcutOption[] {
    const q = query.trim().toLowerCase();
    const all = this.allOptions(kind);
    if (!q) return all.slice(0, limit);
    // Title matches first (prefix before substring), then description/id matches, each in registry order.
    const rank = (o: ShortcutOption): number => {
      const title = o.title.toLowerCase();
      if (title.startsWith(q)) return 0;
      if (title.includes(q)) return 1;
      return `${o.description} ${o.ref}`.toLowerCase().includes(q) ? 2 : 3;
    };
    return all
      .map((option, index) => ({ option, index, score: rank(option) }))
      .filter((r) => r.score < 3)
      .sort((a, b) => a.score - b.score || a.index - b.index)
      .slice(0, limit)
      .map((r) => r.option);
  }

  private allOptions(kind: ShortcutTargetKind): readonly ShortcutOption[] {
    switch (kind) {
      case 'tool':
        return this.registry.getAll().map((t) => ({ ref: t.id, title: t.title, description: t.description }));
      case 'destination':
        return this.destinations().map((d) => ({ ref: d.id, title: d.title, description: 'App page' }));
      case 'settings':
        return [
          ...CORE_SETTINGS_SECTIONS.filter((s) => settingsSectionAvailability(s.hosts, this.platform.hostKind) === 'available').map((s) => ({ ref: s.id, title: `Settings: ${s.title}`, description: 'Settings' })),
          ...this.registry.settingsSections().map((s) => ({ ref: `tools/${s.toolId}`, title: `Settings: ${s.toolTitle}`, description: 'Tool settings' })),
        ];
      case 'command':
        return [...this.commandIndex().values()]
          .filter((c) => PINNABLE_COMMAND_KINDS.includes(c.kind) && (!c.desktopOnly || this.platform.isDesktop()))
          .map((c) => ({ ref: c.id, title: c.title, description: c.description ?? c.kind }));
    }
  }

  private settingsSection(ref: string): { title: string; availability: SettingsSectionAvailability } | undefined {
    const core = CORE_SETTINGS_SECTIONS.find((s) => s.id === ref);
    if (core) return { title: core.title, availability: settingsSectionAvailability(core.hosts, this.platform.hostKind) };
    if (!ref.startsWith('tools/')) return undefined;
    const tool = this.registry.settingsSections().find((s) => s.toolId === ref.slice('tools/'.length));
    return tool && { title: tool.title, availability: tool.desktopOnly === true && !this.platform.isDesktop() ? 'desktop-only' : 'available' };
  }

  private ok(title: string, description: string): ShortcutInfo {
    return { title, description, available: true };
  }
  private missing(reason: string): ShortcutInfo {
    return { title: 'Unavailable shortcut', description: '', available: false, reason };
  }
  private desktopOnly(title: string): ShortcutInfo {
    return { title, description: '', available: false, reason: 'Needs the DUDE-DevTools desktop app.' };
  }
}
