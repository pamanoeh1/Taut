import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BioProfile, ShortLinkItem } from '../types/shortlink.ts';
import {
  canManageWorkspaces,
  DEFAULT_WORKSPACE_ID,
  filterByWorkspace,
  maskProtectedBioProfileForPublic,
  resolveEffectiveWorkspaceId,
  sanitizeBioProfileForDashboard,
  validateWorkspaceInput,
} from './workspaceIsolation.ts';

describe('workspaceIsolation & bio password masking', () => {
  it('validates and normalizes workspace room names and IDs', () => {
    const ok = validateWorkspaceInput('Tim Marketing Jakarta');
    assert.equal(ok.valid, true);
    assert.equal(ok.id, 'tim-marketing-jakarta');

    const bad = validateWorkspaceInput('A');
    assert.equal(bad.valid, false);
  });

  it('locks member accounts to their assigned workspace while allowing super_admin switching', () => {
    assert.equal(canManageWorkspaces('super_admin'), true);
    assert.equal(canManageWorkspaces('member'), false);

    assert.equal(
      resolveEffectiveWorkspaceId({ role: 'member', workspaceId: 'ruang-a' }, 'ruang-b'),
      'ruang-a'
    );
    assert.equal(
      resolveEffectiveWorkspaceId({ role: 'super_admin', workspaceId: 'default' }, 'ruang-b'),
      'ruang-b'
    );
    assert.equal(resolveEffectiveWorkspaceId({ role: 'member' }), DEFAULT_WORKSPACE_ID);
  });

  it('filters links by workspaceId cleanly while treating missing workspaceId as default', () => {
    const sample = [
      { slug: 'a', workspaceId: 'ruang-a' },
      { slug: 'b', workspaceId: 'ruang-b' },
      { slug: 'c' },
    ] as ShortLinkItem[];

    assert.deepEqual(
      filterByWorkspace(sample, 'ruang-a').map((x) => x.slug),
      ['a']
    );
    assert.deepEqual(
      filterByWorkspace(sample, 'default').map((x) => x.slug),
      ['c']
    );
  });

  it('strips password hashes on dashboard and hides protected URLs on public bio fetch', () => {
    const rawProfile: BioProfile = {
      handle: 'brand',
      ownerId: 'admin',
      workspaceId: 'default',
      displayName: 'Brand',
      bio: '',
      theme: 'cobalt',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      items: [
        {
          id: '1',
          ownerId: 'admin',
          title: 'VIP Link',
          url: 'https://secret.example.com/vip',
          hasPassword: true,
          passwordHash: 'secret-digest',
          order: 0,
          clicks: 5,
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: '2',
          ownerId: 'admin',
          title: 'Public Link',
          url: 'https://public.example.com',
          hasPassword: false,
          passwordHash: '',
          order: 1,
          clicks: 10,
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    };

    const dash = sanitizeBioProfileForDashboard(rawProfile);
    assert.equal(dash.items[0].passwordHash, '');
    assert.equal(dash.items[0].url, 'https://secret.example.com/vip');
    assert.equal(dash.items[0].hasPassword, true);

    const pub = maskProtectedBioProfileForPublic(rawProfile);
    assert.equal(pub.items[0].passwordHash, '');
    assert.equal(pub.items[0].url, '');
    assert.equal(pub.items[0].hasPassword, true);
    assert.equal(pub.items[1].url, 'https://public.example.com');
  });
});
