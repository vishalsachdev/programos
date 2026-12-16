/**
 * The operational store (store/) is host-owned: an additional mount that is
 * the store, sits inside it or contains it is forced read-only, whatever the
 * mount allowlist says.
 */
import fs from 'fs';
import path from 'path';

import { afterAll, describe, expect, it, vi } from 'vitest';

const { root, storeDir, allowlistPath, configDir } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require('fs') as typeof import('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('os') as typeof import('os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'mount-store-')),
  );
  return {
    root: dir,
    storeDir: nodePath.join(dir, 'project', 'store'),
    allowlistPath: nodePath.join(dir, 'settings', 'mount-allowlist.json'),
    configDir: nodePath.join(dir, 'settings'),
  };
});

const config = vi.hoisted(() => ({ storeDir: '' }));

vi.mock('./config.js', () => ({
  HOST_CONFIG_DIR: configDir,
  MOUNT_ALLOWLIST_PATH: allowlistPath,
  get STORE_DIR() {
    return config.storeDir || storeDir;
  },
}));

vi.mock('./logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { validateMount } from './mount-security.js';

const sibling = path.join(root, 'project', 'notes');
fs.mkdirSync(path.join(storeDir, 'eval-runs'), { recursive: true });
fs.mkdirSync(sibling, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });
fs.symlinkSync(storeDir, path.join(root, 'store-link'));
// A legal folder name inside the store that starts with two dots.
fs.mkdirSync(path.join(storeDir, '..archive'), { recursive: true });
// A sibling whose name starts with the store's name.
fs.mkdirSync(path.join(root, 'project', 'store-old'), { recursive: true });
// The root admits the link too, which sits beside project/. The settings
// folder is inside it, and only refused as a mount of its own.
fs.writeFileSync(
  allowlistPath,
  JSON.stringify({
    allowedRoots: [{ path: root, allowReadWrite: true }],
    blockedPatterns: [],
    nonMainReadOnly: false,
  }),
);

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('additional mounts and the operational store', () => {
  it('lets the main group mount an unrelated folder read-write', () => {
    // Control: the allowlist in this fixture does grant read-write.
    const result = validateMount({ hostPath: sibling, readonly: false }, true);
    expect(result.allowed).toBe(true);
    expect(result.effectiveReadonly).toBe(false);
  });

  it.each([
    ['the store itself', storeDir],
    ['a folder inside the store', path.join(storeDir, 'eval-runs')],
    ['a folder that contains the store', path.join(root, 'project')],
    ['a link to the store', path.join(root, 'store-link')],
    ['a store folder named ..archive', path.join(storeDir, '..archive')],
  ])('forces %s to read-only', (_label, hostPath) => {
    const result = validateMount(
      { hostPath, containerPath: 'extra', readonly: false },
      true,
    );
    expect(result.allowed).toBe(true);
    expect(result.effectiveReadonly).toBe(true);
  });

  it('keeps a sibling whose name starts with the store name read-write', () => {
    const result = validateMount(
      { hostPath: path.join(root, 'project', 'store-old'), readonly: false },
      true,
    );
    expect(result.effectiveReadonly).toBe(false);
  });

  it('compares folders by identity, not by how the path is spelled', () => {
    // Stand-in for a second name of the store (a bind mount, a
    // case-insensitive filesystem): the path differs, the inode is the same.
    const realStat = fs.statSync;
    const spy = vi
      .spyOn(fs, 'statSync')
      .mockImplementation(((p: fs.PathLike, ...rest: unknown[]) =>
        (realStat as (...a: unknown[]) => fs.Stats)(
          String(p) === sibling ? storeDir : p,
          ...rest,
        )) as typeof fs.statSync);
    try {
      const result = validateMount(
        { hostPath: sibling, readonly: false },
        true,
      );
      expect(result.effectiveReadonly).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('forces read-only when the store cannot be looked up', () => {
    const realStat = fs.statSync;
    const spy = vi.spyOn(fs, 'statSync').mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (String(p) === storeDir) throw new Error('EIO');
      return (realStat as (...a: unknown[]) => fs.Stats)(p, ...rest);
    }) as typeof fs.statSync);
    try {
      const result = validateMount(
        { hostPath: sibling, readonly: false },
        true,
      );
      expect(result.allowed).toBe(true);
      expect(result.effectiveReadonly).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  describe('before the host has created the store', () => {
    const future = path.join(root, 'project', 'later', 'store');

    it('keeps an unrelated folder read-write', () => {
      config.storeDir = future;
      try {
        const result = validateMount(
          { hostPath: sibling, readonly: false },
          true,
        );
        expect(result.effectiveReadonly).toBe(false);
      } finally {
        config.storeDir = '';
      }
    });

    it('forces a folder that will contain the store to read-only', () => {
      config.storeDir = future;
      try {
        const result = validateMount(
          { hostPath: path.join(root, 'project'), readonly: false },
          true,
        );
        expect(result.effectiveReadonly).toBe(true);
      } finally {
        config.storeDir = '';
      }
    });

    it('forces read-only when the store is a link that leads nowhere', () => {
      const dangling = path.join(root, 'project', 'dangling-store');
      fs.symlinkSync(path.join(root, 'nowhere'), dangling);
      config.storeDir = dangling;
      try {
        const result = validateMount(
          { hostPath: sibling, readonly: false },
          true,
        );
        expect(result.effectiveReadonly).toBe(true);
      } finally {
        config.storeDir = '';
      }
    });
  });
});
