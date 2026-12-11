import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../app/AuthContext';

interface AdminOverview {
  users: { total: number; active: number; suspended: number; admins: number };
  interviews: { total: number; completed: number };
  providerCapacity: Array<{
    provider: string;
    dayKey: string;
    requestsUsed: number;
    tokensUsed: number;
    inFlight: number;
    exhaustedUntil: string | null;
  }>;
}

interface AdminUserRow {
  id: string;
  email: string;
  displayName: string | null;
  role: string;
  accountStatus: string;
  emailVerified: boolean;
}

interface AdminInviteRow {
  inviteId: string;
  email: string;
  kind: string;
  expiresAt: string;
  redeemedAt: string | null;
  revokedAt: string | null;
  reason: string;
}

export function AdminPage() {
  const { getAccessToken } = useAuth();
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [invites, setInvites] = useState<AdminInviteRow[]>([]);
  const [search, setSearch] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [issuedCode, setIssuedCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadAll = useCallback(async (q = '') => {
    const token = getAccessToken();
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const [ovResp, uResp, iResp] = await Promise.all([
        fetch('/api/v1/admin/overview', { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' }),
        fetch(`/api/v1/admin/users?q=${encodeURIComponent(q)}`, {
          headers: { Authorization: `Bearer ${token}` },
          credentials: 'include',
        }),
        fetch('/api/v1/admin/invites', { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' }),
      ]);
      if (ovResp.status === 403 || uResp.status === 403) {
        setError('Administrator authorization required. Only verified ADMIN accounts can access this console.');
        setLoading(false);
        return;
      }
      if (ovResp.ok) setOverview(((await ovResp.json()) as { data: AdminOverview }).data);
      if (uResp.ok) setUsers(((await uResp.json()) as { data: { items: AdminUserRow[] } }).data.items);
      if (iResp.ok) setInvites(((await iResp.json()) as { data: { items: AdminInviteRow[] } }).data.items);
    } catch {
      setError('Failed to load administrator console.');
    } finally {
      setLoading(false);
    }
  }, [getAccessToken]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const toggleStatus = async (user: AdminUserRow) => {
    const token = getAccessToken();
    if (!token) return;
    const action = user.accountStatus === 'ACTIVE' ? 'suspend' : 'reactivate';
    const resp = await fetch(`/api/v1/admin/users/${user.id}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      credentials: 'include',
      body: JSON.stringify({ reason: `Admin ${action} action` }),
    });
    if (resp.ok) {
      setNotice(`User ${user.email} ${action}d.`);
      await loadAll(search);
    }
  };

  const grantVip = async (user: AdminUserRow) => {
    const token = getAccessToken();
    if (!token) return;
    const resp = await fetch(`/api/v1/admin/users/${user.id}/entitlement`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': crypto.randomUUID(),
      },
      credentials: 'include',
      body: JSON.stringify({
        plan: 'VIP',
        startsAt: new Date().toISOString(),
        endsAt: null,
        reason: 'Admin VIP demo grant',
      }),
    });
    if (resp.ok) {
      setNotice(`Granted VIP to ${user.email}.`);
    }
  };

  const issueInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    const token = getAccessToken();
    if (!token || !inviteEmail.trim()) return;
    setIssuedCode(null);
    const resp = await fetch('/api/v1/admin/invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      credentials: 'include',
      body: JSON.stringify({
        email: inviteEmail.trim(),
        kind: 'VIP',
        expiresInDays: 7,
        reason: 'Recruiter / demo VIP invite',
      }),
    });
    if (resp.ok) {
      const body = (await resp.json()) as { data: { code: string } };
      setIssuedCode(body.data.code);
      setInviteEmail('');
      await loadAll(search);
    }
  };

  if (loading) {
    return <main className="max-w-5xl mx-auto p-4 text-sm text-slate-500">Verifying administrator authority…</main>;
  }

  if (error) {
    return (
      <main className="max-w-3xl mx-auto p-6 rounded-xl border border-rose-200 bg-rose-50 text-rose-900 space-y-2">
        <h1 className="text-lg font-bold">Unauthorized</h1>
        <p className="text-sm">{error}</p>
      </main>
    );
  }

  return (
    <main className="max-w-5xl mx-auto space-y-6">
      <header>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Administrator Console</h1>
        <p className="mt-1 text-sm text-slate-600">
          Backend-enforced RBAC oversight for users, entitlements, VIP invitations, and provider capacity.
        </p>
      </header>

      {notice && (
        <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-900">
          {notice}
        </div>
      )}

      {overview && (
        <div className="grid gap-4 sm:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs text-slate-500">Users</p>
            <p className="text-2xl font-bold">{overview.users.total}</p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs text-slate-500">Active / Suspended</p>
            <p className="text-2xl font-bold">
              {overview.users.active} / {overview.users.suspended}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs text-slate-500">Interviews (Completed)</p>
            <p className="text-2xl font-bold">
              {overview.interviews.total} ({overview.interviews.completed})
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs text-slate-500">Groq Daily Requests</p>
            <p className="text-2xl font-bold">{overview.providerCapacity[0]?.requestsUsed ?? 0}</p>
          </div>
        </div>
      )}

      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-slate-900">User Management</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadAll(search);
            }}
            className="flex gap-2"
          >
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by email…"
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
            />
            <button type="submit" className="px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-semibold cursor-pointer">
              Search
            </button>
          </form>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2 pr-3">Email</th>
                <th className="py-2 pr-3">Role</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Actions</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className="border-b border-slate-100">
                  <td className="py-2 pr-3 font-medium">{u.email}</td>
                  <td className="py-2 pr-3">{u.role}</td>
                  <td className="py-2 pr-3">{u.accountStatus}</td>
                  <td className="py-2 pr-3 flex gap-2">
                    {u.role !== 'ADMIN' && (
                      <>
                        <button
                          type="button"
                          onClick={() => void toggleStatus(u)}
                          className="text-blue-700 hover:underline cursor-pointer"
                        >
                          {u.accountStatus === 'ACTIVE' ? 'Suspend' : 'Reactivate'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void grantVip(u)}
                          className="text-emerald-700 hover:underline cursor-pointer"
                        >
                          Grant VIP
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
        <h2 className="text-base font-semibold text-slate-900">VIP &amp; Registration Invitations</h2>
        <form onSubmit={(e) => void issueInvite(e)} className="flex flex-col sm:flex-row gap-2">
          <input
            type="email"
            required
            value={inviteEmail}
            onChange={(e) => setInviteEmail(e.target.value)}
            placeholder="recipient@example.com"
            className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
          <button type="submit" className="px-4 py-2 rounded-lg bg-[#2563EB] text-white text-sm font-semibold cursor-pointer">
            Issue VIP Invite
          </button>
        </form>
        {issuedCode && (
          <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs text-blue-950">
            One-time invite code (share securely with recipient): <code className="font-mono font-bold">{issuedCode}</code>
          </div>
        )}
        <div className="space-y-1 text-xs text-slate-600">
          {invites.map((inv) => (
            <div key={inv.inviteId} className="flex justify-between border-b border-slate-100 py-1.5">
              <span>
                {inv.email} ({inv.kind})
              </span>
              <span>
                {inv.redeemedAt ? 'Redeemed' : inv.revokedAt ? 'Revoked' : `Expires ${new Date(inv.expiresAt).toLocaleDateString()}`}
              </span>
            </div>
          ))}
        </div>
      </section>
    </main>
  );
}
