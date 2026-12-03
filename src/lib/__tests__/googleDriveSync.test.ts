import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, any>>,
  driveEntities: [] as Array<Record<string, any>>,
  operations: [] as string[],
  storage: {
    getActiveProfileId: vi.fn(() => 'google-user-1'),
    getAll: vi.fn(),
    put: vi.fn(),
    getSingleton: vi.fn(),
    open: vi.fn()
  },
  manager: {
    validateImport: vi.fn(),
    restoreValidatedData: vi.fn(),
    extractCanonicalWorkspaceData: vi.fn()
  }
}));

vi.mock('../storage', () => ({ storage: mocks.storage }));
vi.mock('../db', () => ({ ENTITY_STORES: ['finance'], DB_VERSION: 12 }));
vi.mock('../appearance', () => ({ sanitizePortableSettings: (settings: unknown) => settings }));
vi.mock('../universalDataManager', () => ({
  sanitizeWorkspacePayload: (data: Record<string, unknown[]>) => ({
    cleanData: data,
    totalActiveCount: Object.values(data).reduce((count, items) => count + items.length, 0)
  }),
  calculateChecksum: () => 'checksum',
  UniversalDataManager: { getInstance: () => mocks.manager }
}));

import { beginGoogleWorkspaceSyncSetup, isAutoSyncEnabled, isGoogleWorkspaceSyncReady, prepareGoogleWorkspaceSync, setAutoSyncEnabled, syncToGoogleDrive } from '../googleDriveSync';

const user = {
  uid: 'user-1',
  email: 'owner@example.com',
  displayName: 'Owner',
  photoURL: null
};

function response(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => ''
  } as Response;
}

describe('Google Drive workspace sync', () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.rows = [];
    mocks.driveEntities = [];
    mocks.operations = [];
    beginGoogleWorkspaceSyncSetup('google-user-1');
    mocks.storage.getActiveProfileId.mockReturnValue('google-user-1');
    mocks.storage.getAll.mockImplementation(async () => mocks.rows.map(row => ({ ...row })));
    mocks.storage.put.mockImplementation(async (_storeName: string, item: Record<string, any>) => {
      const index = mocks.rows.findIndex(row => row.id === item.id);
      if (index >= 0) mocks.rows[index] = item;
      else mocks.rows.push(item);
      return item;
    });
    mocks.storage.getSingleton.mockResolvedValue(undefined);
    mocks.storage.open.mockResolvedValue({ objectStoreNames: { contains: () => false } });
    mocks.manager.validateImport.mockImplementation(async () => ({
      valid: true,
      bundle: { entities: { finance: mocks.driveEntities } }
    }));
    mocks.manager.restoreValidatedData.mockResolvedValue({ success: true, restoredRecordCount: 0, storesRestored: 0 });
    mocks.manager.extractCanonicalWorkspaceData.mockImplementation(async () => ({
      cleanData: { finance: mocks.rows.map(row => ({ ...row })) },
      purgedGhostCount: 0
    }));

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/drive/v3/files?')) {
        mocks.operations.push('list');
        return response({ files: [{ id: 'backup-1', name: 'om-lifeos-backup.omlifeos', modifiedTime: '2026-12-01T00:00:00Z' }] });
      }
      if (url.endsWith('/backup-1?alt=media')) {
        mocks.operations.push('download');
        return response({ accountUid: user.uid });
      }
      if (url.endsWith('/backup-1/copy')) {
        mocks.operations.push('copy');
        return response({ id: 'dated-copy' });
      }
      if (init?.method === 'PATCH') {
        mocks.operations.push('upload');
        return response({ id: 'backup-1', name: 'om-lifeos-backup.omlifeos' });
      }
      throw new Error('Unexpected Google Drive request: ' + url);
    }));
  });

  it('restores Drive data before uploading the merged workspace when local records exist', async () => {
    mocks.rows = [
      { id: 'shared', title: 'old local', updatedAt: 10, profileId: 'google-user-1' },
      { id: 'local-only', title: 'local addition', updatedAt: 12, profileId: 'google-user-1' }
    ];
    mocks.driveEntities = [
      { id: 'shared', title: 'newer Drive value', updatedAt: 20 },
      { id: 'drive-only', title: 'Drive addition', updatedAt: 15 }
    ];
    setAutoSyncEnabled(true, 'google-user-1');
    const result = await prepareGoogleWorkspaceSync('token', user);

    expect(result.restored).toBe(true);
    expect(isGoogleWorkspaceSyncReady('google-user-1')).toBe(true);
    expect(mocks.rows.find(row => row.id === 'shared')?.title).toBe('newer Drive value');
    expect(mocks.rows.map(row => row.id).sort()).toEqual(['drive-only', 'local-only', 'shared']);
    expect(mocks.operations).toEqual(['list', 'list', 'download', 'list', 'copy', 'upload']);
    expect(isAutoSyncEnabled('google-user-1')).toBe(true);

    const uploadCall = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PATCH');
    const body = String(uploadCall?.[1]?.body);
    const payloadText = body.split('Content-Type: application/json\r\n\r\n')[1]?.split('\r\n--')[0];
    const uploaded = JSON.parse(payloadText || '{}');
    expect(uploaded.data.finance.map((row: Record<string, any>) => row.id).sort())
      .toEqual(['drive-only', 'local-only', 'shared']);
  });

  it('defaults to manual mode instead of inheriting the old forced Auto-Sync setting', () => {
    localStorage.setItem('om_gdrive_auto_sync_enabled:google-user-1', 'true');

    expect(isAutoSyncEnabled('google-user-1')).toBe(false);
  });

  it('restores Drive data without uploading in manual mode', async () => {
    mocks.rows = [{ id: 'local-only', title: 'local addition', updatedAt: 12, profileId: 'google-user-1' }];
    mocks.driveEntities = [{ id: 'drive-only', title: 'Drive addition', updatedAt: 15 }];

    const result = await prepareGoogleWorkspaceSync('token', user);

    expect(result.restored).toBe(true);
    expect(mocks.rows.map(row => row.id).sort()).toEqual(['drive-only', 'local-only']);
    expect(mocks.operations).toEqual(['list', 'list', 'download']);
    expect(isAutoSyncEnabled('google-user-1')).toBe(false);
    expect(isGoogleWorkspaceSyncReady('google-user-1')).toBe(true);
  });

  it('preserves the user-enabled Auto-Sync preference after Drive restore', async () => {
    mocks.rows = [{ id: 'local-only', title: 'local addition', updatedAt: 12, profileId: 'google-user-1' }];
    mocks.driveEntities = [{ id: 'drive-only', title: 'Drive addition', updatedAt: 15 }];
    setAutoSyncEnabled(true, 'google-user-1');

    await prepareGoogleWorkspaceSync('token', user);

    expect(isGoogleWorkspaceSyncReady('google-user-1')).toBe(true);
    expect(isAutoSyncEnabled('google-user-1')).toBe(true);
  });

  it('keeps sync disabled when Drive restore fails', async () => {
    mocks.rows = [{ id: 'existing', title: 'local value', updatedAt: 1, profileId: 'google-user-1' }];
    mocks.manager.validateImport.mockResolvedValue({ valid: false, error: 'invalid Drive backup' });

    await expect(prepareGoogleWorkspaceSync('token', user)).rejects.toThrow('invalid Drive backup');

    expect(isGoogleWorkspaceSyncReady('google-user-1')).toBe(false);
    expect(isAutoSyncEnabled('google-user-1')).toBe(false);
    expect(mocks.operations).toEqual(['list', 'list', 'download']);
  });

  it('rejects direct sync calls until the Drive restore setup is ready', async () => {
    mocks.rows = [{ id: 'existing', title: 'stale local value', updatedAt: 1, profileId: 'google-user-1' }];

    const result = await syncToGoogleDrive('token', user);

    expect(result.success).toBe(false);
    expect(result.error).toContain('restore must finish');
    expect(mocks.operations).toEqual([]);
  });

  it('does not replace an existing Drive backup with an empty workspace', async () => {
    await prepareGoogleWorkspaceSync('token', user);
    mocks.operations = [];

    const result = await syncToGoogleDrive('token', user);

    expect(result.success).toBe(false);
    expect(result.error).toContain('workspace is empty');
    expect(mocks.operations).toEqual(['list']);
  });
});
