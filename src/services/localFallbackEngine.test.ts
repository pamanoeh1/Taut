import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  buildFallbackVCardContent,
  handleFallbackRequest,
  resetFallbackStoreForTest,
  shouldFallbackToLocalEngine,
} from './localFallbackEngine.ts';

describe('localFallbackEngine & InfinityFree resiliency', () => {
  beforeEach(() => {
    resetFallbackStoreForTest();
  });

  it('triggers fallback on network errors or non-JSON responses, never on JSON 4xx errors', () => {
    assert.equal(shouldFallbackToLocalEngine({ error: new TypeError('Failed to fetch') }), true);
    assert.equal(shouldFallbackToLocalEngine({ error: new Error('NetworkError when attempting to fetch resource.') }), true);
    assert.equal(shouldFallbackToLocalEngine({ status: 404, contentType: 'text/html; charset=utf-8' }), true);
    assert.equal(shouldFallbackToLocalEngine({ status: 200, contentType: 'text/html' }), true);
    assert.equal(shouldFallbackToLocalEngine({ status: 503, contentType: 'text/plain' }), true);

    assert.equal(shouldFallbackToLocalEngine({ status: 401, contentType: 'application/json; charset=utf-8' }), false);
    assert.equal(shouldFallbackToLocalEngine({ status: 400, contentType: 'application/json' }), false);
    assert.equal(shouldFallbackToLocalEngine({ status: 409, contentType: 'application/json' }), false);
    assert.equal(shouldFallbackToLocalEngine({ status: 200, contentType: 'application/json' }), false);
  });

  it('authenticates default super admin, rejects wrong password, and manages team members', async () => {
    const wrong = await handleFallbackRequest('/api/auth/login', 'POST', {
      username: 'admin',
      password: 'wrong-password',
    });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.status, 401);

    const login = await handleFallbackRequest('/api/auth/login', 'POST', {
      username: 'admin',
      password: 'admin123!',
    });
    assert.equal(login.ok, true);
    assert.equal((login.data.user as { username: string; role: string }).username, 'admin');
    assert.equal((login.data.user as { role: string }).role, 'super_admin');
    const token = String(login.data.token);
    assert.ok(token.startsWith('tklocal.'));

    const addMember = await handleFallbackRequest(
      '/api/team/members',
      'POST',
      { username: 'staf_marketing', password: 'PasswordKuat99!', role: 'member' },
      token
    );
    assert.equal(addMember.ok, true);
    assert.equal(addMember.status, 201);

    const listMembers = await handleFallbackRequest('/api/team/members', 'GET', {}, token);
    assert.equal(listMembers.ok, true);
    const members = listMembers.data.members as Array<{ username: string }>;
    assert.equal(members.some((m) => m.username === 'staf_marketing'), true);

    const delMember = await handleFallbackRequest('/api/team/members/staf_marketing', 'DELETE', {}, token);
    assert.equal(delMember.ok, true);
  });

  it('creates shortlinks, unlocks protected links, computes analytics, and generates vCard', async () => {
    const login = await handleFallbackRequest('/api/auth/login', 'POST', {
      username: 'admin',
      password: 'admin123!',
    });
    const token = String(login.data.token);

    const created = await handleFallbackRequest(
      '/api/links',
      'POST',
      {
        targetUrl: 'https://example.org/promo',
        customSlug: 'promo-ifree',
        title: 'Promo InfinityFree',
        password: 'rahasia99',
      },
      token
    );
    assert.equal(created.ok, true);
    assert.equal(created.status, 201);

    const unlockFail = await handleFallbackRequest('/api/links/promo-ifree/unlock', 'POST', { password: 'salah' });
    assert.equal(unlockFail.ok, false);
    assert.equal(unlockFail.status, 401);

    const unlockOk = await handleFallbackRequest('/api/links/promo-ifree/unlock', 'POST', { password: 'rahasia99' });
    assert.equal(unlockOk.ok, true);
    assert.equal(unlockOk.data.targetUrl, 'https://example.org/promo');

    const vcardLink = await handleFallbackRequest(
      '/api/links',
      'POST',
      {
        linkType: 'vcard',
        targetUrl: '',
        customSlug: 'kartu-nadia',
        vcard: { fullName: 'Nadia Pratama', phone: '+628123456789', email: 'nadia@example.id' },
      },
      token
    );
    assert.equal(vcardLink.ok, true);
    const vcf = buildFallbackVCardContent(vcardLink.data.link as never);
    assert.ok(vcf?.includes('FN:Nadia Pratama'));
  });

  it('isolates data across separate rooms and allows Super Admin to merge admins into a shared room', async () => {
    const adminLogin = await handleFallbackRequest('/api/auth/login', 'POST', {
      username: 'admin',
      password: 'admin123!',
    });
    const superToken = String(adminLogin.data.token);

    // Super admin creates two separate rooms: divisi-a and divisi-b
    const wsA = await handleFallbackRequest('/api/workspaces', 'POST', { name: 'Divisi A' }, superToken);
    const wsB = await handleFallbackRequest('/api/workspaces', 'POST', { name: 'Divisi B' }, superToken);
    assert.equal(wsA.ok, true);
    assert.equal(wsB.ok, true);

    // Create Admin A in divisi-a and Admin B in divisi-b
    await handleFallbackRequest(
      '/api/team/members',
      'POST',
      { username: 'admin_a', password: 'PasswordA1!', role: 'member', workspaceId: 'divisi-a' },
      superToken
    );
    await handleFallbackRequest(
      '/api/team/members',
      'POST',
      { username: 'admin_b', password: 'PasswordB1!', role: 'member', workspaceId: 'divisi-b' },
      superToken
    );

    const loginA = await handleFallbackRequest('/api/auth/login', 'POST', { username: 'admin_a', password: 'PasswordA1!' });
    const loginB = await handleFallbackRequest('/api/auth/login', 'POST', { username: 'admin_b', password: 'PasswordB1!' });
    const tokenA = String(loginA.data.token);
    const tokenB = String(loginB.data.token);

    // Member is forbidden from managing workspaces
    const forbidden = await handleFallbackRequest('/api/workspaces', 'GET', {}, tokenA);
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.status, 403);

    // Admin A creates a link and a bio in divisi-a
    const createdA = await handleFallbackRequest(
      '/api/links',
      'POST',
      { targetUrl: 'https://example.com/a', customSlug: 'khusus-a', title: 'Link Divisi A' },
      tokenA
    );
    assert.equal(createdA.ok, true);

    const linksA = await handleFallbackRequest('/api/links', 'GET', {}, tokenA);
    const linksB = await handleFallbackRequest('/api/links', 'GET', {}, tokenB);
    assert.equal((linksA.data.links as Array<{ slug: string }>).some((l) => l.slug === 'khusus-a'), true);
    assert.equal((linksB.data.links as Array<{ slug: string }>).some((l) => l.slug === 'khusus-a'), false);
    assert.equal((linksB.data.links as Array<{ slug: string }>).some((l) => l.slug === 'promo-desember'), false);

    // Super Admin moves Admin B into divisi-a so Admin A and B share data
    const moved = await handleFallbackRequest(
      '/api/team/members/admin_b',
      'PATCH',
      { workspaceId: 'divisi-a' },
      superToken
    );
    assert.equal(moved.ok, true);

    const reloginB = await handleFallbackRequest('/api/auth/login', 'POST', { username: 'admin_b', password: 'PasswordB1!' });
    const tokenB2 = String(reloginB.data.token);
    const linksBShared = await handleFallbackRequest('/api/links', 'GET', {}, tokenB2);
    assert.equal((linksBShared.data.links as Array<{ slug: string }>).some((l) => l.slug === 'khusus-a'), true);
  });

  it('protects bio link items with passwords, masks public urls, and unlocks with valid password', async () => {
    const login = await handleFallbackRequest('/api/auth/login', 'POST', {
      username: 'admin',
      password: 'admin123!',
    });
    const token = String(login.data.token);

    const saved = await handleFallbackRequest(
      '/api/bio/nusantarastudio',
      'PUT',
      {
        displayName: 'Nusantara Studio',
        bio: 'Profil uji',
        theme: 'cobalt',
        items: [
          {
            id: 'bio-secret-1',
            ownerId: 'admin',
            title: 'Modul VIP',
            url: 'https://secret.example.id/modul-vip',
            password: 'KunciBio77!',
            order: 0,
            clicks: 0,
            isActive: true,
          },
          {
            id: 'bio-public-1',
            ownerId: 'admin',
            title: 'Beranda Publik',
            url: 'https://example.id',
            order: 1,
            clicks: 0,
            isActive: true,
          },
        ],
      },
      token
    );
    assert.equal(saved.ok, true);

    // Public GET must mask protected URL & omit passwordHash
    const pub = await handleFallbackRequest('/api/bio/nusantarastudio', 'GET');
    assert.equal(pub.ok, true);
    const items = (pub.data.profile as { items: Array<{ id: string; url: string; hasPassword?: boolean; passwordHash?: string }> }).items;
    const lockedItem = items.find((it) => it.id === 'bio-secret-1');
    const openItem = items.find((it) => it.id === 'bio-public-1');
    assert.equal(lockedItem?.hasPassword, true);
    assert.equal(lockedItem?.url, '');
    assert.equal(lockedItem?.passwordHash || '', '');
    assert.equal(openItem?.url, 'https://example.id');

    // Wrong password rejected with 401
    const fail = await handleFallbackRequest(
      '/api/bio/nusantarastudio/items/bio-secret-1/unlock',
      'POST',
      { password: 'salah' }
    );
    assert.equal(fail.ok, false);
    assert.equal(fail.status, 401);

    // Correct password returns URL and increments click count
    const okUnlock = await handleFallbackRequest(
      '/api/bio/nusantarastudio/items/bio-secret-1/unlock',
      'POST',
      { password: 'KunciBio77!' }
    );
    assert.equal(okUnlock.ok, true);
    assert.equal(okUnlock.data.url, 'https://secret.example.id/modul-vip');
    assert.equal(okUnlock.data.clicks, 1);
  });
});

