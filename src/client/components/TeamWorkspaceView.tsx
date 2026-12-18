import React, { useCallback, useEffect, useState } from 'react';
import { Building2, MapPin, Plus, Shield, Trash2, UserPlus, Users } from 'lucide-react';
import { apiRequest, ApiError, formatDateTime } from '../lib/api.ts';
import type { RoleRecord, WorkspaceSummary } from '../types/index.ts';

interface BusinessOverview {
  tenantType: string;
  seatQuota: {
    used: number;
    maxUsers: number;
    remaining: number;
  };
  members: {
    membershipId: string;
    userId: string;
    fullName: string;
    email: string;
    status: string;
    roleId: string;
    roleCode: string;
    roleName: string;
    departmentId: string | null;
    departmentName: string | null;
    branchId: string | null;
    branchName: string | null;
    joinedAt: string;
  }[];
  departments: {
    id: string;
    name: string;
    description: string | null;
    managerUserId: string | null;
    managerName: string | null;
    managerEmail: string | null;
    memberCount: number;
    createdAt: string;
  }[];
  branches: {
    id: string;
    name: string;
    location: string | null;
    managerUserId: string | null;
    managerName: string | null;
    managerEmail: string | null;
    memberCount: number;
    createdAt: string;
  }[];
  assignableRoles: {
    id: string;
    code: string;
    name: string;
    scope: string;
    description: string;
  }[];
}

interface TeamWorkspaceViewProps {
  workspace: WorkspaceSummary;
  onWorkspaceMutated: () => Promise<void>;
}

export const TeamWorkspaceView: React.FC<TeamWorkspaceViewProps> = ({
  workspace,
  onWorkspaceMutated,
}) => {
  const [tab, setTab] = useState<'members' | 'departments' | 'branches' | 'rbac'>('members');
  const [overview, setOverview] = useState<BusinessOverview | null>(null);
  const [allRoles, setAllRoles] = useState<RoleRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Invite form
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteRole, setInviteRole] = useState('employee');
  const [inviteDeptId, setInviteDeptId] = useState('');
  const [inviteBranchId, setInviteBranchId] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Department form
  const [deptName, setDeptName] = useState('');
  const [deptDesc, setDeptDesc] = useState('');
  const [deptManagerId, setDeptManagerId] = useState('');

  // Branch form
  const [branchName, setBranchName] = useState('');
  const [branchLocation, setBranchLocation] = useState('');
  const [branchManagerId, setBranchManagerId] = useState('');

  const canManageUsers = workspace.permissions.includes('users.manage');
  const isCompany = workspace.type === 'company';

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ov, rolesRes] = await Promise.all([
        apiRequest<BusinessOverview>('/api/v1/business/overview', { tenantId: workspace.id }),
        apiRequest<{ roles: RoleRecord[] }>('/api/v1/roles'),
      ]);
      setOverview(ov);
      setAllRoles(rolesRes.roles);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load team workspace.');
    } finally {
      setLoading(false);
    }
  }, [workspace.id]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleInviteMember = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest('/api/v1/business/members', {
        method: 'POST',
        tenantId: workspace.id,
        body: {
          email: inviteEmail.trim(),
          fullName: inviteName.trim() || undefined,
          roleCode: inviteRole,
          departmentId: inviteDeptId || null,
          branchId: inviteBranchId || null,
        },
      });
      setInviteEmail('');
      setInviteName('');
      setInviteDeptId('');
      setInviteBranchId('');
      setInviteOpen(false);
      setFeedback('Employee added to workspace.');
      await loadData();
      await onWorkspaceMutated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to invite member.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateMember = async (
    membershipId: string,
    patch: { roleCode?: string; departmentId?: string | null; branchId?: string | null; status?: string },
  ) => {
    setError(null);
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/business/members/${membershipId}`, {
        method: 'PATCH',
        tenantId: workspace.id,
        body: patch,
      });
      setFeedback('Member permissions updated.');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to update member.');
    }
  };

  const handleRemoveMember = async (membershipId: string) => {
    setError(null);
    setFeedback(null);
    try {
      await apiRequest(`/api/v1/business/members/${membershipId}`, {
        method: 'DELETE',
        tenantId: workspace.id,
      });
      setFeedback('Member removed from workspace.');
      await loadData();
      await onWorkspaceMutated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to remove member.');
    }
  };

  const handleCreateDepartment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deptName.trim()) return;
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest('/api/v1/business/departments', {
        method: 'POST',
        tenantId: workspace.id,
        body: {
          name: deptName.trim(),
          description: deptDesc.trim() || null,
          managerUserId: deptManagerId || null,
        },
      });
      setDeptName('');
      setDeptDesc('');
      setDeptManagerId('');
      setFeedback('Department created.');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create department.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteDepartment = async (id: string) => {
    setError(null);
    try {
      await apiRequest(`/api/v1/business/departments/${id}`, {
        method: 'DELETE',
        tenantId: workspace.id,
      });
      setFeedback('Department deleted.');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to delete department.');
    }
  };

  const handleCreateBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!branchName.trim()) return;
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      await apiRequest('/api/v1/business/branches', {
        method: 'POST',
        tenantId: workspace.id,
        body: {
          name: branchName.trim(),
          location: branchLocation.trim() || null,
          managerUserId: branchManagerId || null,
        },
      });
      setBranchName('');
      setBranchLocation('');
      setBranchManagerId('');
      setFeedback('Branch created.');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create branch.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteBranch = async (id: string) => {
    setError(null);
    try {
      await apiRequest(`/api/v1/business/branches/${id}`, {
        method: 'DELETE',
        tenantId: workspace.id,
      });
      setFeedback('Branch deleted.');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to delete branch.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Team, Organization &amp; RBAC
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
            {workspace.name}
            <span className="mx-2" aria-hidden="true">·</span>
            {overview
              ? `${overview.seatQuota.used}/${overview.seatQuota.maxUsers} seats used`
              : 'Loading seats'}
            <span className="mx-2" aria-hidden="true">·</span>
            {overview?.departments.length ?? 0} departments · {overview?.branches.length ?? 0} branches
          </p>
        </div>

        {isCompany && canManageUsers && (
          <button
            type="button"
            onClick={() => setInviteOpen((prev) => !prev)}
            className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white transition-colors inline-flex items-center gap-1.5 whitespace-nowrap self-start sm:self-auto"
          >
            <UserPlus className="w-3.5 h-3.5" />
            <span>Add Employee</span>
          </button>
        )}
      </div>

      {!isCompany && (
        <div className="p-4 rounded-xl bg-slate-100/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400">
          You are viewing a Personal Workspace (1 seat). Switch to or create a Company Workspace from the sidebar switcher to invite employees, configure departments, and manage branches.
        </div>
      )}

      {feedback && (
        <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
          {feedback}
        </div>
      )}
      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {/* Invite Employee Panel */}
      {inviteOpen && isCompany && canManageUsers && (
        <form
          onSubmit={handleInviteMember}
          className="p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Add Employee to {workspace.name}
            </h2>
            <button
              type="button"
              onClick={() => setInviteOpen(false)}
              className="text-xs text-slate-500 hover:text-slate-900 dark:hover:text-white"
            >
              Cancel
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <input
              type="email"
              required
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder="employee@company.com"
              className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
            />
            <input
              type="text"
              value={inviteName}
              onChange={(e) => setInviteName(e.target.value)}
              placeholder="Full Name (optional)"
              className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
            />
            <select
              aria-label="Employee Role"
              value={inviteRole}
              onChange={(e) => setInviteRole(e.target.value)}
              className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
            >
              {(overview?.assignableRoles ?? []).map((r) => (
                <option key={r.code} value={r.code}>
                  {r.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Department"
              value={inviteDeptId}
              onChange={(e) => setInviteDeptId(e.target.value)}
              className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
            >
              <option value="">No Department</option>
              {(overview?.departments ?? []).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Branch"
              value={inviteBranchId}
              onChange={(e) => setInviteBranchId(e.target.value)}
              className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
            >
              <option value="">No Branch</option>
              {(overview?.branches ?? []).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white disabled:opacity-60"
            >
              {submitting ? 'Adding...' : 'Add to Workspace'}
            </button>
          </div>
        </form>
      )}

      {/* Segmented Navigation */}
      <div className="flex items-center gap-1 border-b border-slate-200 dark:border-slate-800 overflow-x-auto">
        {(
          [
            ['members', 'Members', Users],
            ['departments', 'Departments', Building2],
            ['branches', 'Branches', MapPin],
            ['rbac', 'RBAC Policy Matrix', Shield],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`px-4 py-2.5 text-xs font-medium border-b-2 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap ${
              tab === id
                ? 'border-blue-700 text-blue-700 dark:border-blue-400 dark:text-blue-400'
                : 'border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
            }`}
          >
            <Icon className="w-3.5 h-3.5" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {loading && !overview ? (
        <div className="h-48 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
      ) : tab === 'members' ? (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-3 px-4 font-medium">Employee</th>
                <th className="py-3 px-4 font-medium">Role</th>
                <th className="py-3 px-4 font-medium">Department</th>
                <th className="py-3 px-4 font-medium">Branch</th>
                <th className="py-3 px-4 font-medium">Status</th>
                <th className="py-3 px-4 font-medium text-right">Joined</th>
                {isCompany && canManageUsers && (
                  <th className="py-3 px-4 font-medium text-right">Action</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {(overview?.members ?? []).map((m) => (
                <tr key={m.membershipId}>
                  <td className="py-3 px-4">
                    <p className="font-medium text-slate-900 dark:text-white">{m.fullName}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">{m.email}</p>
                  </td>
                  <td className="py-3 px-4 text-xs">
                    {isCompany && canManageUsers ? (
                      <select
                        aria-label={`Role for ${m.email}`}
                        value={m.roleCode}
                        onChange={(e) =>
                          void handleUpdateMember(m.membershipId, { roleCode: e.target.value })
                        }
                        className="px-2 py-1 text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                      >
                        {(overview?.assignableRoles ?? []).map((r) => (
                          <option key={r.code} value={r.code}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-slate-700 dark:text-slate-300">{m.roleName}</span>
                    )}
                  </td>
                  <td className="py-3 px-4 text-xs">
                    {isCompany && canManageUsers ? (
                      <select
                        aria-label={`Department for ${m.email}`}
                        value={m.departmentId ?? ''}
                        onChange={(e) =>
                          void handleUpdateMember(m.membershipId, {
                            departmentId: e.target.value || null,
                          })
                        }
                        className="px-2 py-1 text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                      >
                        <option value="">None</option>
                        {(overview?.departments ?? []).map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-slate-500">{m.departmentName || '—'}</span>
                    )}
                  </td>
                  <td className="py-3 px-4 text-xs">
                    {isCompany && canManageUsers ? (
                      <select
                        aria-label={`Branch for ${m.email}`}
                        value={m.branchId ?? ''}
                        onChange={(e) =>
                          void handleUpdateMember(m.membershipId, {
                            branchId: e.target.value || null,
                          })
                        }
                        className="px-2 py-1 text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
                      >
                        <option value="">None</option>
                        {(overview?.branches ?? []).map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-slate-500">{m.branchName || '—'}</span>
                    )}
                  </td>
                  <td className="py-3 px-4 text-xs capitalize">
                    <span
                      className={
                        m.status === 'active'
                          ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                          : 'text-amber-600 dark:text-amber-400 font-medium'
                      }
                    >
                      {m.status}
                    </span>
                  </td>
                  <td className="py-3 px-4 text-right text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                    {formatDateTime(m.joinedAt)}
                  </td>
                  {isCompany && canManageUsers && (
                    <td className="py-3 px-4 text-right whitespace-nowrap space-x-3">
                      <button
                        type="button"
                        onClick={() =>
                          void handleUpdateMember(m.membershipId, {
                            status: m.status === 'active' ? 'suspended' : 'active',
                          })
                        }
                        className="text-xs font-medium text-blue-700 dark:text-blue-400 hover:underline"
                      >
                        {m.status === 'active' ? 'Suspend' : 'Activate'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRemoveMember(m.membershipId)}
                        className="text-xs font-medium text-red-600 dark:text-red-400 hover:underline"
                      >
                        Remove
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : tab === 'departments' ? (
        <div className="space-y-4">
          {isCompany && canManageUsers && (
            <form
              onSubmit={handleCreateDepartment}
              className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-4 gap-3"
            >
              <input
                type="text"
                required
                minLength={2}
                value={deptName}
                onChange={(e) => setDeptName(e.target.value)}
                placeholder="Department name (e.g. Finance)"
                className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={deptDesc}
                onChange={(e) => setDeptDesc(e.target.value)}
                placeholder="Description (optional)"
                className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
              />
              <select
                aria-label="Department Manager"
                value={deptManagerId}
                onChange={(e) => setDeptManagerId(e.target.value)}
                className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
              >
                <option value="">No Manager</option>
                {(overview?.members ?? []).map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {m.fullName}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                disabled={submitting}
                className="px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white inline-flex items-center justify-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Department</span>
              </button>
            </form>
          )}

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800">
            {(overview?.departments ?? []).length === 0 ? (
              <p className="p-8 text-center text-xs text-slate-500">
                No departments configured in this workspace.
              </p>
            ) : (
              overview!.departments.map((d) => (
                <div key={d.id} className="p-4 flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900 dark:text-white">{d.name}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      {d.description || 'No description'}
                      <span className="mx-1.5" aria-hidden="true">·</span>
                      {d.memberCount} {d.memberCount === 1 ? 'member' : 'members'}
                      {d.managerName ? ` · Lead: ${d.managerName}` : ''}
                    </p>
                  </div>
                  {isCompany && canManageUsers && (
                    <button
                      type="button"
                      onClick={() => void handleDeleteDepartment(d.id)}
                      aria-label={`Delete ${d.name}`}
                      className="p-2 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      ) : tab === 'branches' ? (
        <div className="space-y-4">
          {isCompany && canManageUsers && (
            <form
              onSubmit={handleCreateBranch}
              className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-4 gap-3"
            >
              <input
                type="text"
                required
                minLength={2}
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder="Branch name (e.g. Dhaka HQ)"
                className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={branchLocation}
                onChange={(e) => setBranchLocation(e.target.value)}
                placeholder="City / Address (optional)"
                className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
              />
              <select
                aria-label="Branch Manager"
                value={branchManagerId}
                onChange={(e) => setBranchManagerId(e.target.value)}
                className="px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white"
              >
                <option value="">No Manager</option>
                {(overview?.members ?? []).map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {m.fullName}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                disabled={submitting}
                className="px-3.5 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white inline-flex items-center justify-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Branch</span>
              </button>
            </form>
          )}

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800">
            {(overview?.branches ?? []).length === 0 ? (
              <p className="p-8 text-center text-xs text-slate-500">
                No branches configured in this workspace.
              </p>
            ) : (
              overview!.branches.map((b) => (
                <div key={b.id} className="p-4 flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900 dark:text-white">{b.name}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      {b.location || 'Location not set'}
                      <span className="mx-1.5" aria-hidden="true">·</span>
                      {b.memberCount} {b.memberCount === 1 ? 'member' : 'members'}
                      {b.managerName ? ` · Manager: ${b.managerName}` : ''}
                    </p>
                  </div>
                  {isCompany && canManageUsers && (
                    <button
                      type="button"
                      onClick={() => void handleDeleteBranch(b.id)}
                      aria-label={`Delete ${b.name}`}
                      className="p-2 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                <th className="py-3 px-5 font-medium">Role</th>
                <th className="py-3 px-5 font-medium">Scope</th>
                <th className="py-3 px-5 font-medium">Server-Enforced Permissions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {allRoles.map((r) => (
                <tr key={r.id}>
                  <td className="py-3 px-5 align-top">
                    <p className="font-medium text-slate-900 dark:text-white">{r.name}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 max-w-xs">
                      {r.description}
                    </p>
                  </td>
                  <td className="py-3 px-5 align-top text-xs capitalize text-slate-600 dark:text-slate-400">
                    {r.scope}
                  </td>
                  <td className="py-3 px-5 align-top text-xs font-mono text-slate-600 dark:text-slate-400">
                    {r.permissions.join(' · ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
