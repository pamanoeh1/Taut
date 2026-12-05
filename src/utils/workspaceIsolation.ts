import type { BioProfile, UserRole } from '../types/shortlink';

export const DEFAULT_WORKSPACE_ID = 'default';
export const DEFAULT_WORKSPACE_NAME = 'Ruang Utama';

export function normalizeWorkspaceId(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function validateWorkspaceInput(
  name: string,
  requestedId?: string
): { valid: boolean; id: string; name: string; error?: string } {
  const cleanName = String(name || '').trim();
  if (cleanName.length < 2 || cleanName.length > 60) {
    return {
      valid: false,
      id: '',
      name: '',
      error: 'Nama ruangan/database harus 2–60 karakter.',
    };
  }
  const cleanId = normalizeWorkspaceId(requestedId || cleanName);
  if (!/^[a-z0-9][a-z0-9_-]{1,47}$/.test(cleanId)) {
    return {
      valid: false,
      id: '',
      name: cleanName,
      error: 'ID ruangan harus 2–48 karakter (huruf kecil, angka, strip, garis bawah).',
    };
  }
  return { valid: true, id: cleanId, name: cleanName };
}

export function canManageWorkspaces(role: UserRole): boolean {
  return role === 'super_admin';
}

export function resolveEffectiveWorkspaceId(
  user: { role: UserRole; workspaceId?: string } | null | undefined,
  requestedWorkspaceId?: string
): string {
  if (!user) return DEFAULT_WORKSPACE_ID;
  const assigned = String(user.workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  if (user.role === 'super_admin' && requestedWorkspaceId && requestedWorkspaceId.trim()) {
    return requestedWorkspaceId.trim();
  }
  return assigned;
}

export function filterByWorkspace<T extends { workspaceId?: string }>(
  items: T[],
  workspaceId: string
): T[] {
  const target = workspaceId || DEFAULT_WORKSPACE_ID;
  return items.filter((item) => (item.workspaceId || DEFAULT_WORKSPACE_ID) === target);
}

export function sanitizeBioProfileForDashboard(profile: BioProfile): BioProfile {
  return {
    ...profile,
    workspaceId: profile.workspaceId || DEFAULT_WORKSPACE_ID,
    items: (profile.items || []).map((item) => ({
      id: item.id,
      ownerId: item.ownerId,
      title: item.title,
      url: item.url,
      badge: item.badge,
      hasPassword: Boolean(item.hasPassword),
      passwordHash: '',
      order: item.order,
      clicks: item.clicks,
      isActive: item.isActive,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })),
  };
}

export function maskProtectedBioProfileForPublic(profile: BioProfile): BioProfile {
  return {
    ...profile,
    workspaceId: profile.workspaceId || DEFAULT_WORKSPACE_ID,
    items: (profile.items || []).map((item) => ({
      id: item.id,
      ownerId: item.ownerId,
      title: item.title,
      url: item.hasPassword ? '' : item.url,
      badge: item.badge,
      hasPassword: Boolean(item.hasPassword),
      passwordHash: '',
      order: item.order,
      clicks: item.clicks,
      isActive: item.isActive,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })),
  };
}
