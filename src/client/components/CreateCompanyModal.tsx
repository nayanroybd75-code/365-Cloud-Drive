import React, { useState } from 'react';
import { X } from 'lucide-react';
import { apiRequest, ApiError } from '../lib/api.ts';

interface CreateCompanyModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (tenantId: string) => Promise<void>;
}

export const CreateCompanyModal: React.FC<CreateCompanyModalProps> = ({
  open,
  onClose,
  onCreated,
}) => {
  const [companyName, setCompanyName] = useState('');
  const [departmentName, setDepartmentName] = useState('Operations');
  const [branchName, setBranchName] = useState('Headquarters');
  const [branchLocation, setBranchLocation] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiRequest<{ tenant: { id: string } }>('/api/v1/tenants', {
        method: 'POST',
        body: {
          companyName,
          initialDepartmentName: departmentName,
          initialBranchName: branchName,
          initialBranchLocation: branchLocation,
        },
      });
      setCompanyName('');
      setBranchLocation('');
      await onCreated(res.tenant.id);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create company workspace.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-company-title"
        className="w-full max-w-md rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 space-y-5"
      >
        <div className="flex items-center justify-between">
          <h2 id="create-company-title" className="text-base font-semibold text-slate-900 dark:text-white">
            Create Company Workspace
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="p-1 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {error && (
          <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="modal-company-name" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              Company Name
            </label>
            <input
              id="modal-company-name"
              type="text"
              required
              minLength={2}
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
              placeholder="Northstar Engineering Inc."
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="modal-dept" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Initial Department
              </label>
              <input
                id="modal-dept"
                type="text"
                value={departmentName}
                onChange={(e) => setDepartmentName(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="modal-branch" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                Primary Branch
              </label>
              <input
                id="modal-branch"
                type="text"
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="modal-location" className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              Branch Location (Optional)
            </label>
            <input
              id="modal-location"
              type="text"
              value={branchLocation}
              onChange={(e) => setBranchLocation(e.target.value)}
              placeholder="Singapore / Dhaka / Remote"
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-blue-700 hover:bg-blue-800 text-white disabled:opacity-60"
            >
              {submitting ? 'Creating...' : 'Create Workspace'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
