import React, { useEffect, useState } from 'react';
import { ArrowLeft, ExternalLink, Lock, User, X } from 'lucide-react';
import type { BioLinkEntry, BioProfile } from '../types/shortlink';
import { apiFetchBio, apiRecordBioClick, apiUnlockBioItem } from '../services/shortlinkStore';

interface PublicBioPageProps {
  handle: string;
  onBackHome: () => void;
}

export const PublicBioPage: React.FC<PublicBioPageProps> = ({ handle, onBackHome }) => {
  const [profile, setProfile] = useState<BioProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [bgFailed, setBgFailed] = useState(false);

  const [unlockItem, setUnlockItem] = useState<BioLinkEntry | null>(null);
  const [unlockPassword, setUnlockPassword] = useState('');
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setAvatarFailed(false);
    setBgFailed(false);
    setUnlockItem(null);
    apiFetchBio(handle)
      .then((p) => {
        if (!cancelled) setProfile(p);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Profil tidak ditemukan.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [handle]);

  const templateId = profile?.templateId || 'minimal-card';

  const themeClasses =
    templateId === 'dark-terminal'
      ? {
          bg: 'bg-slate-950 text-slate-100 font-mono',
          btn: 'bg-slate-900 text-emerald-300 border border-emerald-500/40 hover:bg-slate-800',
        }
      : profile?.theme === 'slate'
      ? { bg: 'bg-slate-900 text-white', btn: 'bg-white text-slate-900 hover:bg-slate-100' }
      : profile?.theme === 'emerald'
      ? { bg: 'bg-emerald-950 text-white', btn: 'bg-emerald-500 text-slate-950 hover:bg-emerald-400' }
      : profile?.theme === 'amber'
      ? { bg: 'bg-stone-100 text-stone-900', btn: 'bg-stone-900 text-white hover:bg-stone-800' }
      : { bg: 'bg-slate-50 text-slate-900', btn: 'bg-blue-800 text-white hover:bg-blue-900' };

  const hasValidBgImage = Boolean(profile?.backgroundImageUrl?.trim() && !bgFailed);
  const overlayCls = hasValidBgImage
    ? profile?.backgroundOverlay === 'light'
      ? 'bg-white/80 text-slate-900'
      : profile?.backgroundOverlay === 'none'
      ? 'bg-transparent text-white drop-shadow'
      : 'bg-slate-950/65 text-white'
    : '';

  const activeItems = (profile?.items || []).filter((i) => i.isActive);

  const openUnlockPrompt = (item: BioLinkEntry) => {
    setUnlockItem(item);
    setUnlockPassword('');
    setUnlockError(null);
  };

  const handleUnlockSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile || !unlockItem) return;
    setUnlockError(null);
    if (!unlockPassword.trim()) {
      setUnlockError('Masukkan kata sandi terlebih dahulu.');
      return;
    }
    setUnlocking(true);
    try {
      const res = await apiUnlockBioItem(profile.handle, unlockItem.id, unlockPassword);
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((it) =>
                it.id === unlockItem.id ? { ...it, clicks: res.clicks || it.clicks + 1 } : it
              ),
            }
          : prev
      );
      window.location.href = res.url;
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : 'Kata sandi tautan bio salah.');
    } finally {
      setUnlocking(false);
    }
  };

  return (
    <div className={`relative min-h-screen overflow-hidden ${hasValidBgImage ? '' : themeClasses.bg}`}>
      {hasValidBgImage && profile?.backgroundImageUrl && (
        <img
          src={profile.backgroundImageUrl}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setBgFailed(true)}
          className="fixed inset-0 w-full h-full object-cover"
        />
      )}

      <div className={`relative z-10 min-h-screen flex flex-col items-center justify-center px-4 py-12 ${overlayCls}`}>
        {loading ? (
          <p className="text-sm opacity-75">Memuat profil Link in Bio...</p>
        ) : error || !profile ? (
          <div className="max-w-sm w-full bg-white text-slate-900 border border-slate-200 rounded-xl p-6 text-center space-y-3">
            <h1 className="font-display text-lg font-bold">Profil Tidak Ditemukan</h1>
            <p className="text-sm text-slate-600">{error}</p>
            <button
              type="button"
              onClick={onBackHome}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-800 hover:underline"
            >
              <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Kembali ke TautKilat</span>
            </button>
          </div>
        ) : (
          <main className="w-full max-w-md flex flex-col items-center text-center">
            <div className="w-24 h-24 rounded-full overflow-hidden border-2 border-white/80 bg-slate-200 flex items-center justify-center shadow-sm">
              {profile.avatarUrl && !avatarFailed ? (
                <img
                  src={profile.avatarUrl}
                  alt={profile.displayName}
                  referrerPolicy="no-referrer"
                  onError={() => setAvatarFailed(true)}
                  className="w-full h-full object-cover object-top"
                />
              ) : (
                <User className="w-10 h-10 text-slate-500" aria-hidden="true" />
              )}
            </div>

            <h1 className="mt-4 font-display text-2xl font-bold tracking-tight">{profile.displayName}</h1>
            <p className="text-xs font-mono opacity-80 mt-1">
              @{profile.handle}
              {profile.customDomain ? ` · ${profile.customDomain}` : ''}
            </p>
            <p className="mt-2.5 text-sm opacity-90 max-w-sm leading-relaxed">{profile.bio}</p>

            {templateId === 'creator-grid' ? (
              <div className="mt-8 w-full grid grid-cols-2 gap-3">
                {activeItems.map((item) =>
                  item.hasPassword ? (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => openUnlockPrompt(item)}
                      className={`p-4 text-left rounded-xl text-sm font-semibold transition-colors flex flex-col justify-between min-h-24 ${themeClasses.btn}`}
                    >
                      <span className="flex items-start justify-between gap-1.5">
                        <span>{item.title}</span>
                        <Lock className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                      </span>
                      <span className="text-[11px] opacity-75 font-mono mt-2">
                        {item.badge || 'Terkunci'}
                      </span>
                    </button>
                  ) : (
                    <a
                      key={item.id}
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => apiRecordBioClick(profile.handle, item.id)}
                      className={`p-4 text-left rounded-xl text-sm font-semibold transition-colors flex flex-col justify-between min-h-24 ${themeClasses.btn}`}
                    >
                      <span>{item.title}</span>
                      <span className="text-[11px] opacity-75 font-mono mt-2">{item.badge || 'Kunjungi'}</span>
                    </a>
                  )
                )}
              </div>
            ) : templateId === 'product-showcase' ? (
              <div className="mt-8 w-full space-y-3">
                {activeItems.map((item) =>
                  item.hasPassword ? (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => openUnlockPrompt(item)}
                      className={`flex items-center justify-between gap-3 w-full px-5 py-3.5 text-left rounded-xl text-sm font-semibold transition-colors ${themeClasses.btn}`}
                    >
                      <div className="min-w-0">
                        <div className="truncate flex items-center gap-1.5">
                          <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          <span>{item.title}</span>
                        </div>
                        {item.badge && <div className="text-[11px] opacity-80 font-mono mt-0.5">{item.badge}</div>}
                      </div>
                      <Lock className="w-4 h-4 shrink-0 opacity-80" aria-hidden="true" />
                    </button>
                  ) : (
                    <a
                      key={item.id}
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => apiRecordBioClick(profile.handle, item.id)}
                      className={`flex items-center justify-between gap-3 w-full px-5 py-3.5 text-left rounded-xl text-sm font-semibold transition-colors ${themeClasses.btn}`}
                    >
                      <div className="min-w-0">
                        <div className="truncate">{item.title}</div>
                        {item.badge && <div className="text-[11px] opacity-80 font-mono mt-0.5">{item.badge}</div>}
                      </div>
                      <ExternalLink className="w-4 h-4 shrink-0 opacity-80" aria-hidden="true" />
                    </a>
                  )
                )}
              </div>
            ) : (
              <div className="mt-8 w-full space-y-3">
                {activeItems.map((item) =>
                  item.hasPassword ? (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => openUnlockPrompt(item)}
                      className={`flex items-center justify-center gap-2 w-full px-5 py-3.5 rounded-xl text-sm font-semibold transition-colors ${themeClasses.btn}`}
                    >
                      <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>{templateId === 'dark-terminal' ? `> ${item.title}` : item.title}</span>
                    </button>
                  ) : (
                    <a
                      key={item.id}
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => apiRecordBioClick(profile.handle, item.id)}
                      className={`block w-full px-5 py-3.5 rounded-xl text-sm font-semibold transition-colors ${themeClasses.btn}`}
                    >
                      {templateId === 'dark-terminal' ? `> ${item.title}` : item.title}
                    </a>
                  )
                )}
              </div>
            )}

            <button
              type="button"
              onClick={onBackHome}
              className="mt-10 inline-flex items-center gap-1.5 text-xs opacity-75 hover:opacity-100"
            >
              <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Dikelola dengan TautKilat</span>
            </button>
          </main>
        )}
      </div>

      {unlockItem && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="bio-unlock-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
        >
          <div className="w-full max-w-sm bg-white text-slate-900 rounded-xl border border-slate-200 shadow-lg p-6 space-y-4 text-left">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="p-2 rounded-lg bg-amber-50 text-amber-800 border border-amber-200">
                  <Lock className="w-4 h-4" aria-hidden="true" />
                </span>
                <div>
                  <h2 id="bio-unlock-title" className="font-display text-sm font-bold text-slate-900">
                    Tautan Bio Terproteksi
                  </h2>
                  <p className="text-xs text-slate-600 truncate max-w-[220px]">{unlockItem.title}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setUnlockItem(null)}
                aria-label="Tutup dialog kata sandi"
                className="p-1 text-slate-500 hover:text-slate-900 rounded"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleUnlockSubmit} className="space-y-3">
              <div>
                <label htmlFor="bio-item-unlock-password" className="block text-xs font-semibold text-slate-700 mb-1">
                  Masukkan Kata Sandi
                </label>
                <input
                  id="bio-item-unlock-password"
                  type="password"
                  autoFocus
                  value={unlockPassword}
                  onChange={(e) => setUnlockPassword(e.target.value)}
                  placeholder="Kata sandi akses tautan..."
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-800"
                />
              </div>

              {unlockError && (
                <div role="alert" className="px-3 py-2 text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg">
                  {unlockError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setUnlockItem(null)}
                  className="px-3 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={unlocking}
                  className="px-4 py-2 text-xs font-semibold text-white bg-blue-800 hover:bg-blue-900 disabled:opacity-60 rounded-lg"
                >
                  {unlocking ? 'Memeriksa...' : 'Buka Tautan'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

